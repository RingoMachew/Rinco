use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use rcgen::{CertificateParams, KeyPair};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error as RustlsError, ServerConfig, SignatureScheme};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CertMode {
    Ephemeral,
    PersistentDevice,
}

impl Default for CertMode {
    fn default() -> Self {
        Self::PersistentDevice
    }
}

pub struct DeviceIdentity {
    pub mode: CertMode,
    pub cert_der: CertificateDer<'static>,
    pub cert_pem: String,
    pub key_der: PrivateKeyDer<'static>,
    pub key_pem: String,
    pub fingerprint_sha256: String,
}

static CRYPTO_PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();

pub fn crypto_provider() -> Arc<CryptoProvider> {
    CRYPTO_PROVIDER
        .get_or_init(|| {
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let _ = rustls::crypto::ring::default_provider().install_default();
            provider
        })
        .clone()
}

pub fn compute_cert_fingerprint_hex(cert_der: &[u8]) -> String {
    let digest = Sha256::digest(cert_der);
    hex::encode(digest)
}

fn decode_pem_block(pem: &str, expected_label: &str) -> Result<Vec<u8>, String> {
    let begin_marker = format!("-----BEGIN {}-----", expected_label);
    let end_marker = format!("-----END {}-----", expected_label);
    let start = pem
        .find(&begin_marker)
        .ok_or_else(|| format!("PEM 缺少起始标记: {}", begin_marker))?
        + begin_marker.len();
    let end = pem[start..]
        .find(&end_marker)
        .ok_or_else(|| format!("PEM 缺少结束标记: {}", end_marker))?
        + start;
    let b64: String = pem[start..end].chars().filter(|c| !c.is_whitespace()).collect();
    BASE64_STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("PEM Base64 解码失败 ({}): {}", expected_label, e))
}

fn write_file_atomic(target: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建证书目录失败 ({}): {}", parent.display(), e))?;
    }
    let tmp_name = format!(
        "{}.tmp.{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cert"),
        Uuid::new_v4()
    );
    let tmp_path = target.with_file_name(tmp_name);
    {
        let mut f = fs::File::create(&tmp_path)
            .map_err(|e| format!("创建临时证书文件失败: {}", e))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("写入临时证书文件失败: {}", e))?;
        f.sync_all()
            .map_err(|e| format!("同步证书文件到磁盘失败: {}", e))?;
    }
    fs::rename(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("原子保存证书文件失败: {}", e)
    })
}

fn generate_self_signed(mode: CertMode, san_hosts: &[String]) -> Result<DeviceIdentity, String> {
    let mut sans: Vec<String> = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    for h in san_hosts {
        if !h.trim().is_empty() && !sans.contains(h) {
            sans.push(h.clone());
        }
    }

    let params = CertificateParams::new(sans)
        .map_err(|e| format!("构建自签名证书参数失败: {}", e))?;
    let key_pair =
        KeyPair::generate().map_err(|e| format!("生成 ECDSA 密钥对失败: {}", e))?;
    let cert = params
        .self_signed(&key_pair)
        .map_err(|e| format!("签发自签名证书失败: {}", e))?;

    let cert_der = cert.der().clone();
    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_pair.serialize_der()));
    let fingerprint_sha256 = compute_cert_fingerprint_hex(cert_der.as_ref());

    Ok(DeviceIdentity {
        mode,
        cert_der,
        cert_pem,
        key_der,
        key_pem,
        fingerprint_sha256,
    })
}

pub fn load_or_create_identity(
    mode: CertMode,
    data_dir: &Path,
    san_hosts: &[String],
) -> Result<DeviceIdentity, String> {
    match mode {
        CertMode::Ephemeral => generate_self_signed(CertMode::Ephemeral, san_hosts),
        CertMode::PersistentDevice => {
            let cert_path = data_dir.join("device_cert.pem");
            let key_path = data_dir.join("device_key.pem");
            if cert_path.exists() && key_path.exists() {
                let cert_pem = fs::read_to_string(&cert_path)
                    .map_err(|e| format!("读取持久化证书失败: {}", e))?;
                let key_pem = fs::read_to_string(&key_path)
                    .map_err(|e| format!("读取持久化私钥失败: {}", e))?;

                if let (Ok(cert_bytes), Ok(key_bytes)) = (
                    decode_pem_block(&cert_pem, "CERTIFICATE"),
                    decode_pem_block(&key_pem, "PRIVATE KEY"),
                ) {
                    let cert_der = CertificateDer::from(cert_bytes);
                    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_bytes));
                    let fingerprint_sha256 = compute_cert_fingerprint_hex(cert_der.as_ref());
                    return Ok(DeviceIdentity {
                        mode: CertMode::PersistentDevice,
                        cert_der,
                        cert_pem,
                        key_der,
                        key_pem,
                        fingerprint_sha256,
                    });
                }
            }

            let created = generate_self_signed(CertMode::PersistentDevice, san_hosts)?;
            write_file_atomic(&cert_path, &created.cert_pem)?;
            write_file_atomic(&key_path, &created.key_pem)?;
            Ok(created)
        }
    }
}

