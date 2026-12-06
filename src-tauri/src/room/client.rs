use super::protocol::{
    emit_log, emit_network_alert, emit_network_status, emit_rtc_signal, emit_state,
    sanitize_nickname, ws_config, MeshIsolationWarning, PeerSummary, RoomSignalEvent,
    RoomStateSnapshot, SignalEnvelope, ADAPTER_CHECK_INTERVAL, CAPABILITIES, HANDSHAKE_TIMEOUT,
    HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT,
};
use crate::network::{decode_invite, list_ipv4_adapters};
use crate::security::build_tls_client_config;
use chrono::Utc;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use rustls::pki_types::ServerName;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex, RwLock};
use tokio::task::JoinHandle;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use uuid::Uuid;

pub struct PeerRuntime {
    pub local_peer_id: String,
    pub state: RwLock<RoomStateSnapshot>,
    pub tx: mpsc::UnboundedSender<SignalEnvelope>,
    pub last_host_seen: Arc<StdMutex<Instant>>,
    pub shutdown_tx: watch::Sender<bool>,
    pub tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl PeerRuntime {
    pub fn send_envelope(&self, env: SignalEnvelope) -> Result<(), String> {
        self.tx
            .send(env)
            .map_err(|_| "WSS 信令发送通道已关闭".to_string())
    }

    pub async fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
        let mut tasks = self.tasks.lock().await;
        for handle in tasks.drain(..) {
            handle.abort();
        }
    }
}

pub struct HandshakeSuccess {
    pub assigned_peer_id: String,
    pub host_instance_id: String,
    pub password_protected: bool,
}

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
                        let code = env
                            .payload
                            .get("code")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let msg = env
                            .payload
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("加入房间被房主拒绝")
                            .to_string();
                        let _ = ws_sink.send(Message::Close(None)).await;
                        if code.is_empty() {
                            return Err(msg);
                        }
                        return Err(format!("[{}] {}", code, msg));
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

