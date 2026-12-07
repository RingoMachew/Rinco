use super::*;

pub async fn perform_client_handshake<S, R>(
    ws_sink: &mut S,
    ws_source: &mut R,
    channel_id: &str,
    nickname: &str,
    password: Option<&str>,
) -> Result<HandshakeSuccess, String>
where
    S: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let provisional_id = format!("peer-{}", &Uuid::new_v4().to_string()[..8]);
    let resolved_nick = sanitize_nickname(nickname, "成员", &provisional_id);
    let mut payload = json!({
        "capabilities": CAPABILITIES,
        "role": "peer",
        "peer_id": provisional_id,
        "nickname": resolved_nick,
        "channel_id": channel_id,
        "host_instance_id": Value::Null,
    });
    if let Some(pwd) = password {
        if !pwd.is_empty() {
            payload["password"] = Value::String(pwd.to_string());
        }
    }
    let hello_env = SignalEnvelope::new("auth_hello", payload);
    let hello_text =
        serde_json::to_string(&hello_env).map_err(|_| "序列化握手消息失败".to_string())?;
    ws_sink
        .send(Message::Text(hello_text.into()))
        .await
        .map_err(|e| format!("发送握手消息失败: {}", e))?;

    let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err("等待房主握手响应超时或连接被拒绝".to_string());
        }
        let remaining = deadline - now;
        let next_msg = tokio::time::timeout(remaining, ws_source.next())
            .await
            .map_err(|_| "等待房主握手响应超时或连接被拒绝".to_string())?;

        match next_msg {
            Some(Ok(Message::Text(text))) => {
                let env: SignalEnvelope = serde_json::from_str(&text)
                    .map_err(|_| "解析房主握手响应 JSON 格式无效".to_string())?;
                match env.msg_type.as_str() {
                    "auth_err" => {
                        let _ = ws_sink.send(Message::Close(None)).await;
                        return Err(auth_error(&env.payload));
                    }
                    "auth_ok" | "hello" => {
                        let assigned_peer_id = env
                            .payload
                            .get("member_session_id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                            .unwrap_or(provisional_id);
                        let host_instance_id = env
                            .payload
                            .get("host_instance_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let password_protected = env
                            .payload
                            .get("password_protected")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        return Ok(HandshakeSuccess {
                            avatars_enabled: env.payload["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|c| c == "avatars_v1")),
                            assigned_peer_id,
                            host_instance_id,
                            password_protected,
                        });
                    }
                    _ => continue,
                }
            }
            Some(Ok(Message::Close(_))) | None => {
                return Err("等待房主握手响应超时或连接被拒绝".to_string());
            }
            Some(Err(e)) => {
                return Err(format!("握手连接读取异常: {}", e));
            }
            Some(Ok(_)) => continue,
        }
    }
}

async fn connect(
    client_cfg: Arc<rustls::ClientConfig>,
    invite: &InvitePayload,
    nickname: &str,
    password: Option<&str>,
) -> Result<(Socket, HandshakeSuccess), String> {
    let connector = TlsConnector::from(client_cfg);

    let remote_addr_str = format!("{}:{}", invite.host, invite.port);
    let tcp_stream =
        tokio::time::timeout(Duration::from_secs(8), TcpStream::connect(&remote_addr_str))
            .await
            .map_err(|_| format!("连接房主超时 ({})", remote_addr_str))?
            .map_err(|e| format!("TCP 连接房主失败 ({}): {}", remote_addr_str, e))?;

    let server_name = ServerName::try_from(invite.host.clone())
        .map_err(|e| format!("无效的目标主机名/IP ({}): {}", invite.host, e))?;

    let tls_stream = connector
        .connect(server_name, tcp_stream)
        .await
        .map_err(|e| format!("TLS 1.3 握手失败 (证书指纹固定校验): {}", e))?;

    let ws_url = format!("wss://{}:{}/ws", invite.host, invite.port);
    let (ws_stream, _) =
        tokio_tungstenite::client_async_with_config(&ws_url, tls_stream, Some(ws_config()))
            .await
            .map_err(|e| format!("WebSocket 握手失败: {}", e))?;

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    // B2: Synchronously await Host's first handshake frame before creating PeerRuntime
    let hs = perform_client_handshake(
        &mut ws_sink,
        &mut ws_source,
        &invite.channel_id,
        nickname,
        password,
    )
    .await?;

    Ok((
        ws_sink.reunite(ws_source).expect("matching socket halves"),
        hs,
    ))
}

pub(super) async fn connect_with_timeout(
    tls: Arc<rustls::ClientConfig>,
    invite: &InvitePayload,
    nickname: &str,
    password: Option<&str>,
) -> Result<(Socket, HandshakeSuccess), String> {
    tokio::time::timeout(Duration::from_secs(20), connect(tls, invite, nickname, password))
        .await
        .map_err(|_| "Signaling handshake timed out".to_string())?
}


pub(super) fn auth_error(payload: &Value) -> String {
    let code = payload["code"].as_str().unwrap_or("");
    let message = match code {
        "room_full" => "房间人数已达上限",
        "invalid_password" => "房间密码错误",
        "subnet_denied" => "来源不在允许的子网",
        "channel_mismatch" => "房间 ID 不匹配",
        "auth_timeout" => "握手认证超时",
        "auth_required" => "未完成握手认证",
        "server_busy" => "房主鉴权繁忙",
        "rate_limited" => "密码尝试过于频繁",
        _ => return "加入房间被房主拒绝".into(),
    };
    match payload["retry_after_secs"].as_u64().filter(|s| (1..=60).contains(s)) {
        Some(seconds) => format!("[{code}] {message}，请 {seconds} 秒后再试"),
        None => format!("[{code}] {message}"),
    }
}
