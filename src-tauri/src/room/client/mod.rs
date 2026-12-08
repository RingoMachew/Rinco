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
    activation_epoch: StdMutex<Option<(String, watch::Receiver<u64>)>>,
    activation_flushed: watch::Sender<String>,
    pub(super) committed: watch::Sender<(String, Option<super::audio_share::AudioShareState>)>,
    local_peer_id: StdMutex<String>,
    pub state: RwLock<RoomStateSnapshot>,
    pub(super) files: super::chat_transfer::PeerTransfers,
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

    pub(super) fn queue_activation(&self, id: &str, epoch: watch::Receiver<u64>) -> Result<watch::Receiver<String>, String> {
        let flushed = self.activation_flushed.subscribe();
        *self.activation_epoch.lock().unwrap() = Some((id.to_owned(), epoch));
        self.send_envelope(SignalEnvelope::new("pong", json!({"activated_handover_id":id})))?;
        Ok(flushed)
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
mod handshake;
mod session;
#[cfg(test)]
mod tests;

pub use handshake::perform_client_handshake;
use handshake::connect_with_timeout;
use session::drive_socket;

pub struct HandshakeSuccess {
    avatars_enabled: bool,
    pub assigned_peer_id: String,
    pub host_instance_id: String,
    pub password_protected: bool,
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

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
    let (peer, snapshot, activate) = prepare_peer(app.clone(), store, invite_code, nickname, password).await?;
    emit_state(&app, &snapshot);
    activate.send_replace(true);
    Ok((peer, snapshot))
}

pub(super) async fn prepare_peer<R: tauri::Runtime>(
    app: AppHandle<R>, store: Option<Arc<JsonFileStorage>>, invite_code: String, nickname: String, password: Option<String>,
) -> Result<(Arc<PeerRuntime>, RoomStateSnapshot, watch::Sender<bool>), String> {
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
        activation_epoch: StdMutex::new(None),
        activation_flushed: watch::channel(String::new()).0,
        committed: watch::channel((String::new(), None)).0,
        local_peer_id: StdMutex::new(hs.assigned_peer_id),
        state: RwLock::new(initial_snap.clone()),
        files: Default::default(),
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
    let (activate, mut net_ready) = watch::channel(false);
    let mut peer_ready = activate.subscribe();
    let mut tasks = runtime.tasks.lock().await;
    let net_watch_task = tokio::spawn(async move {
        if net_ready.wait_for(|ready| *ready).await.is_err() { return; }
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

    let peer = runtime.clone();
    let supervisor = tokio::spawn(async move {
        if peer_ready.wait_for(|ready| *ready).await.is_ok() {
            supervise(peer, app, invite, socket, out_rx).await;
        }
    });
    tasks.extend([supervisor, net_watch_task]);
    drop(tasks);
    Ok((runtime, initial_snap, activate))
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