#[derive(Debug)]
pub struct OptionalClientCertVerifier;

impl rustls::server::danger::ClientCertVerifier for OptionalClientCertVerifier {
    fn client_auth_mandatory(&self) -> bool {
        false
    }

    fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        leaf: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<rustls::server::danger::ClientCertVerified, RustlsError> {
        // Each self-issued device leaf is its own trust anchor. Room authorization
        // uses its full fingerprint only after CertificateVerify succeeds.
        if !intermediates.is_empty() {
            return Err(RustlsError::General("Expected a device leaf".into()));
        }
        let mut roots = rustls::RootCertStore::empty();
        roots.add(leaf.clone())?;
        let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(
            Arc::new(roots),
            crypto_provider(),
        )
        .build()
        .map_err(|e| RustlsError::General(e.to_string()))?;
        verifier.verify_client_cert(leaf, intermediates, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &crypto_provider().signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &crypto_provider().signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        crypto_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn extract_verified_client_fp(conn: &rustls::ServerConnection) -> Option<String> {
    if conn.is_handshaking() {
        return None;
    }
    conn.peer_certificates()?
        .first()
        .map(|cert| compute_cert_fingerprint_hex(cert.as_ref()))
}

pub fn build_tls_server_config(identity: &DeviceIdentity) -> Result<Arc<ServerConfig>, String> {
    let provider = crypto_provider();
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("配置 TLS 1.3 协议版本失败: {}", e))?
        .with_client_cert_verifier(Arc::new(OptionalClientCertVerifier))
        .with_single_cert(
            vec![identity.cert_der.clone()],
            identity.key_der.clone_key(),
        )
        .map_err(|e| format!("构建 TLS 服务端证书配置失败: {}", e))?;
    // Every connection proves possession of its current device key.
    cfg.send_tls13_tickets = 0;
    Ok(Arc::new(cfg))
}

#[derive(Debug)]
pub struct PinnedFingerprintVerifier {
    expected_fp: [u8; 32],
    provider: Arc<CryptoProvider>,
}

impl PinnedFingerprintVerifier {
    pub fn from_hex(expected_hex: &str, provider: Arc<CryptoProvider>) -> Result<Self, String> {
        let normalized = expected_hex.trim().to_ascii_lowercase();
        let bytes = hex::decode(&normalized)
            .map_err(|e| format!("证书指纹格式无效 (需 64 位十六进制 SHA-256): {}", e))?;
        if bytes.len() != 32 {
            return Err(format!(
                "证书指纹长度错误: 期望 32 字节 (64 hex), 实际 {} 字节",
                bytes.len()
            ));
        }
        let mut expected_fp = [0u8; 32];
        expected_fp.copy_from_slice(&bytes);
        Ok(Self {
            expected_fp,
            provider,
        })
    }
}

impl ServerCertVerifier for PinnedFingerprintVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let actual = Sha256::digest(end_entity.as_ref());
        let mut diff = 0u8;
        for (a, b) in actual.iter().zip(self.expected_fp.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err(RustlsError::General(format!(
                "TLS 证书 SHA-256 指纹固定校验失败: 预期 {}, 实际 {}",
                hex::encode(self.expected_fp),
                hex::encode(actual)
            )));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn build_tls_client_config(expected_fp_hex: &str) -> Result<Arc<ClientConfig>, String> {
    build_tls_client_config_with_identity(expected_fp_hex, None)
}

pub fn build_tls_client_config_with_identity(
    expected_fp_hex: &str,
    identity: Option<&DeviceIdentity>,
) -> Result<Arc<ClientConfig>, String> {
    let provider = crypto_provider();
    let verifier = Arc::new(PinnedFingerprintVerifier::from_hex(
        expected_fp_hex,
        provider.clone(),
    )?);
    let cfg = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("配置客户端 TLS 1.3 版本失败: {}", e))?
        .dangerous()
        .with_custom_certificate_verifier(verifier);
    let mut cfg = match identity {
        Some(id) => cfg
            .with_client_auth_cert(vec![id.cert_der.clone()], id.key_der.clone_key())
            .map_err(|e| format!("Invalid device identity: {e}"))?,
        None => cfg.with_no_client_auth(),
    };
    cfg.resumption = rustls::client::Resumption::disabled();
    Ok(Arc::new(cfg))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_rustls::{TlsAcceptor, TlsConnector};

    #[tokio::test]
    async fn optional_client_identity_is_verified_anew_on_each_tls13_connection() {
        let server = generate_self_signed(CertMode::Ephemeral, &[]).unwrap();
        let device = generate_self_signed(CertMode::PersistentDevice, &[]).unwrap();
        let acceptor = TlsAcceptor::from(build_tls_server_config(&server).unwrap());
        for identity in [Some(&device), None] {
            let connector = TlsConnector::from(build_tls_client_config_with_identity(&server.fingerprint_sha256, identity).unwrap());
            for _ in 0..2 {
                let (client, host) = tokio::io::duplex(16 * 1024);
                let (client, host) = tokio::join!(connector.connect("localhost".try_into().unwrap(), client), acceptor.accept(host));
                let client = client.unwrap();
                assert_eq!(client.get_ref().1.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));
                let host = host.unwrap();
                let conn = host.get_ref().1;
                assert_eq!(conn.handshake_kind(), Some(rustls::HandshakeKind::Full));
                assert_eq!(extract_verified_client_fp(conn).as_deref(), identity.map(|d|d.fingerprint_sha256.as_str()));
            }
        }
    }

    #[test]
    fn cert_modes_behave_as_expected() {
        let dir = std::env::temp_dir().join(format!("lan_voice_cert_test_{}", Uuid::new_v4()));

        let eph1 = load_or_create_identity(CertMode::Ephemeral, &dir, &[]).expect("eph1");
        let eph2 = load_or_create_identity(CertMode::Ephemeral, &dir, &[]).expect("eph2");
        assert_ne!(eph1.fingerprint_sha256, eph2.fingerprint_sha256);

        let dev1 = load_or_create_identity(CertMode::PersistentDevice, &dir, &[]).expect("dev1");
        let dev2 = load_or_create_identity(CertMode::PersistentDevice, &dir, &[]).expect("dev2");
        assert_eq!(dev1.fingerprint_sha256, dev2.fingerprint_sha256);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn tls13_pinning_accepts_matching_fp_and_rejects_mismatch() {
        let dir = std::env::temp_dir().join(format!("lan_voice_tls_test_{}", Uuid::new_v4()));
        let identity =
            load_or_create_identity(CertMode::Ephemeral, &dir, &["127.0.0.1".to_string()])
                .expect("identity");
        let server_cfg = build_tls_server_config(&identity).expect("server_cfg");
        let acceptor = TlsAcceptor::from(server_cfg);

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");

        let server_task = tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((stream, _)) = listener.accept().await {
                    let acc = acceptor.clone();
                    tokio::spawn(async move {
                        if let Ok(mut tls) = acc.accept(stream).await {
                            let mut buf = [0u8; 4];
                            let _ = tls.read_exact(&mut buf).await;
                            let _ = tls.write_all(b"pong").await;
                        }
                    });
                }
            }
        });

