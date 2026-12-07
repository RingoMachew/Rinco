use super::handover::{Request, Migration, HandoverEvent};
use super::protocol::{
    emit_log, emit_network_alert, emit_network_status, emit_rtc_signal, emit_state,
    sanitize_nickname, ws_config, MeshIsolationWarning, PeerSummary, RoomSignalEvent,
    RoomStateSnapshot, SignalEnvelope, ADAPTER_CHECK_INTERVAL, CAPABILITIES, HANDSHAKE_TIMEOUT,
    HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT,
};
use crate::network::{decode_invite, list_ipv4_adapters, InvitePayload};
use crate::security::build_tls_client_config_with_identity;
use crate::storage::JsonFileStorage;
use chrono::Utc;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use rustls::pki_types::ServerName;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tauri::AppHandle;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex, Notify, RwLock};
use tokio::task::JoinHandle;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use uuid::Uuid;

pub struct PeerRuntime {
    pub(super) channel_image: watch::Sender<Option<Arc<crate::storage::avatar::Avatar>>>,
    avatars_enabled: std::sync::atomic::AtomicBool,
    pub(super) store: Option<Arc<JsonFileStorage>>,
    pub(super) friends: StdMutex<super::friend_signaling::PeerRequests>,
    pub(super) device_fp: Option<String>,
    tls: Arc<rustls::ClientConfig>,
    password: Option<String>,
    incoming: StdMutex<Option<(Request, tokio::time::Instant)>>,
    activation_flushed: watch::Sender<String>,
    pub(super) committed: watch::Sender<(String, Option<super::audio_share::AudioShareState>)>,
    local_peer_id: StdMutex<String>,
    pub state: RwLock<RoomStateSnapshot>,
    pub(super) chat_reply: StdMutex<Option<super::chat::PendingChat>>,
    outbound: StdMutex<Outbound>,
    retry: Notify,
    shutdown_tx: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

struct Outbound {
    tx: Option<mpsc::UnboundedSender<SignalEnvelope>>,
    nickname: String,
    voice_state: Option<SignalEnvelope>,
}

impl PeerRuntime {
    pub(super) fn supports_avatars(&self) -> bool {
        self.avatars_enabled.load(std::sync::atomic::Ordering::Acquire)
    }
    pub(super) fn take_request(&self, id: &str) -> Result<Request, String> {
        let mut slot = self.incoming.lock().unwrap();
        if slot.as_ref().is_some_and(|(req, until)| req.handover_id == id && tokio::time::Instant::now() < *until) {
            return Ok(slot.take().unwrap().0);
        }
        Err("Transfer request expired".into())
    }

    pub(super) fn send_report(&self, note: String, metrics: super::MemberReportMetrics) -> Result<(), String> {
        let secret = super::report::ReportSecret::new(self.password.as_deref());
        let note = super::report::clean_note(&note, secret.as_ref())?;
        self.send_envelope(SignalEnvelope::new("member_report", json!({"note":note,"metrics":metrics.sanitized()})))
    }

    pub fn local_peer_id(&self) -> String {
        self.local_peer_id.lock().unwrap().clone()
    }

    pub(super) async fn confirm_activation(&self, id: &str) -> Result<(), String> {
        let mut flushed = self.activation_flushed.subscribe();
        self.send_envelope(SignalEnvelope::new("pong", json!({"activated_handover_id":id})))?;
        tokio::time::timeout(Duration::from_secs(2), flushed.wait_for(|value| value == id)).await
            .map_err(|_| "Unable to flush transfer confirmation")?.map_err(|_| "Host disconnected")?;
        Ok(())
    }

    pub fn trigger_reconnect(&self) {
        if self.outbound.lock().unwrap().tx.is_none() {
            self.retry.notify_one();
        }
    }

