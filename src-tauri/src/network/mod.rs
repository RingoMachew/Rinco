use crate::storage::ChannelMode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkAdapterInfo {
    pub name: String,
    pub description: String,
    pub ip: String,
    #[serde(default)]
    pub prefix_len: Option<u8>,
    pub is_radmin: bool,
    #[serde(default)]
    pub vpn_name: Option<String>,
    pub is_loopback: bool,
    pub is_up: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvitePayload {
    pub v: u8,
    pub mode: ChannelMode,
    pub host: String,
    pub port: u16,
    pub channel_id: String,
    pub fp: String,
}

pub fn is_radmin_adapter(name: &str, description: &str) -> bool {
    let n = name.to_ascii_lowercase();
    let d = description.to_ascii_lowercase();
    n.contains("radmin") || d.contains("radmin")
}

fn vpn_name(name: &str, description: &str) -> Option<&'static str> {
    let text = format!("{name} {description}").to_ascii_lowercase();
    ["Radmin", "Tailscale", "ZeroTier", "EasyTier", "WireGuard", "Wintun"]
        .into_iter().find(|label| text.contains(&label.to_ascii_lowercase()))
}

pub fn normalize_ipv4(ip: IpAddr) -> Option<Ipv4Addr> {
    match ip {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    }
}

pub fn is_same_ipv4_subnet(host_ip: Ipv4Addr, prefix_len: u8, remote_ip: Ipv4Addr) -> bool {
    if prefix_len == 0 {
        return true;
    }
    if prefix_len >= 32 {
        return host_ip == remote_ip;
    }
    let mask = !0u32 << (32 - prefix_len);
    (u32::from(host_ip) & mask) == (u32::from(remote_ip) & mask)
}

/// Extracts the longest matching IPv4 network prefix length (`1..=31`) for `host_v4`
/// from Windows `Adapter::prefixes()`, ignoring `/32` host/broadcast routes and `/0`.
pub fn extract_ipv4_prefix_len(host_v4: Ipv4Addr, prefixes: &[(IpAddr, u32)]) -> Option<u8> {
    prefixes
        .iter()
        .filter_map(|(prefix_ip, plen)| match prefix_ip {
            IpAddr::V4(p_v4) if (1..=31).contains(plen) => {
                let plen_u8 = *plen as u8;
                let mask = !0u32 << (32 - plen_u8);
                let is_network_prefix = (u32::from(*p_v4) & !mask) == 0;
                if is_network_prefix && is_same_ipv4_subnet(host_v4, plen_u8, *p_v4) {
                    Some(plen_u8)
                } else {
                    None
                }
            }
            _ => None,
        })
        .max()
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{extract_ipv4_prefix_len, is_radmin_adapter, vpn_name, NetworkAdapterInfo};
    use ipconfig::OperStatus;
    use std::net::IpAddr;

    pub fn list_ipv4_adapters() -> Result<Vec<NetworkAdapterInfo>, String> {
        let adapters = ipconfig::get_adapters()
            .map_err(|e| format!("枚举 Windows 网络适配器失败: {}", e))?;

        let mut result = Vec::new();

        for adapter in adapters {
            let is_up = adapter.oper_status() == OperStatus::IfOperStatusUp;
            if !is_up {
                continue;
            }
            let name = adapter.friendly_name().to_string();
            let description = adapter.description().to_string();
            let is_radmin = is_radmin_adapter(&name, &description);
            let prefixes = adapter.prefixes();

            for ip in adapter.ip_addresses() {
                if let IpAddr::V4(v4) = ip {
                    let octets = v4.octets();
                    if octets[0] == 169 && octets[1] == 254 {
                        continue;
                    }
                    let prefix_len = extract_ipv4_prefix_len(*v4, prefixes);
                    let is_loopback = v4.is_loopback();
                    result.push(NetworkAdapterInfo {
                        name: name.clone(),
                        description: description.clone(),
                        ip: v4.to_string(),
                        prefix_len,
                        is_radmin,
                        vpn_name: vpn_name(&name, &description).map(str::to_owned),
                        is_loopback,
                        is_up,
                    });
                }
            }
        }

        result.sort_by(|a, b| {
            b.is_radmin
                .cmp(&a.is_radmin)
                .then_with(|| b.vpn_name.is_some().cmp(&a.vpn_name.is_some()))
                .then_with(|| a.is_loopback.cmp(&b.is_loopback))
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.ip.cmp(&b.ip))
        });

        Ok(result)
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::NetworkAdapterInfo;

    pub fn list_ipv4_adapters() -> Result<Vec<NetworkAdapterInfo>, String> {
        Ok(Vec::new())
    }
}

