import type {
  NetworkAdapterInfo,
  NetworkStatusEvent,
  RoomStateSnapshot,
  VoiceStatsSnapshot,
} from "../session/types";

export type MediaPathStatus =
  | "idle"
  | "connecting"
  | "verified_radmin"
  | "unverified"
  | "network_changed";

export interface MediaPathState {
  status: MediaPathStatus;
  label: string;
  detail: string;
}

function extractIpFromAddress(addr: string): string {
  const trimmed = addr.trim();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx > 1) return trimmed.slice(1, closeIdx);
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && !trimmed.includes("::")) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const oct = Number(part);
    if (oct < 0 || oct > 255) return null;
    num = ((num << 8) | oct) >>> 0;
  }
  return num;
}

function isSameSubnet(a: string, b: string, prefixLen: number): boolean {
  const numA = parseIpv4(a);
  const numB = parseIpv4(b);
  if (numA === null || numB === null) return false;
  if (prefixLen <= 0) return true;
  if (prefixLen >= 32) return numA === numB;
  const mask = (~0 << (32 - prefixLen)) >>> 0;
  return (numA & mask) === (numB & mask);
}

function matchAdapter(address: string, adapters: NetworkAdapterInfo[]): NetworkAdapterInfo | undefined {
  const ip = extractIpFromAddress(address);
  if (parseIpv4(ip) === null) return;
  return adapters.find(a => a.ip === ip) ?? adapters.find(adapter => {
    const prefix = adapter.prefix_len ?? (adapter.is_radmin ? 8 : 32);
    return prefix > 0 && isSameSubnet(adapter.ip, ip, prefix);
  });
}

export function evaluateMediaPath(
  roomState: RoomStateSnapshot,
  stats: VoiceStatsSnapshot,
  adapters: NetworkAdapterInfo[],
  networkStatus: NetworkStatusEvent,
): MediaPathState {
  if (!roomState.active || stats.peerStats.length === 0) {
    return {
      status: "idle",
      label: "未通话",
      detail: "当前未建立远端 P2P 语音会话。",
    };
  }

  if (!networkStatus.ok) {
    return {
      status: "network_changed",
      label: "网络已变化",
      detail: networkStatus.reason || "Radmin VPN 或监听网卡已掉线。",
    };
  }

  const virtualAdapters = adapters.filter(a => a.is_radmin || a.vpn_name);

  const pairs = stats.peerStats
    .map((p) => p.selectedCandidatePair)
    .filter((pair): pair is NonNullable<typeof pair> => pair !== null);

  if (pairs.length === 0) {
    return {
      status: "connecting",
      label: "正在建连",
      detail: "正在进行 P2P ICE 打洞协商，尚未选中媒体通道。",
    };
  }

  for (const pair of pairs) {
    const adapter = matchAdapter(pair.localAddress, virtualAdapters) ?? matchAdapter(pair.remoteAddress, virtualAdapters);
    if (adapter) {
      const vpnName = adapter.vpn_name ?? "Radmin";
      return {
        status: "verified_radmin",
        label: `${vpnName} Verified`,
        detail: `Direct media via ${vpnName} (${pair.localAddress} -> ${pair.remoteAddress})`,
      };
    }
  }

  const primaryPair = pairs[0];
  const hasOtherVpn = virtualAdapters.some(a => !a.is_radmin);
  const isMdnsHidden =
    primaryPair.localAddress.includes(".local") ||
    primaryPair.localAddress.includes("?") ||
    primaryPair.remoteAddress.includes(".local") ||
    primaryPair.remoteAddress.includes("?");

  return {
    status: "unverified",
    label: "媒体路径未验证",
    detail: isMdnsHidden
      ? `P2P 语音已建连，但 WebView2 mDNS 隐私保护隐藏了明文 IP (${primaryPair.localAddress} -> ${primaryPair.remoteAddress})，属于正常现象`
      : hasOtherVpn ? `No matching local VPN adapter (${primaryPair.localAddress} -> ${primaryPair.remoteAddress})`
        : `P2P 语音已建连，当前候选地址未命中本机 Radmin 网卡 (${primaryPair.localAddress} -> ${primaryPair.remoteAddress})`,
  };
}