pub async fn join_room_runtime(
    app: AppHandle,
    invite_code: String,
    nickname: String,
    password: Option<String>,
) -> Result<(Arc<PeerRuntime>, RoomStateSnapshot), String> {
    let invite = decode_invite(&invite_code)?;
    let client_cfg = build_tls_client_config(&invite.fp)?;
    let connector = TlsConnector::from(client_cfg);

    let remote_addr_str = format!("{}:{}", invite.host, invite.port);
    let tcp_stream = tokio::time::timeout(
        Duration::from_secs(8),
        TcpStream::connect(&remote_addr_str),
    )
    .await
    .map_err(|_| format!("连接房主超时 ({})", remote_addr_str))?
    .map_err(|e| format!("TCP 连接房主失败 ({}): {}", remote_addr_str, e))?;

    let server_name = ServerName::try_from(invite.host.clone())
        .map_err(|e| format!("无效的目标主机名/IP ({}): {}", invite.host, e))?;

    let tls_stream = connector
        .connect(server_name, tcp_stream)
        .await
        .map_err(|e| {
            let msg = format!("TLS 1.3 握手失败 (证书指纹固定校验): {}", e);
            emit_log(&app, "error", "tls-client", &msg);
            msg
        })?;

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
        &nickname,
        password.as_deref(),
    )
    .await?;

    emit_log(
        &app,
        "info",
        "wss-client",
        format!(
            "已通过 TLS 1.3 指纹校验并加入房间: {} (peer_id={}, fp={}...)",
            ws_url,
            hs.assigned_peer_id,
            &invite.fp[..12]
        ),
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<SignalEnvelope>();
    let (shutdown_tx, _) = watch::channel(false);
    let last_host_seen = Arc::new(StdMutex::new(Instant::now()));

    let initial_snap = RoomStateSnapshot {
        active: true,
        role: "peer".to_string(),
        channel_id: invite.channel_id.clone(),
        host_instance_id: hs.host_instance_id,
        local_peer_id: hs.assigned_peer_id.clone(),
        mode: invite.mode,
        generation: 0,
        max_members: 10,
        password_protected: hs.password_protected,
        invite_code: Some(invite_code.trim().to_string()),
        fingerprint: Some(invite.fp),
        listen_addr: Some(remote_addr_str),
        peers: Vec::new(),
        mesh_warnings: Vec::new(),
        last_rtt_ms: None,
    };

    let runtime = Arc::new(PeerRuntime {
        local_peer_id: hs.assigned_peer_id,
        state: RwLock::new(initial_snap.clone()),
        tx: out_tx.clone(),
        last_host_seen: last_host_seen.clone(),
        shutdown_tx: shutdown_tx.clone(),
        tasks: Mutex::new(Vec::new()),
    });

    // Write task (stops on shutdown_rx, and broadcasts shutdown on send error - Nit #2)
    let app_write = app.clone();
    let shutdown_write_tx = shutdown_tx.clone();
    let mut rx_write = shutdown_tx.subscribe();
    let write_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx_write.changed() => break,
                maybe_env = out_rx.recv() => {
                    let Some(env) = maybe_env else { break; };
                    match serde_json::to_string(&env) {
                        Ok(text) => {
                            if let Err(e) = ws_sink.send(Message::Text(text.into())).await {
                                emit_log(&app_write, "error", "wss-client", format!("发送信令失败: {}", e));
                                let _ = shutdown_write_tx.send(true);
                                break;
                            }
                        }
                        Err(e) => {
                            emit_log(&app_write, "error", "wss-client", format!("序列化信令失败: {}", e));
                        }
                    }
                }
            }
        }
    });

    // Read task (broadcasts shutdown on exit so all sibling tasks terminate - W2)
    let rt_read = runtime.clone();
    let app_read = app.clone();
    let mut rx_read = shutdown_tx.subscribe();
    let read_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rx_read.changed() => break,
                msg_opt = ws_source.next() => {
                    match msg_opt {
                        Some(Ok(Message::Text(text))) => {
                            if let Ok(mut guard) = rt_read.last_host_seen.lock() {
                                *guard = Instant::now();
                            }
                            handle_peer_incoming(&rt_read, &app_read, &text).await;
                        }
                        Some(Ok(Message::Close(_))) | None => {
                            emit_log(&app_read, "warn", "wss-client", "房主关闭了 WSS 连接");
                            break;
                        }
                        Some(Ok(_)) => {
                            if let Ok(mut guard) = rt_read.last_host_seen.lock() {
                                *guard = Instant::now();
                            }
                        }
                        Some(Err(e)) => {
                            emit_log(&app_read, "error", "wss-client", format!("WSS 读取异常: {}", e));
                            break;
                        }
                    }
                }
            }
        }

        let _ = rt_read.shutdown_tx.send(true);
        let mut snap = rt_read.state.write().await;
        snap.active = false;
        emit_state(&app_read, &snap);
    });

    // 5s ping + 15s timeout watchdog
    let tx_ping = out_tx;
    let rt_watchdog = runtime.clone();
    let app_watchdog = app.clone();
    let mut rx_ping = shutdown_tx.subscribe();
    let ping_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_ping.changed() => break,
                _ = interval.tick() => {
                    let elapsed = rt_watchdog
                        .last_host_seen
                        .lock()
                        .map(|t| t.elapsed())
                        .unwrap_or(Duration::ZERO);
                    if elapsed > HEARTBEAT_TIMEOUT {
                        let msg = "与房主的心跳已超时（>15s），请检查 Radmin VPN 或网络连接";
                        emit_log(&app_watchdog, "error", "wss-client", msg);
                        emit_network_alert(&app_watchdog, "heartbeat_timeout", msg);
                        emit_network_status(&app_watchdog, false, "heartbeat_timeout", msg);
                        {
                            let mut snap = rt_watchdog.state.write().await;
                            snap.active = false;
                            emit_state(&app_watchdog, &snap);
                        }
                        let _ = rt_watchdog.shutdown_tx.send(true);
                        break;
                    }

                    let ts = Utc::now().timestamp_millis() as u64;
                    if tx_ping
                        .send(SignalEnvelope::new("ping", json!({ "ts": ts })))
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });

    // 3s Radmin / adapter online monitor using spawn_blocking (W3)
    let had_radmin_at_join = tokio::task::spawn_blocking(list_ipv4_adapters)
        .await
        .ok()
        .and_then(Result::ok)
        .map(|list| list.iter().any(|a| a.is_radmin && a.is_up))
        .unwrap_or(false);
    let is_loopback_invite = invite.host == "127.0.0.1" || invite.host == "localhost";
    let app_net = app.clone();
    let mut rx_net = shutdown_tx.subscribe();
    let net_watch_task = tokio::spawn(async move {
        emit_network_status(&app_net, true, "ok", "");
        let mut prev_ok = true;
        let mut interval = tokio::time::interval(ADAPTER_CHECK_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_net.changed() => break,
                _ = interval.tick() => {
                    if is_loopback_invite {
                        continue;
                    }
                    if let Ok(Ok(adapters)) = tokio::task::spawn_blocking(list_ipv4_adapters).await {
                        let ok = if had_radmin_at_join {
                            adapters.iter().any(|a| a.is_radmin && a.is_up)
                        } else {
                            adapters.iter().any(|a| !a.is_loopback && a.is_up)
                        };
                        if !ok && prev_ok {
                            prev_ok = false;
                            let reason = if had_radmin_at_join {
                                "检测到本机 Radmin VPN 网卡已断开，无法维持跨网语音连接"
                            } else {
                                "检测到本机可用网络适配器已全部断开，请检查网络连接"
                            };
                            emit_log(&app_net, "error", "network", reason);
                            emit_network_status(&app_net, false, "radmin_down", reason);
                        } else if ok && !prev_ok {
                            prev_ok = true;
                            emit_log(&app_net, "info", "network", "本机网络适配器已恢复在线");
                            emit_network_status(&app_net, true, "ok", "");
                        }
                    }
                }
            }
        }
    });

    {
        let mut tasks = runtime.tasks.lock().await;
        tasks.push(write_task);
        tasks.push(ping_task);
        tasks.push(read_task);
        tasks.push(net_watch_task);
    }

    emit_state(&app, &initial_snap);
    Ok((runtime, initial_snap))
}