    pub fn send_envelope(&self, env: SignalEnvelope) -> Result<(), String> {
        let mut out = self.outbound.lock().unwrap();
        match env.msg_type.as_str() {
            "profile_update" => {
                if let Some(nick) = env.payload["nickname"].as_str() {
                    out.nickname = nick.to_owned();
                }
            }
            "voice_state" => out.voice_state = Some(env.clone()),
            _ => {}
        }
        match &out.tx {
            Some(tx) => tx.send(env).map_err(|_| "Signaling disconnected".into()),
            None => Err("Signaling reconnecting".into()),
        }
    }

    pub async fn shutdown(&self) {
        self.shutdown_tx.send_replace(true);
        let tasks = std::mem::take(&mut *self.tasks.lock().await);
        for handle in &tasks {
            handle.abort();
        }
        for handle in tasks {
            let _ = handle.await;
        }
    }
}

pub struct HandshakeSuccess {
    avatars_enabled: bool,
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

type Socket = tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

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

async fn connect_with_timeout(
    tls: Arc<rustls::ClientConfig>,
    invite: &InvitePayload,
    nickname: &str,
    password: Option<&str>,
) -> Result<(Socket, HandshakeSuccess), String> {
    tokio::time::timeout(Duration::from_secs(20), connect(tls, invite, nickname, password))
        .await
        .map_err(|_| "Signaling handshake timed out".to_string())?
}

pub async fn join_room_runtime<R: tauri::Runtime>(
    app: AppHandle<R>,
    invite_code: String,
    nickname: String,
    password: Option<String>,
) -> Result<(Arc<PeerRuntime>, RoomStateSnapshot), String> {
    join_room_with_store(app, None, invite_code, nickname, password).await
}

pub async fn join_room_with_store<R: tauri::Runtime>(
    app: AppHandle<R>, store: Option<Arc<JsonFileStorage>>, invite_code: String, nickname: String, password: Option<String>,
) -> Result<(Arc<PeerRuntime>, RoomStateSnapshot), String> {
    let invite = decode_invite(&invite_code)?;
    let identity_store = store.clone();
    let identity = tokio::task::spawn_blocking(move || identity_store.map(|s| s.device_identity()).transpose())
        .await.map_err(|e| e.to_string())??;
    let tls = build_tls_client_config_with_identity(&invite.fp, identity.as_ref())?;
    let (socket, hs) = connect_with_timeout(tls.clone(), &invite, &nickname, password.as_deref()).await?;
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    let (shutdown_tx, _) = watch::channel(false);
    let initial_snap = RoomStateSnapshot {
        active: true,
        signaling_reconnecting: false,
        role: "peer".to_string(),
        channel_id: invite.channel_id.clone(),
        channel_name: None,
        channel_avatar_hash: None,
        audio_share: Default::default(),
        show_member_count: true,
        host_instance_id: hs.host_instance_id,
        local_peer_id: hs.assigned_peer_id.clone(),
        mode: invite.mode.clone(),
        generation: 0,
        max_members: 10,
        password_protected: hs.password_protected,
        invite_code: Some(invite_code.trim().to_string()),
        fingerprint: Some(invite.fp.clone()),
        listen_addr: Some(format!("{}:{}", invite.host, invite.port)),
        peers: Vec::new(),
        mesh_warnings: Vec::new(),
        last_rtt_ms: None,
    };

    let runtime = Arc::new(PeerRuntime {
        channel_image: watch::channel(None).0,
        avatars_enabled: hs.avatars_enabled.into(),
        device_fp: identity.map(|id| id.fingerprint_sha256),
        friends: Default::default(),
        store, tls,
        password,
        incoming: StdMutex::new(None),
        activation_flushed: watch::channel(String::new()).0,
        committed: watch::channel((String::new(), None)).0,
        local_peer_id: StdMutex::new(hs.assigned_peer_id),
        state: RwLock::new(initial_snap.clone()),
        chat_reply: Default::default(),
        outbound: StdMutex::new(Outbound {
            tx: Some(out_tx),
            nickname,
            voice_state: None,
        }),
        retry: Notify::new(),
        shutdown_tx: shutdown_tx.clone(),
        tasks: Mutex::new(Vec::new()),
    });

    // 3s Radmin / adapter online monitor using spawn_blocking (W3)
    let bind_ip = socket.get_ref().get_ref().0.local_addr().ok().map(|a| a.ip().to_string());
    let vpn_at_join = tokio::task::spawn_blocking(list_ipv4_adapters)
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|list| list.into_iter().find(|a| a.is_up && a.vpn_name.is_some() && Some(&a.ip) == bind_ip.as_ref()));
    let is_loopback_invite = invite.host == "127.0.0.1" || invite.host == "localhost";
    let rt_net = runtime.clone();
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
                        let ok = if let Some(vpn) = &vpn_at_join {
                            adapters.iter().any(|a| a.ip == vpn.ip && a.is_up)
                        } else {
                            adapters.iter().any(|a| !a.is_loopback && a.is_up)
                        };
                        if !ok && prev_ok {
                            prev_ok = false;
                            let reason = if vpn_at_join.is_some() {
                                "The VPN adapter used by this call is offline."
                            } else {
                                "检测到本机可用网络适配器已全部断开，请检查网络连接"
                            };
                            emit_log(&app_net, "error", "network", reason);
                            emit_network_status(&app_net, false, "radmin_down", reason);
                        } else if ok && !prev_ok {
                            prev_ok = true;
                            rt_net.trigger_reconnect();
                            emit_log(&app_net, "info", "network", "本机网络适配器已恢复在线");
                            emit_network_status(&app_net, true, "ok", "");
                        }
                    }
                }
            }
        }
    });

    emit_state(&app, &initial_snap);
    let supervisor = tokio::spawn(supervise(
        runtime.clone(),
        app,
        invite,
        socket,
        out_rx,
    ));
    runtime
        .tasks
        .lock()
        .await
        .extend([supervisor, net_watch_task]);
    Ok((runtime, initial_snap))
}