        // 1. Correct fingerprint -> succeeds over TLS 1.3
        let good_cfg = build_tls_client_config(&identity.fingerprint_sha256).expect("good_cfg");
        let connector = TlsConnector::from(good_cfg);
        let tcp = TcpStream::connect(addr).await.expect("tcp connect");
        let server_name = ServerName::try_from("127.0.0.1").expect("server_name");
        let mut tls = connector
            .connect(server_name.clone(), tcp)
            .await
            .expect("matching fp should succeed");
        tls.write_all(b"ping").await.expect("write");
        let mut resp = [0u8; 4];
        tls.read_exact(&mut resp).await.expect("read");
        assert_eq!(&resp, b"pong");

        // 2. Tampered fingerprint (1 hex char flipped) -> rejected
        let mut bad_fp = identity.fingerprint_sha256.clone();
        let last = bad_fp.pop().unwrap();
        bad_fp.push(if last == '0' { '1' } else { '0' });

        let bad_cfg = build_tls_client_config(&bad_fp).expect("bad_cfg");
        let bad_connector = TlsConnector::from(bad_cfg);
        let tcp2 = TcpStream::connect(addr).await.expect("tcp2 connect");
        let err = bad_connector
            .connect(server_name, tcp2)
            .await
            .expect_err("tampered fp MUST fail");
        assert!(
            err.to_string().contains("指纹") || err.to_string().contains("invalid"),
            "unexpected error: {}",
            err
        );

        server_task.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