async fn handle_peer_incoming(runtime: &Arc<PeerRuntime>, app: &AppHandle, text: &str) {
    let env: SignalEnvelope = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => {
            emit_log(app, "warn", "wss-client", "解析房主信令 JSON 格式无效");
            return;
        }
    };

    match env.msg_type.as_str() {
        "auth_err" => {
            let msg = env
                .payload
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("加入房间被房主拒绝");
            emit_log(app, "error", "wss-client", msg);
            emit_network_alert(app, "auth_err", msg);
        }
        "hello" => {
            let host_instance_id = env
                .payload
                .get("host_instance_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut snap = runtime.state.write().await;
            snap.host_instance_id = host_instance_id;
            emit_state(app, &snap);
        }
        "room_state" => {
            let host_instance_id = env
                .payload
                .get("host_instance_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let generation = env
                .payload
                .get("generation")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let max_members = env
                .payload
                .get("max_members")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or(10);
            let password_protected = env
                .payload
                .get("password_protected")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let peers: Vec<PeerSummary> = env
                .payload
                .get("peers")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let mesh_warnings: Vec<MeshIsolationWarning> = env
                .payload
                .get("mesh_warnings")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();

            let mut snap = runtime.state.write().await;
            if !host_instance_id.is_empty() {
                snap.host_instance_id = host_instance_id;
            }
            snap.generation = generation;
            snap.max_members = max_members;
            snap.password_protected = password_protected;
            snap.peers = peers;
            snap.mesh_warnings = mesh_warnings;
            emit_state(app, &snap);
        }
        "rtc_signal" => {
            let kind = env
                .payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let from = env
                .payload
                .get("from")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let to = env
                .payload
                .get("to")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let generation = env
                .payload
                .get("generation")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let data = env.payload.get("data").cloned().unwrap_or(Value::Null);

            emit_rtc_signal(
                app,
                RoomSignalEvent {
                    kind,
                    from,
                    to,
                    generation,
                    data,
                },
            );
        }
        "ping" => {
            let ts = env.payload.get("ts").cloned().unwrap_or(json!(0));
            let _ = runtime
                .tx
                .send(SignalEnvelope::new("pong", json!({ "ts": ts })));
        }
        "pong" => {
            if let Some(ts) = env.payload.get("ts").and_then(|v| v.as_u64()) {
                let now = Utc::now().timestamp_millis() as u64;
                let rtt = now.saturating_sub(ts);
                let mut snap = runtime.state.write().await;
                snap.last_rtt_ms = Some(rtt);
                emit_state(app, &snap);
            }
        }
        other => {
            emit_log(app, "debug", "wss-client", format!("忽略未处理消息类型: {}", other));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn handshake_returns_err_on_auth_err_and_ok_with_authoritative_id() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            // Connection 1: reject with auth_err (room full)
            if let Ok((stream, _)) = listener.accept().await {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _ = ws.next().await;
                let err_env = SignalEnvelope::new(
                    "auth_err",
                    json!({ "code": "room_full", "message": "房间人数已达上限 (2/2)" }),
                );
                ws.send(Message::Text(serde_json::to_string(&err_env).unwrap().into()))
                    .await
                    .unwrap();
            }

            // Connection 2: accept with authoritative member_session_id
            if let Ok((stream, _)) = listener.accept().await {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _ = ws.next().await;
                let ok_env = SignalEnvelope::new(
                    "hello",
                    json!({
                        "member_session_id": "peer-auth9999",
                        "host_instance_id": "inst-123",
                    }),
                );
                ws.send(Message::Text(serde_json::to_string(&ok_env).unwrap().into()))
                    .await
                    .unwrap();
            }
        });

        let tcp1 = TcpStream::connect(addr).await.unwrap();
        let (ws1, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp1)
            .await
            .unwrap();
        let (mut sink1, mut src1) = ws1.split();
        let err = perform_client_handshake(&mut sink1, &mut src1, "ch_123", "Bob", None)
            .await
            .err()
            .expect("auth_err must return Err");
        assert!(err.contains("上限"));

        let tcp2 = TcpStream::connect(addr).await.unwrap();
        let (ws2, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp2)
            .await
            .unwrap();
        let (mut sink2, mut src2) = ws2.split();
        let ok = perform_client_handshake(&mut sink2, &mut src2, "ch_123", "Alice", None)
            .await
            .expect("hello should succeed");
        assert_eq!(ok.assigned_peer_id, "peer-auth9999");
        assert_eq!(ok.host_instance_id, "inst-123");

        server.await.unwrap();
    }
}