pub fn list_ipv4_adapters() -> Result<Vec<NetworkAdapterInfo>, String> {
    platform::list_ipv4_adapters()
}

/// CRC-16/CCITT-FALSE (init 0xFFFF, poly 0x1021)
pub fn crc16_ccitt_false(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &byte in data {
        crc ^= (byte as u16) << 8;
        for _ in 0..8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

fn parse_channel_id_8bytes(channel_id: &str) -> Option<[u8; 8]> {
    let hex_part = channel_id.strip_prefix("ch_")?;
    if hex_part.len() != 16 {
        return None;
    }
    let decoded = hex::decode(hex_part).ok()?;
    if decoded.len() != 8 {
        return None;
    }
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&decoded);
    Some(arr)
}

pub fn encode_invite(payload: &InvitePayload) -> Result<String, String> {
    if payload.v != 1 && payload.v != 2 {
        return Err(format!("不支持的邀请码版本: {}", payload.v));
    }
    if payload.host.trim().is_empty() {
        return Err("邀请码 host 不能为空".to_string());
    }
    if payload.port == 0 {
        return Err("邀请码 port 不能为 0".to_string());
    }
    if payload.fp.len() != 64 || !payload.fp.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("邀请码 fp 必须为 64 位 SHA-256 十六进制字符串".to_string());
    }

    // Prefer compact 49-byte lv2: binary encoding when host is IPv4 and channel_id is ch_<16hex>
    if let (Ok(ipv4), Some(ch_bytes)) = (
        payload.host.trim().parse::<Ipv4Addr>(),
        parse_channel_id_8bytes(payload.channel_id.trim()),
    ) {
        let fp_vec = hex::decode(&payload.fp)
            .map_err(|e| format!("解码 fp 失败: {}", e))?;
        let mut buf = [0u8; 49];
        let mode_bit: u8 = match payload.mode {
            ChannelMode::Ephemeral => 0,
            ChannelMode::Persistent => 1,
        };
        buf[0] = 0x20 | (mode_bit & 0x0F);
        buf[1..5].copy_from_slice(&ipv4.octets());
        buf[5..7].copy_from_slice(&payload.port.to_be_bytes());
        buf[7..15].copy_from_slice(&ch_bytes);
        buf[15..47].copy_from_slice(&fp_vec);
        let crc = crc16_ccitt_false(&buf[..47]);
        buf[47..49].copy_from_slice(&crc.to_be_bytes());
        return Ok(format!("lv2:{}", URL_SAFE_NO_PAD.encode(buf)));
    }

    // Fallback to lv1: JSON Base64URL
    let json = serde_json::to_vec(payload)
        .map_err(|e| format!("序列化邀请码载荷失败: {}", e))?;
    Ok(format!("lv1:{}", URL_SAFE_NO_PAD.encode(json)))
}