async fn supervise<R: tauri::Runtime>(
    runtime: Arc<PeerRuntime>,
    app: AppHandle<R>,
    invite: InvitePayload,
    mut socket: Socket,
    mut rx: mpsc::UnboundedReceiver<SignalEnvelope>,
) {
    loop {
        drive_socket(&runtime, &app, socket, rx).await;
        if *runtime.shutdown_tx.borrow() { return; }
        runtime.incoming.lock().unwrap().take();
        *runtime.friends.lock().unwrap() = Default::default();
        runtime.outbound.lock().unwrap().tx = None;
        let snapshot = {
            let mut state = runtime.state.write().await;
            if *runtime.shutdown_tx.borrow() { return; }
            state.signaling_reconnecting = true;
            state.clone()
        };
        emit_state(&app, &snapshot);
        emit_network_alert(&app, "signaling_reconnecting", "Signaling reconnecting...", Some(snapshot.host_instance_id));
        let mut delay = 2;
        let mut warned_about_pin = false;
        loop {
            if *runtime.shutdown_tx.borrow() {
                return;
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
                _ = runtime.retry.notified() => {}
            }
            let nick = runtime.outbound.lock().unwrap().nickname.clone();
            match connect_with_timeout(runtime.tls.clone(), &invite, &nick, runtime.password.as_deref()).await {
                Ok((next, hs)) => {
                    socket = next;
                    runtime.avatars_enabled.store(hs.avatars_enabled, std::sync::atomic::Ordering::Release);
                    let (tx, next_rx) = mpsc::unbounded_channel();
                    rx = next_rx;
                    {
                        let mut out = runtime.outbound.lock().unwrap();
                        let _ = tx.send(SignalEnvelope::new(
                            "profile_update",
                            json!({"nickname":out.nickname}),
                        ));
                        if let Some(voice) = &out.voice_state {
                            let _ = tx.send(voice.clone());
                        }
                        out.tx = Some(tx);
                    }
                    *runtime.local_peer_id.lock().unwrap() = hs.assigned_peer_id.clone();
                    let snapshot = {
                        let mut state = runtime.state.write().await;
                        state.local_peer_id = hs.assigned_peer_id;
                        state.host_instance_id = hs.host_instance_id;
                        state.password_protected = hs.password_protected;
                        state.signaling_reconnecting = false;
                        state.audio_share = Default::default();
                        state.peers.clear(); // The following room_state owns the new membership.
                        state.generation = 0;
                        state.last_rtt_ms = None;
                        state.mesh_warnings.clear();
                        state.clone()
                    };
                    emit_state(&app, &snapshot);
                    emit_network_status(&app, true, "ok", "");
                    break;
                }
                Err(err)
                    if [
                        "[invalid_password]",
                        "[subnet_denied]",
                        "[channel_mismatch]",
                        "[room_full]",
                    ]
                    .iter()
                    .any(|code| err.starts_with(code)) =>
                {
                    let snapshot = {
                        let mut state = runtime.state.write().await;
                        state.active = false;
                        state.signaling_reconnecting = false;
                        state.clone()
                    };
                    runtime.shutdown_tx.send_replace(true);
                    emit_state(&app, &snapshot);
                    emit_network_alert(&app, "auth_err", &err, None);
                    return;
                }
                Err(err) => {
                    if !warned_about_pin && err.contains("指纹固定校验失败") {
                        emit_network_alert(&app, "fingerprint_mismatch", "Host certificate fingerprint changed — please ask the host for a fresh invite code", None);
                        warned_about_pin = true;
                    }
                    delay = (delay * 2).min(15);
                }
            }
        }
    }
}

