use super::*;

pub(super) async fn handle_host_client<R: tauri::Runtime>(
    tcp_stream: TcpStream,
    remote_addr: SocketAddr,
    acceptor: TlsAcceptor,
    runtime: Arc<HostRuntime>,
    app: AppHandle<R>,
    shutdown_rx: watch::Receiver<bool>,
    deadline: tokio::time::Instant,
) {
    let tls_stream = match tokio::time::timeout_at(deadline, acceptor.accept(tcp_stream)).await {
        Ok(Ok(s)) => s,
        Err(_) => return,
        Ok(Err(e)) => {
            emit_log(
                &app,
                "warn",
                "wss-server",
                format!("来自 {} 的 TLS 握手失败/被拒: {}", remote_addr, e),
            );
            return;
        }
    };

    let verified_client_fp = crate::security::extract_verified_client_fp(tls_stream.get_ref().1);
    handle_host_ws_stream(verified_client_fp, tls_stream, remote_addr, runtime, Some(app), shutdown_rx, deadline.saturating_duration_since(tokio::time::Instant::now()))
        .await;
}

pub(super) fn peer_profile(env: &SignalEnvelope) -> (String, Vec<String>) {
    let nickname = env
        .payload
        .get("nickname")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let caps: Vec<String> = env
        .payload
        .get("capabilities")
        .and_then(|v| v.as_array())
        .map(|arr| {
            CAPABILITIES.iter()
                .filter(|cap| arr.iter().any(|item| item.as_str() == Some(**cap)))
                .map(|cap| (*cap).to_owned())
                .collect()
        })
        .unwrap_or_else(|| vec!["voice_mesh_v1".to_string()]);
    (nickname, caps)
}

pub(super) fn auth_ok(runtime: &HostRuntime, assigned_peer_id: &str) -> SignalEnvelope {
    SignalEnvelope::new(
        "auth_ok",
        json!({
            "capabilities": CAPABILITIES,
            "role": "host",
            "peer_id": runtime.local_peer_id,
            "member_session_id": assigned_peer_id,
            "channel_id": runtime.channel_id,
            "host_instance_id": runtime.host_instance_id,
            "password_protected": runtime.auth.is_password_protected(),
        }),
    )
}

pub(super) async fn authenticate(
    runtime: &HostRuntime,
    ip: std::net::IpAddr,
    fingerprint: Option<&str>,
    password: Option<&str>,
) -> Result<(), SignalEnvelope> {
    if !runtime.auth.is_password_protected() || runtime.is_trusted_friend(fingerprint).await {
        runtime.rate_limiter.record_success(ip);
        return Ok(());
    }

    let _attempt = runtime.rate_limiter.begin_attempt(ip).map_err(|seconds| {
        SignalEnvelope::new("auth_err", json!({
            "code": "rate_limited", "message": "密码尝试过于频繁", "retry_after_secs": seconds
        }))
    })?;

    match runtime.auth.verify_password(password).await {
        Ok(()) => {
            runtime.rate_limiter.record_success(ip);
            Ok(())
        }
        Err(AuthReject::ServerBusy) => Err(SignalEnvelope::new("auth_err", json!({
            "code": "server_busy", "message": "房主鉴权繁忙，请稍后再试"
        }))),
        Err(AuthReject::InvalidPassword) => {
            let retry = runtime.rate_limiter.record_failure(ip);
            Err(SignalEnvelope::new("auth_err", json!({
                "code": "invalid_password", "message": "房间密码错误", "retry_after_secs": retry
            })))
        }
    }
}