pub fn decode_invite(code: &str) -> Result<InvitePayload, String> {
    let trimmed = code.trim();
    if let Some(encoded) = trimmed.strip_prefix("lv2:") {
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded.as_bytes())
            .map_err(|_| "邀请码校验失败，请确认复制完整".to_string())?;
        if bytes.len() != 49 {
            return Err("邀请码校验失败，请确认复制完整".to_string());
        }
        let expected_crc = u16::from_be_bytes([bytes[47], bytes[48]]);
        let actual_crc = crc16_ccitt_false(&bytes[..47]);
        if expected_crc != actual_crc {
            return Err("邀请码校验失败，请确认复制完整".to_string());
        }
        let flags = bytes[0];
        let ver = flags >> 4;
        if ver != 2 {
            return Err(format!("不支持的紧凑邀请码版本: v={}", ver));
        }
        let mode = if (flags & 0x01) == 1 {
            ChannelMode::Persistent
        } else {
            ChannelMode::Ephemeral
        };
        let ipv4 = Ipv4Addr::new(bytes[1], bytes[2], bytes[3], bytes[4]);
        let port = u16::from_be_bytes([bytes[5], bytes[6]]);
        if port == 0 {
            return Err("邀请码端口无效".to_string());
        }
        let channel_id = format!("ch_{}", hex::encode(&bytes[7..15]));
        let fp = hex::encode(&bytes[15..47]);

        return Ok(InvitePayload {
            v: 2,
            mode,
            host: ipv4.to_string(),
            port,
            channel_id,
            fp,
        });
    }

    let encoded = trimmed
        .strip_prefix("lv1:")
        .ok_or_else(|| "邀请码格式无效: 必须以 lv2: 或 lv1: 开头".to_string())?;
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded.as_bytes())
        .map_err(|e| format!("邀请码 Base64URL 解码失败: {}", e))?;
    let payload: InvitePayload = serde_json::from_slice(&bytes)
        .map_err(|e| format!("邀请码 JSON 解析失败: {}", e))?;

    if payload.v != 1 {
        return Err(format!("不支持的邀请码版本: v={}", payload.v));
    }
    if payload.host.trim().is_empty() {
        return Err("邀请码缺少 host 字段".to_string());
    }
    if payload.port == 0 {
        return Err("邀请码 port 字段无效".to_string());
    }
    if payload.channel_id.trim().is_empty() {
        return Err("邀请码缺少 channel_id 字段".to_string());
    }
    if payload.fp.len() != 64 || !payload.fp.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("邀请码 fp 字段无效 (非 64 位 SHA-256 hex)".to_string());
    }

    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_virtual_adapters_by_name_or_description() {
        for label in ["Radmin", "Tailscale", "ZeroTier", "EasyTier", "WireGuard", "Wintun"] {
            assert_eq!(vpn_name(&label.to_uppercase(), ""), Some(label));
            assert_eq!(vpn_name("VPN", &format!("{label} virtual adapter")), Some(label));
            assert_eq!(is_radmin_adapter("VPN", label), label == "Radmin");
        }
        assert_eq!(vpn_name("Ethernet", "Realtek PCIe"), None);
        assert_eq!(vpn_name("Tailscale", "Wintun"), Some("Tailscale"));
    }

    #[test]
    fn radmin_detection_does_not_rely_on_ip_prefix() {
        assert!(is_radmin_adapter("Radmin VPN", "Famatech Radmin VPN Ethernet Adapter"));
        assert!(is_radmin_adapter("VPN-1", "Radmin VPN Virtual Adapter"));
        assert!(!is_radmin_adapter("Ethernet", "Realtek PCIe GbE Family Controller"));
    }

    #[test]
    fn lv2_compact_invite_roundtrip_is_70_chars_and_rejects_tamper() {
        let fp = "ab".repeat(32);
        let payload = InvitePayload {
            v: 2,
            mode: ChannelMode::Persistent,
            host: "26.12.34.56".to_string(),
            port: 45123,
            channel_id: "ch_0123456789abcdef".to_string(),
            fp: fp.clone(),
        };
        let encoded = encode_invite(&payload).expect("encode lv2");
        assert!(encoded.starts_with("lv2:"));
        assert_eq!(encoded.len(), 70);

        let decoded = decode_invite(&encoded).expect("decode lv2");
        assert_eq!(decoded.v, 2);
        assert_eq!(decoded.mode, ChannelMode::Persistent);
        assert_eq!(decoded.host, "26.12.34.56");
        assert_eq!(decoded.port, 45123);
        assert_eq!(decoded.channel_id, "ch_0123456789abcdef");
        assert_eq!(decoded.fp, fp);

        // Tamper 1 character -> CRC-16 must reject
        let mut tampered = encoded.clone();
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        let err = decode_invite(&tampered).expect_err("tampered lv2 must fail");
        assert!(err.contains("校验失败"));
    }

    #[test]
    fn lv1_legacy_invite_still_decodes() {
        let fp = "a".repeat(64);
        let payload = InvitePayload {
            v: 1,
            mode: ChannelMode::Ephemeral,
            host: "26.12.34.56".to_string(),
            port: 45123,
            channel_id: "legacy-uuid-channel".to_string(),
            fp: fp.clone(),
        };
        let encoded = encode_invite(&payload).expect("encode lv1 fallback");
        assert!(encoded.starts_with("lv1:"));
        let decoded = decode_invite(&encoded).expect("decode lv1");
        assert_eq!(decoded.v, 1);
        assert_eq!(decoded.channel_id, "legacy-uuid-channel");
        assert_eq!(decoded.fp, fp);
    }

    #[test]
    fn subnet_matching_and_ipv4_normalization_work_correctly() {
        // /8 Radmin VPN subnet
        let host_radmin = Ipv4Addr::new(26, 10, 0, 1);
        assert!(is_same_ipv4_subnet(host_radmin, 8, Ipv4Addr::new(26, 200, 5, 9)));
        assert!(!is_same_ipv4_subnet(host_radmin, 8, Ipv4Addr::new(192, 168, 1, 5)));

        // /24 LAN subnet
        let host_lan = Ipv4Addr::new(192, 168, 1, 10);
        assert!(is_same_ipv4_subnet(host_lan, 24, Ipv4Addr::new(192, 168, 1, 99)));
        assert!(!is_same_ipv4_subnet(host_lan, 24, Ipv4Addr::new(192, 168, 2, 10)));

        // /32 exact match & /0 wildcard
        assert!(is_same_ipv4_subnet(host_lan, 32, Ipv4Addr::new(192, 168, 1, 10)));
        assert!(!is_same_ipv4_subnet(host_lan, 32, Ipv4Addr::new(192, 168, 1, 11)));
        assert!(is_same_ipv4_subnet(host_lan, 0, Ipv4Addr::new(10, 0, 0, 1)));

        // IPv4-mapped IPv6 normalization
        let mapped: IpAddr = "::ffff:26.10.0.2".parse().unwrap();
        assert_eq!(normalize_ipv4(mapped), Some(Ipv4Addr::new(26, 10, 0, 2)));
        let pure_v6: IpAddr = "2001:db8::1".parse().unwrap();
        assert_eq!(normalize_ipv4(pure_v6), None);
    }

    #[test]
    fn extract_ipv4_prefix_len_ignores_host_32_and_broadcast_prefixes() {
        // Real Windows Radmin VPN prefix table includes /8 network, /32 host, /32 broadcast
        let radmin_ip = Ipv4Addr::new(26, 1, 2, 3);
        let radmin_prefixes = vec![
            (IpAddr::V4(Ipv4Addr::new(26, 0, 0, 0)), 8),
            (IpAddr::V4(Ipv4Addr::new(26, 1, 2, 3)), 32),
            (IpAddr::V4(Ipv4Addr::new(26, 255, 255, 255)), 32),
            (IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)), 0),
        ];
        assert_eq!(extract_ipv4_prefix_len(radmin_ip, &radmin_prefixes), Some(8));

        // Real Windows LAN prefix table includes /24 network + /32 host + /32 broadcast
        let lan_ip = Ipv4Addr::new(192, 168, 1, 42);
        let lan_prefixes = vec![
            (IpAddr::V4(Ipv4Addr::new(192, 168, 1, 0)), 24),
            (IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)), 32),
            (IpAddr::V4(Ipv4Addr::new(192, 168, 1, 255)), 32),
        ];
        assert_eq!(extract_ipv4_prefix_len(lan_ip, &lan_prefixes), Some(24));

        // Non-network-aligned IP with <32 prefix is rejected
        let invalid_prefixes = vec![
            (IpAddr::V4(Ipv4Addr::new(26, 1, 2, 3)), 16),
            (IpAddr::V4(Ipv4Addr::new(26, 1, 2, 3)), 32),
        ];
        assert_eq!(extract_ipv4_prefix_len(radmin_ip, &invalid_prefixes), None);
    }
}