async fn drive_socket<R: tauri::Runtime>(
    runtime: &Arc<PeerRuntime>,
    app: &AppHandle<R>,
    socket: Socket,
    mut rx: mpsc::UnboundedReceiver<SignalEnvelope>,
) {
    let (mut sink, mut source) = socket.split();
    let writer = async {
        while let Some(env) = rx.recv().await {
            let text = serde_json::to_string(&env).expect("JSON signal envelope");
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
            if env.msg_type == "pong" {
                if let Some(id) = env.payload["activated_handover_id"].as_str() {
                    runtime.activation_flushed.send_replace(id.to_owned());
                }
            }
        }
    };
    let reader = async {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(HEARTBEAT_TIMEOUT, source.next()).await
        {
            match frame {
                Message::Text(text) => handle_peer_incoming(runtime, app, &text).await,
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    let heartbeat = async {
        let mut ticks = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            ticks.tick().await;
            if runtime
                .send_envelope(SignalEnvelope::new(
                    "ping",
                    json!({"ts": Utc::now().timestamp_millis()}),
                ))
                .is_err()
            {
                break;
            }
        }
    };
    let avatars = async {
        if runtime.supports_avatars() {
            if let Some(store) = &runtime.store {
                let mut changes = store.subscribe_avatar_changes();
                let mut last_hash = None;
                let mut burst = 0;
                loop {
                    if let Ok(image) = super::avatar::read_local(store.clone()).await {
                        let hash = image.as_ref().map(|a| a.hash.clone());
                        if hash != last_hash {
                            runtime.send_envelope(super::avatar::update_envelope(image.as_ref()))?;
                            last_hash = hash;
                            burst += 1;
                            if burst == 3 {
                                // Coalesce subsequent edits in the watch channel until the host window resets.
                                tokio::time::sleep(Duration::from_secs(11)).await;
                                burst = 0;
                            }
                        }
                    }
                    if changes.changed().await.is_err() { break; }
                }
            }
        }
        std::future::pending::<Result<(), String>>().await
    };
    tokio::select! { _ = writer => {}, _ = reader => {}, _ = heartbeat => {}, _ = avatars => {} }
}

async fn handle_peer_incoming<R: tauri::Runtime>(
    runtime: &Arc<PeerRuntime>,
    app: &AppHandle<R>,
    text: &str,
) {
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
            emit_network_alert(app, "auth_err", msg, None);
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
        "avatar_data" => {
            if let Some(image) = super::avatar::check_payload(env.payload, true).await {
                let _ = tauri::Emitter::emit(app, "room://avatar", &image);
                if runtime.state.read().await.channel_avatar_hash.as_ref() == Some(&image.hash) {
                    runtime.channel_image.send_replace(Some(Arc::new(image)));
                }
            }
        }
        "audio_share_revoked" | "audio_share_err" => {
            let (name, key) = if env.msg_type == "audio_share_err" { ("room://audio-share-error", "code") }
                else { ("room://audio-share-revoked", "reason") };
            let (host, peer) = { let snap = runtime.state.read().await; (snap.host_instance_id.clone(), snap.local_peer_id.clone()) };
            let _ = tauri::Emitter::emit(app, name, json!({ (key):env.payload[key], "host_instance_id":host, "peer_id":peer }));
        }
        "chat_msg" => {
            if let Ok(event) = serde_json::from_value::<super::ChatMessageEvent>(env.payload) {
                if event.host_instance_id == runtime.state.read().await.host_instance_id {
                    super::emit_chat_message(app, &event);
                }
            }
        }
        "chat_result" => runtime.finish_chat(&env.payload),
        "friend_req" | "friend_resp" => {
            let _ = runtime.receive_friend(app, &env).await;
        }
        "handover_req" => {
            if let Ok(req) = serde_json::from_value::<Request>(env.payload) {
                let snap = runtime.state.read().await;
                if req.channel_id != snap.channel_id || req.mode != snap.mode { return; }
                drop(snap);
                *runtime.incoming.lock().unwrap() = Some((req.clone(), tokio::time::Instant::now() + Duration::from_secs(15)));
                HandoverEvent::IncomingRequest(req).emit(app);
            }
        }
        "handover_invite" => {
            if let Ok(invite) = serde_json::from_value::<Migration>(env.payload) {
                let Ok(parsed) = decode_invite(&invite.invite_code) else { return };
                let snap = runtime.state.read().await;
                if !invite.invite_code.starts_with("lv2:") || parsed.channel_id != snap.channel_id ||
                    invite.channel_id != snap.channel_id || parsed.mode != snap.mode ||
                    invite.new_host_instance_id == snap.host_instance_id || Some(&parsed.fp) == snap.fingerprint.as_ref() { return; }
                let from_host_instance_id = snap.host_instance_id.clone();
                drop(snap);
                // This authenticated connection has handed off to a different pinned host.
                runtime.shutdown_tx.send_replace(true);
                HandoverEvent::Migrating { invite, stay_as_peer: true, from_host_instance_id }.emit(app);
            }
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
            snap.channel_avatar_hash = env.payload["channel_avatar_hash"].as_str()
                .filter(|h| crate::storage::avatar::valid_hash(h)).map(str::to_owned);
            snap.show_member_count = env.payload["show_member_count"].as_bool().unwrap_or(true);
            snap.channel_name = env.payload["channel_name"].as_str()
                .map(|s| crate::storage::friends::clean_label(s, 256)).filter(|s| !s.is_empty());
            snap.generation = generation;
            snap.audio_share = serde_json::from_value(env.payload["audio_share"].clone()).unwrap_or_default();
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
            let _ = runtime.send_envelope(SignalEnvelope::new("pong", json!({ "ts": ts })));
        }
        "pong" => {
            if let Some(id) = env.payload["committed_handover_id"].as_str() {
                let policy = serde_json::from_value(env.payload["audio_share_policy"].clone()).ok();
                runtime.committed.send_replace((id.to_string(), policy));
            }
            if let Some(ts) = env.payload.get("ts").and_then(|v| v.as_u64()) {
                let now = Utc::now().timestamp_millis() as u64;
                let rtt = now.saturating_sub(ts);
                let mut snap = runtime.state.write().await;
                snap.last_rtt_ms = Some(rtt);
                emit_state(app, &snap);
            }
        }
        other => {
            emit_log(
                app,
                "debug",
                "wss-client",
                format!("忽略未处理消息类型: {}", other),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    async fn serve_handshake(
        listener: &TcpListener,
        tls: &tokio_rustls::TlsAcceptor,
        reply: SignalEnvelope,
    ) -> tokio_tungstenite::WebSocketStream<tokio_rustls::server::TlsStream<TcpStream>> {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tls.accept(tcp).await.unwrap())
            .await
            .unwrap();
        let hello = ws.next().await.unwrap().unwrap();
        let hello: SignalEnvelope = serde_json::from_str(hello.to_text().unwrap()).unwrap();
        assert_eq!(hello.payload["channel_id"], "ch_0123456789abcdef");
        assert!(hello.payload["password"] == "fixture");
        ws.send(Message::Text(serde_json::to_string(&reply).unwrap().into()))
            .await
            .unwrap();
        ws
    }

    async fn run_restart_case(reject: bool) {
        use crate::network::encode_invite;
        use crate::security::{build_tls_server_config, load_or_create_identity, CertMode};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let identity =
            load_or_create_identity(CertMode::Ephemeral, std::path::Path::new("."), &[]).unwrap();
        let tls = tokio_rustls::TlsAcceptor::from(build_tls_server_config(&identity).unwrap());
        let invite = encode_invite(&InvitePayload {
            v: 2,
            mode: crate::storage::ChannelMode::Persistent,
            host: addr.ip().to_string(),
            port: addr.port(),
            channel_id: "ch_0123456789abcdef".into(),
            fp: identity.fingerprint_sha256,
        })
        .unwrap();
        let app = tauri::test::mock_app();
        let join = join_room_runtime(
            app.handle().clone(),
            invite,
            "Alice".into(),
            Some("fixture".into()),
        );
        let accepted = |peer| {
            SignalEnvelope::new(
                "auth_ok",
                json!({"member_session_id":peer, "host_instance_id":peer}),
            )
        };
        let (result, socket) =
            tokio::join!(join, serve_handshake(&listener, &tls, accepted("first")));
        let (runtime, _) = result.unwrap();
        drop(listener);
        drop(socket);
        loop {
            let snap = runtime.state.read().await.clone();
            assert!(snap.active);
            if snap.signaling_reconnecting {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let voice = SignalEnvelope::new(
            "voice_state",
            json!({"is_mic_muted":true,"is_deafened":false}),
        );
        assert!(runtime.send_envelope(voice).is_err());
        let listener = TcpListener::bind(addr).await.unwrap();
        let response = if reject {
            SignalEnvelope::new(
                "auth_err",
                json!({"code":"invalid_password","message":"Rejected"}),
            )
        } else {
            accepted("second")
        };
        if reject {
            runtime.trigger_reconnect();
        }
        let mut socket = serve_handshake(&listener, &tls, response).await;
        loop {
            let snap = runtime.state.read().await.clone();
            if !snap.signaling_reconnecting {
                assert_eq!(snap.active, !reject);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        if reject {
            runtime.trigger_reconnect();
            assert!(
                tokio::time::timeout(Duration::from_millis(2200), listener.accept())
                    .await
                    .is_err()
            );
        } else {
            assert_eq!(runtime.local_peer_id(), "second");
            let profile = socket.next().await.unwrap().unwrap();
            let voice = socket.next().await.unwrap().unwrap();
            assert!(profile.to_text().unwrap().contains("Alice"));
            assert!(voice.to_text().unwrap().contains("voice_state"));
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn reconnects_to_restarted_pinned_host() {
        tokio::time::timeout(Duration::from_secs(12), run_restart_case(false))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn fatal_reconnect_rejection_ends_session() {
        tokio::time::timeout(Duration::from_secs(12), run_restart_case(true))
            .await
            .unwrap();
    }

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
                ws.send(Message::Text(
                    serde_json::to_string(&err_env).unwrap().into(),
                ))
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
                ws.send(Message::Text(
                    serde_json::to_string(&ok_env).unwrap().into(),
                ))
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
