use super::auth::{AuthReject, IpRateLimiter, RoomAuthenticator};
use super::protocol::{
    emit_log, emit_network_status, emit_rtc_signal, emit_state, sanitize_nickname, ws_config,
    MeshIsolationWarning, PeerSummary, RoomSignalEvent, RoomStateSnapshot, SignalEnvelope,
    ADAPTER_CHECK_INTERVAL, AUTH_TIMEOUT, CAPABILITIES, HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT,
    MAX_ROOM_MEMBERS,
};
use crate::network::{
    encode_invite, is_same_ipv4_subnet, list_ipv4_adapters, normalize_ipv4, InvitePayload,
};
use crate::security::{build_tls_server_config, load_or_create_identity, CertMode};
use crate::storage::{ChannelMode, JsonFileStorage};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Mutex, RwLock};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

pub struct ConnectedPeer {
    pub(super) chat_ready: bool,
    pub(super) chat_window: super::chat::ChatWindow,
    pub(super) last_report: Option<Instant>,
    pub summary: PeerSummary,
    pub tx: mpsc::UnboundedSender<SignalEnvelope>,
    pub last_seen: Arc<StdMutex<Instant>>,
    pub abort_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct HostState {
    pub audio_share: super::audio_share::AudioShareState,
    pub show_member_count: bool,
    pub avatars: super::avatar::HostAvatars,
    pub host_chat_window: super::chat::ChatWindow,
    pub friend_requests: super::friend_signaling::HostRequests,
    pub pending_handover: Option<super::handover::PendingHandover>,
    pub transferring: bool,
    pub max_members: usize,
    pub local_profile: (String, bool, bool),
    pub mesh_reports: HashMap<String, Vec<String>>,
    pub generation: u64,
    pub peers: HashMap<String, ConnectedPeer>,
    pub last_rtt_ms: Option<u64>,
}

pub struct HostRuntime {
    pub channel_name: Option<String>,
    pub storage: Arc<JsonFileStorage>,
    pub device_fp: String,
    pub report_secret: Option<super::report::ReportSecret>,
    pub activated: watch::Sender<bool>,
    pub channel_id: String,
    pub host_instance_id: String,
    pub local_peer_id: String,
    pub mode: ChannelMode,
    pub invite_code: String,
    pub fingerprint: String,
    pub listen_addr: String,
    pub allowed_subnet: Option<(Ipv4Addr, u8)>,
    pub auth: Arc<RoomAuthenticator>,
    pub rate_limiter: Arc<IpRateLimiter>,
    pub state: RwLock<HostState>,
    pub shutdown_tx: watch::Sender<bool>,
    pub tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl HostRuntime {
    /// Atomically registers a new peer under the single `HostState` write lock.
    pub async fn try_register_peer(
        &self,
        peer_id: String,
        device_fp: Option<String>,
        nickname: String,
        capabilities: Vec<String>,
        tx: mpsc::UnboundedSender<SignalEnvelope>,
        last_seen: Arc<StdMutex<Instant>>,
        abort_tx: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<u64, String> {
        let mut st = self.state.write().await;
        if st.transferring { return Err("Host transfer in progress".into()); }
        let current_total = st.peers.len() + 1;
        if !st.peers.contains_key(&peer_id) && current_total >= st.max_members {
            return Err(format!(
                "房间人数已达上限 ({}/{})",
                current_total, st.max_members
            ));
        }
        let resolved_name = sanitize_nickname(&nickname, "成员", &peer_id);
        st.peers.insert(
            peer_id.clone(),
            ConnectedPeer {
                chat_ready: false,
                chat_window: Default::default(),
                last_report: None,
                summary: PeerSummary {
                    avatar_hash: None,
                    device_fp,
                    peer_id,
                    role: "peer".to_string(),
                    capabilities,
                    nickname: resolved_name,
                    is_mic_muted: false,
                    is_deafened: false,
                },
                tx,
                last_seen,
                abort_tx,
            },
        );
        st.generation += 1;
        Ok(st.generation)
    }

    pub async fn set_max_members(&self, new_max: usize) -> Result<usize, String> {
        if !(2..=MAX_ROOM_MEMBERS).contains(&new_max) {
            return Err(format!("房间最大人数必须在 2 到 {} 之间", MAX_ROOM_MEMBERS));
        }
        let mut st = self.state.write().await;
        let current_online = st.peers.len() + 1;
        if new_max < current_online {
            return Err(format!(
                "房间当前已有 {} 人，上限不能低于当前人数",
                current_online
            ));
        }
        st.audio_share.max_concurrent = st.audio_share.max_concurrent.min(new_max);
        st.max_members = new_max;
        Ok(new_max)
    }

    pub async fn update_peer_nickname(&self, peer_id: &str, raw_nickname: &str) {
        let resolved = sanitize_nickname(
            raw_nickname,
            if peer_id == self.local_peer_id { "房主" } else { "成员" },
            peer_id,
        );
        let mut st = self.state.write().await;
        if peer_id == self.local_peer_id {
            st.local_profile.0 = resolved;
        } else if let Some(peer) = st.peers.get_mut(peer_id) {
            peer.summary.nickname = resolved;
        }
    }

    pub async fn update_peer_voice_state(&self, peer_id: &str, is_mic_muted: bool, is_deafened: bool) {
        let mut st = self.state.write().await;
        if peer_id == self.local_peer_id {
            st.local_profile.1 = is_mic_muted;
            st.local_profile.2 = is_deafened;
        } else if let Some(peer) = st.peers.get_mut(peer_id) {
            peer.summary.is_mic_muted = is_mic_muted;
            peer.summary.is_deafened = is_deafened;
        }
    }

    pub async fn set_mesh_report(&self, reporter_id: &str, unreachable: Vec<String>) {
        let mut st = self.state.write().await;
        if unreachable.is_empty() {
            st.mesh_reports.remove(reporter_id);
        } else {
            st.mesh_reports.insert(reporter_id.to_string(), unreachable);
        }
    }

    pub async fn remove_peer(&self, peer_id: &str) -> bool {
        let mut st = self.state.write().await;
        let removed = st.peers.remove(peer_id).is_some();
        st.prune_avatars();
        if removed {
            st.audio_share.forget(peer_id);
            st.friend_requests.forget(peer_id);
            st.generation += 1;
            st.mesh_reports.remove(peer_id);
            for list in st.mesh_reports.values_mut() {
                list.retain(|pid| pid != peer_id);
            }
            st.mesh_reports.retain(|_, list| !list.is_empty());
        }
        removed
    }

    fn compute_mesh_warnings(st: &HostState, peers_list: &[PeerSummary]) -> Vec<MeshIsolationWarning> {
        let name_map: HashMap<&str, &str> = peers_list
            .iter()
            .map(|p| {
                let display = if p.nickname.is_empty() {
                    p.peer_id.as_str()
                } else {
                    p.nickname.as_str()
                };
                (p.peer_id.as_str(), display)
            })
            .collect();

        let mut pairs: BTreeSet<(String, String)> = BTreeSet::new();
        for (reporter, targets) in &st.mesh_reports {
            if !name_map.contains_key(reporter.as_str()) {
                continue;
            }
            for target in targets {
                if target == reporter || !name_map.contains_key(target.as_str()) {
                    continue;
                }
                if reporter < target {
                    pairs.insert((reporter.clone(), target.clone()));
                } else {
                    pairs.insert((target.clone(), reporter.clone()));
                }
            }
        }

        pairs
            .into_iter()
            .map(|(a, b)| MeshIsolationWarning {
                peer_a_name: name_map.get(a.as_str()).copied().unwrap_or(&a).to_string(),
                peer_b_name: name_map.get(b.as_str()).copied().unwrap_or(&b).to_string(),
                peer_a_id: a,
                peer_b_id: b,
            })
            .collect()
    }

    pub async fn route_rtc_signal<R: tauri::Runtime>(
        &self,
        authenticated_from: &str,
        env: &SignalEnvelope,
        app: Option<&AppHandle<R>>,
    ) -> Result<(), String> {
        let kind = env
            .payload
            .get("kind")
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

        if to == self.local_peer_id || to.is_empty() {
            if let Some(app_handle) = app {
                emit_rtc_signal(
                    app_handle,
                    RoomSignalEvent {
                        kind,
                        from: authenticated_from.to_string(),
                        to: self.local_peer_id.clone(),
                        generation,
                        data,
                    },
                );
            }
            return Ok(());
        }

        let sanitized_env = SignalEnvelope {
            v: env.v,
            id: env.id.clone(),
            msg_type: env.msg_type.clone(),
            payload: json!({
                "kind": kind,
                "from": authenticated_from,
                "to": to,
                "generation": generation,
                "data": data,
            }),
        };

        let st = self.state.read().await;
        if let Some(target) = st.peers.get(&to) {
            let _ = target.tx.send(sanitized_env);
        }
        Ok(())
    }

    pub async fn snapshot(&self) -> RoomStateSnapshot {
        let st = self.state.read().await;
        self.snapshot_locked(&st)
    }

    fn snapshot_locked(&self, st: &HostState) -> RoomStateSnapshot {
        let (host_name, host_muted, host_deafened) = st.local_profile.clone();
        let mut peers = vec![PeerSummary {
            avatar_hash: st.avatars.local_hash.clone(),
            device_fp: Some(self.device_fp.clone()),
            peer_id: self.local_peer_id.clone(),
            role: "host".to_string(),
            capabilities: CAPABILITIES.iter().map(|s| s.to_string()).collect(),
            nickname: host_name,
            is_mic_muted: host_muted,
            is_deafened: host_deafened,
        }];
        let mut remote_peers: Vec<PeerSummary> =
            st.peers.values().map(|p| p.summary.clone()).collect();
        remote_peers.sort_by(|a, b| a.peer_id.cmp(&b.peer_id));
        peers.extend(remote_peers);

        let mesh_warnings = Self::compute_mesh_warnings(st, &peers);

        RoomStateSnapshot {
            audio_share: st.audio_share.snapshot(),
            channel_name: self.channel_name.clone(),
            channel_avatar_hash: st.avatars.channel_hash.clone(),
            show_member_count: st.show_member_count,
            active: true,
            signaling_reconnecting: false,
            role: "host".to_string(),
            channel_id: self.channel_id.clone(),
            host_instance_id: self.host_instance_id.clone(),
            local_peer_id: self.local_peer_id.clone(),
            mode: self.mode,
            generation: st.generation,
            max_members: st.max_members,
            password_protected: self.auth.is_password_protected(),
            invite_code: Some(self.invite_code.clone()),
            fingerprint: Some(self.fingerprint.clone()),
            listen_addr: Some(self.listen_addr.clone()),
            peers,
            mesh_warnings,
            last_rtt_ms: st.last_rtt_ms,
        }
    }

    pub async fn broadcast_room_state<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        self.broadcast_room_state_opt(Some(app)).await;
    }

    pub async fn broadcast_room_state_opt<R: tauri::Runtime>(&self, app: Option<&AppHandle<R>>) {
        let state = self.state.read().await;
        let snap = self.snapshot_locked(&state);
        let env = SignalEnvelope::new(
            "room_state",
            json!({
                "channel_id": snap.channel_id,
                "audio_share": snap.audio_share,
                "channel_name": snap.channel_name,
                "channel_avatar_hash": snap.channel_avatar_hash,
                "show_member_count": snap.show_member_count,
                "host_instance_id": snap.host_instance_id,
                "mode": snap.mode,
                "generation": snap.generation,
                "max_members": snap.max_members,
                "password_protected": snap.password_protected,
                "peers": snap.peers,
                "mesh_warnings": snap.mesh_warnings,
            }),
        );
        // Queue this exact snapshot before a later policy mutation can enqueue its revocations.
        for peer in state.peers.values().filter(|p| p.chat_ready) {
            let _ = peer.tx.send(env.clone());
        }
        drop(state);
        if let Some(app_handle) = app {
            emit_state(app_handle, &snap);
        }
    }

    pub async fn send_rtc_to_peer(
        &self,
        kind: String,
        to: String,
        generation: u64,
        data: Value,
    ) -> Result<(), String> {
        let env = SignalEnvelope::new(
            "rtc_signal",
            json!({
                "kind": kind,
                "from": self.local_peer_id,
                "to": to,
                "generation": generation,
                "data": data,
            }),
        );
        let st = self.state.read().await;
        if let Some(peer) = st.peers.get(&to) {
            peer.tx
                .send(env)
                .map_err(|_| format!("发送 rtc_signal 到 {} 失败", to))
        } else {
            Err(format!("目标对端 {} 不在线", to))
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
        let mut st = self.state.write().await;
        st.peers.clear();
        st.avatars = Default::default();
        st.mesh_reports.clear();
    }
}

#[derive(Default)]
pub struct HostChannel {
    pub audio_share: super::audio_share::AudioShareState,
    pub id: Option<String>,
    pub name: Option<String>,
    pub promoting: bool,
    pub show_member_count: Option<bool>,
}

pub async fn start_host_runtime<R: tauri::Runtime>(
    app: AppHandle<R>,
    storage: Arc<JsonFileStorage>,
    bind_ip: String,
    port: u16,
    cert_mode: CertMode,
    channel_mode: ChannelMode,
    max_members: usize,
    nickname: String,
    password: Option<String>,
    strict_subnet_only: bool,
    channel: HostChannel,
) -> Result<(Arc<HostRuntime>, RoomStateSnapshot), String> {
    let promoting = channel.promoting;
    if promoting && !bind_ip.parse::<Ipv4Addr>().is_ok_and(|ip| !ip.is_unspecified() && !ip.is_multicast() && !ip.is_broadcast()) {
        return Err("Select a local IPv4 adapter for the new host".into());
    }
    let channel_id = match channel.id {
        Some(id) if id.len() == 19 && id.starts_with("ch_") && id.as_bytes()[3..].iter().all(u8::is_ascii_hexdigit) => id.to_ascii_lowercase(),
        Some(_) => return Err("Invalid channel ID".into()),
        None => format!("ch_{}", hex::encode(&Uuid::new_v4().as_bytes()[..8])),
    };
    let report_secret = super::report::ReportSecret::new(password.as_deref());
    let auth = Arc::new(RoomAuthenticator::new(password).await?);
    let rate_limiter = Arc::new(IpRateLimiter::new());

    let allowed_subnet = if strict_subnet_only {
        if let Ok(host_v4) = bind_ip.parse::<Ipv4Addr>() {
            if host_v4.is_loopback() {
                None
            } else {
                let bind_ip_clone = bind_ip.clone();
                let prefix_len = tokio::task::spawn_blocking(list_ipv4_adapters)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .and_then(|adapters| {
                        adapters
                            .into_iter()
                            .find(|a| a.ip == bind_ip_clone)
                            .and_then(|a| a.prefix_len)
                    })
                    .unwrap_or(24);
                Some((host_v4, prefix_len))
            }
        } else {
            None
        }
    } else {
        None
    };

    let mut avatar_updates = storage.subscribe_avatar_changes();
    let identity_store = storage.clone();
    let san = bind_ip.clone();
    let image_id = channel_id.clone();
    let (device_fp, identity, avatar, channel_avatar) = tokio::task::spawn_blocking(move || {
        let device = identity_store.device_identity()?;
        let device_fp = device.fingerprint_sha256.clone();
        let identity = match cert_mode {
            CertMode::PersistentDevice => device,
            CertMode::Ephemeral => load_or_create_identity(cert_mode, Path::new("."), &[san])?,
        };
        Ok::<_,String>((device_fp, identity, identity_store.load_avatar().ok().flatten(),
            if channel_mode == ChannelMode::Persistent { identity_store.load_channel_avatar(&image_id)? } else { None } ))
    }).await.map_err(|e| e.to_string())??;
    let server_cfg = build_tls_server_config(&identity)?;
    let acceptor = TlsAcceptor::from(server_cfg);

    let bind_addr: SocketAddr = format!("{}:{}", bind_ip, port)
        .parse()
        .map_err(|e| format!("无效监听地址 {}:{}: {}", bind_ip, port, e))?;
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("绑定 WSS 监听端口失败 ({}): {}", bind_addr, e))?;
    let actual_addr = listener
        .local_addr()
        .map_err(|e| format!("获取本地监听地址失败: {}", e))?;

    let host_instance_id = Uuid::new_v4().to_string();
    let local_peer_id = format!("host-{}", &host_instance_id[..8]);
    let host_nickname = sanitize_nickname(&nickname, "房主", &local_peer_id);
    let clamped_max = max_members.clamp(2, MAX_ROOM_MEMBERS);

    let invite_payload = InvitePayload {
        v: 2,
        mode: channel_mode,
        host: bind_ip.clone(),
        port: actual_addr.port(),
        channel_id: channel_id.clone(),
        fp: identity.fingerprint_sha256.clone(),
    };
    let invite_code = encode_invite(&invite_payload)?;
    let (shutdown_tx, _) = watch::channel(false);

    let runtime = Arc::new(HostRuntime {
        channel_name: channel.name.map(|s| crate::storage::friends::clean_label(&s, 256)).filter(|s| !s.is_empty()),
        device_fp,
        report_secret,
        storage,
        activated: watch::channel(!promoting).0,
        channel_id,
        host_instance_id,
        local_peer_id,
        mode: channel_mode,
        invite_code,
        fingerprint: identity.fingerprint_sha256,
        listen_addr: actual_addr.to_string(),
        allowed_subnet,
        auth,
        rate_limiter,
        state: RwLock::new(HostState {
            audio_share: channel.audio_share.policy_only(clamped_max),
            show_member_count: channel.show_member_count.unwrap_or(true),
            avatars: super::avatar::HostAvatars::new(avatar, channel_avatar),
            host_chat_window: Default::default(),
            friend_requests: Default::default(),
            pending_handover: None,
            transferring: false,
            max_members: clamped_max,
            local_profile: (host_nickname, false, false),
            mesh_reports: HashMap::new(),
            generation: 1,
            peers: HashMap::new(),
            last_rtt_ms: None,
        }),
        shutdown_tx: shutdown_tx.clone(),
        tasks: Mutex::new(Vec::new()),
    });

    // Accept loop
    let rt_accept = runtime.clone();
    let app_accept = app.clone();
    let mut rx_accept = shutdown_tx.subscribe();
    let accept_handle = tokio::spawn(async move {
        let subnet_desc = match rt_accept.allowed_subnet {
            Some((ip, plen)) => format!("开启 ({}/{})", ip, plen),
            None if strict_subnet_only => "本机回环免校验".to_string(),
            None => "已关闭".to_string(),
        };
        emit_log(
            &app_accept,
            "info",
            "wss-server",
            format!(
                "TLS 1.3 WSS 服务已启动: wss://{} (max_members={}, 子网准入校验: {}, fp={}...)",
                actual_addr,
                clamped_max,
                subnet_desc,
                &rt_accept.fingerprint[..12]
            ),
        );

        loop {
            tokio::select! {
                _ = rx_accept.changed() => break,
                res = listener.accept() => {
                    match res {
                        Ok((tcp_stream, remote_addr)) => {
                            let acc = acceptor.clone();
                            let rt = rt_accept.clone();
                            let app_conn = app_accept.clone();
                            let conn_shutdown = rt_accept.shutdown_tx.subscribe();
                            let conn_task = tokio::spawn(async move {
                                handle_host_client(
                                    tcp_stream,
                                    remote_addr,
                                    acc,
                                    rt,
                                    app_conn,
                                    conn_shutdown,
                                    AUTH_TIMEOUT,
                                )
                                .await;
                            });
                            // Prune finished JoinHandles to prevent unbounded growth (B4)
                            let mut tasks = rt_accept.tasks.lock().await;
                            tasks.retain(|h| !h.is_finished());
                            tasks.push(conn_task);
                        }
                        Err(e) => {
                            emit_log(&app_accept, "error", "wss-server", format!("accept 异常: {}", e));
                            break;
                        }
                    }
                }
            }
        }
    });

    // 5s ping + 15s timeout sweeper
    let rt_ping = runtime.clone();
    let app_ping = app.clone();
    let mut rx_ping = shutdown_tx.subscribe();
    let host_ping_handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_ping.changed() => break,
                _ = interval.tick() => {
                    let ts = Utc::now().timestamp_millis() as u64;
                    let env = SignalEnvelope::new("ping", json!({ "ts": ts }));
                    let mut timed_out_peers: Vec<String> = Vec::new();
                    {
                        let st = rt_ping.state.read().await;
                        for (pid, peer) in &st.peers {
                            let elapsed = peer
                                .last_seen
                                .lock()
                                .map(|t| t.elapsed())
                                .unwrap_or(Duration::ZERO);
                            if elapsed > HEARTBEAT_TIMEOUT {
                                timed_out_peers.push(pid.clone());
                            } else {
                                let _ = peer.tx.send(env.clone());
                            }
                        }
                    }

                    if !timed_out_peers.is_empty() {
                        {
                            let mut st = rt_ping.state.write().await;
                            for pid in &timed_out_peers {
                                if let Some(mut removed) = st.peers.remove(pid) {
                                    if let Some(abort_tx) = removed.abort_tx.take() {
                                        let _ = abort_tx.send(());
                                    }
                                    st.prune_avatars();
                                    st.audio_share.forget(pid);
                                    st.mesh_reports.remove(pid);
                                    for list in st.mesh_reports.values_mut() {
                                        list.retain(|p| p != pid);
                                    }
                                    st.mesh_reports.retain(|_, list| !list.is_empty());
                                    emit_log(
                                        &app_ping,
                                        "warn",
                                        "wss-server",
                                        format!("成员 {} 心跳超时 (>15s)，已判定离线并移除", pid),
                                    );
                                }
                            }
                            st.generation += 1;
                        }
                        rt_ping.broadcast_room_state(&app_ping).await;
                    }
                }
            }
        }
    });

    // 3s bound adapter online monitor using spawn_blocking (W3)
    let app_net = app.clone();
    let watched_ip = bind_ip;
    let mut rx_net = shutdown_tx.subscribe();
    let mut activation = runtime.activated.subscribe();
    let net_watch_handle = tokio::spawn(async move {
        if activation.wait_for(|ready| *ready).await.is_err() { return; }
        emit_network_status(&app_net, true, "ok", "");
        let mut prev_ok = true;
        let mut interval = tokio::time::interval(ADAPTER_CHECK_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_net.changed() => break,
                _ = interval.tick() => {
                    if let Ok(Ok(adapters)) = tokio::task::spawn_blocking(list_ipv4_adapters).await {
                        let is_up = adapters.iter().any(|a| a.ip == watched_ip && a.is_up);
                        if !is_up && prev_ok {
                            prev_ok = false;
                            let reason = format!(
                                "本机监听网卡 {} 已下线或被禁用，请检查 Radmin VPN 或网络连接",
                                watched_ip
                            );
                            emit_log(&app_net, "error", "network", &reason);
                            emit_network_status(&app_net, false, "adapter_down", reason);
                        } else if is_up && !prev_ok {
                            prev_ok = true;
                            emit_log(
                                &app_net,
                                "info",
                                "network",
                                format!("监听网卡 {} 已恢复在线", watched_ip),
                            );
                            emit_network_status(&app_net, true, "ok", "");
                        }
                    }
                }
            }
        }
    });

    {
        let mut tasks = runtime.tasks.lock().await;
        let avatar_host = runtime.clone();
        let avatar_app = app.clone();
        tasks.push(tokio::spawn(async move {
            while avatar_updates.changed().await.is_ok() {
                if let Ok(image) = super::avatar::read_local(avatar_host.storage.clone()).await {
                    let active = *avatar_host.activated.borrow();
                    avatar_host.set_avatar(active.then_some(&avatar_app), &avatar_host.local_peer_id, image).await;
                }
                if avatar_host.mode == ChannelMode::Persistent {
                    let store = avatar_host.storage.clone();
                    let id = avatar_host.channel_id.clone();
                    if let Ok(Ok(image)) = tokio::task::spawn_blocking(move || store.load_channel_avatar(&id)).await {
                        let active = *avatar_host.activated.borrow();
                        avatar_host.set_channel_avatar(active.then_some(&avatar_app), image).await;
                    }
                }
            }
        }));
        tasks.push(accept_handle);
        tasks.push(host_ping_handle);
        tasks.push(net_watch_handle);
    }

    let snap = runtime.snapshot().await;
    if !promoting { emit_state(&app, &snap); }
    Ok((runtime, snap))
}

fn log_host<R: tauri::Runtime>(app: Option<&AppHandle<R>>, level: &str, source: &str, message: impl Into<String>) {
    if let Some(app_handle) = app {
        emit_log(app_handle, level, source, message);
    }
}

async fn handle_host_client<R: tauri::Runtime>(
    tcp_stream: TcpStream,
    remote_addr: SocketAddr,
    acceptor: TlsAcceptor,
    runtime: Arc<HostRuntime>,
    app: AppHandle<R>,
    shutdown_rx: watch::Receiver<bool>,
    auth_timeout: Duration,
) {
    let tls_stream = match acceptor.accept(tcp_stream).await {
        Ok(s) => s,
        Err(e) => {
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
    handle_host_ws_stream(verified_client_fp, tls_stream, remote_addr, runtime, Some(app), shutdown_rx, auth_timeout)
        .await;
}

pub(crate) async fn handle_host_ws_stream<S, R: tauri::Runtime>(
    verified_client_fp: Option<String>,
    stream: S,
    remote_addr: SocketAddr,
    runtime: Arc<HostRuntime>,
    app: Option<AppHandle<R>>,
    mut shutdown_rx: watch::Receiver<bool>,
    auth_timeout: Duration,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let ws_stream = match tokio_tungstenite::accept_async_with_config(stream, Some(ws_config())).await
    {
        Ok(ws) => ws,
        Err(e) => {
            log_host(
                app.as_ref(),
                "warn",
                "wss-server",
                format!("来自 {} 的 WebSocket 升级失败: {}", remote_addr, e),
            );
            return;
        }
    };

    // The successor already serves pinned TLS/WSS while the old room is active.
    // Publish membership and process room traffic only after the local role swap.
    let mut activation = runtime.activated.subscribe();
    tokio::select! {
        _ = shutdown_rx.changed() => return,
        result = activation.wait_for(|active| *active) => if result.is_err() { return; }
    }

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<SignalEnvelope>();
    // Keep bulk replies bounded when the requester reads slowly.
    let (avatar_tx, mut avatar_rx) = mpsc::channel::<Arc<crate::storage::avatar::Avatar>>(MAX_ROOM_MEMBERS * 2);
    let (abort_tx, mut abort_rx) = tokio::sync::oneshot::channel::<()>();
    let last_seen = Arc::new(StdMutex::new(Instant::now()));

    let app_write = app.clone();
    let write_task = tokio::spawn(async move {
        loop {
            let env = tokio::select! {
                biased;
                Some(env) = out_rx.recv() => env,
                Some(image) = avatar_rx.recv() => SignalEnvelope::new("avatar_data", json!(image.as_ref())),
                else => break,
            };
            if let Ok(text) = serde_json::to_string(&env) {
                if let Err(e) = ws_sink.send(Message::Text(text.into())).await {
                    log_host(
                        app_write.as_ref(),
                        "warn",
                        "wss-server",
                        format!("向 {} 发送消息失败: {}", remote_addr, e),
                    );
                    break;
                }
            }
        }
    });

    let mut registered_peer_id: Option<String> = None;
    let mut abort_tx_opt = Some(abort_tx);
    let auth_deadline = tokio::time::Instant::now() + auth_timeout;
    let remote_ip = remote_addr.ip();
    let mut avatar_updates = super::avatar::AvatarWindow::new(3, Duration::from_secs(10));
    let mut avatar_reads = super::avatar::AvatarWindow::new(MAX_ROOM_MEMBERS * 3, Duration::from_secs(5));

    loop {
        let msg_opt = if registered_peer_id.is_none() {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = &mut abort_rx => break,
                _ = tokio::time::sleep_until(auth_deadline) => {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("来自 {} 的连接握手认证超时", remote_addr),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": "auth_timeout", "message": "握手认证超时" }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }
                next = ws_source.next() => next,
            }
        } else {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = &mut abort_rx => break,
                next = ws_source.next() => next,
            }
        };

        let Some(msg_res) = msg_opt else {
            break;
        };

        if let Ok(mut guard) = last_seen.lock() {
            *guard = Instant::now();
        }

        let text = match msg_res {
            Ok(Message::Text(t)) => t,
            Ok(Message::Close(_)) => break,
            Ok(_) => continue,
            Err(e) => {
                log_host(
                    app.as_ref(),
                    "warn",
                    "wss-server",
                    format!("读取 {} 消息失败: {}", remote_addr, e),
                );
                break;
            }
        };

        let env: SignalEnvelope = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => {
                log_host(
                    app.as_ref(),
                    "warn",
                    "wss-server",
                    format!("来自 {} 的信令 JSON 格式无效", remote_addr),
                );
                continue;
            }
        };

        // Pre-auth guard: before authentication completes, ONLY allow `auth_hello` / `hello`.
        if registered_peer_id.is_none()
            && env.msg_type != "auth_hello"
            && env.msg_type != "hello"
        {
            log_host(
                app.as_ref(),
                "warn",
                "wss-server",
                format!(
                    "拒绝未认证连接 {} 发送 {}，已断开",
                    remote_addr, env.msg_type
                ),
            );
            let _ = out_tx.send(SignalEnvelope::new(
                "auth_err",
                json!({ "code": "auth_required", "message": "未完成握手认证" }),
            ));
            tokio::time::sleep(Duration::from_millis(80)).await;
            break;
        }

        match env.msg_type.as_str() {
            "auth_hello" | "hello" => {
                // B1: Reject duplicate hello on an already-authenticated connection
                if registered_peer_id.is_some() {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("拒绝已认证连接 {} 重复发送握手消息", remote_addr),
                    );
                    continue;
                }

                // 0. Source IP subnet admission check (earliest gate, before rate limiter/password/room_state)
                if let Some((host_v4, prefix_len)) = runtime.allowed_subnet {
                    let allowed = if remote_ip.is_loopback() {
                        true
                    } else {
                        match normalize_ipv4(remote_ip) {
                            Some(remote_v4) => is_same_ipv4_subnet(host_v4, prefix_len, remote_v4),
                            None => false,
                        }
                    };
                    if !allowed {
                        log_host(
                            app.as_ref(),
                            "warn",
                            "wss-server",
                            format!(
                                "拒绝非同子网来源 {} 加入（期望子网 {}/{}）",
                                remote_ip, host_v4, prefix_len
                            ),
                        );
                        let _ = out_tx.send(SignalEnvelope::new(
                            "auth_err",
                            json!({
                                "code": "subnet_denied",
                                "message": "来源 IP 与房主不在同一子网，请确认已加入同一个 Radmin VPN 网络",
                            }),
                        ));
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        break;
                    }
                }

                // 1. Check per-IP rate limiter
                if let Err(retry_after_secs) = runtime.rate_limiter.check(remote_ip) {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("{} 触发密码限流，冷却 {} 秒", remote_addr, retry_after_secs),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({
                            "code": "rate_limited",
                            "retry_after_secs": retry_after_secs,
                            "message": format!("密码尝试过于频繁，请 {} 秒后再试", retry_after_secs),
                        }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                // 2. Check channel_id
                let channel_id = env
                    .payload
                    .get("channel_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if channel_id != runtime.channel_id {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("{} channel_id 不匹配，拒绝握手", remote_addr),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": "channel_mismatch", "message": "房间 ID 不匹配" }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                // 3. Verify room password if password_protected == true (no lock held!)
                if runtime.auth.is_password_protected() && !runtime.is_trusted_friend(verified_client_fp.as_deref()).await {
                    let candidate_pwd = env.payload.get("password").and_then(|v| v.as_str());
                    match runtime.auth.verify_password(candidate_pwd).await {
                        Ok(()) => {}
                        Err(AuthReject::ServerBusy) => {
                            log_host(
                                app.as_ref(),
                                "warn",
                                "wss-server",
                                format!("鉴权并发已满，拒绝 {} 请求", remote_addr),
                            );
                            let _ = out_tx.send(SignalEnvelope::new(
                                "auth_err",
                                json!({
                                    "code": "server_busy",
                                    "message": "房主鉴权繁忙，请稍后再试",
                                }),
                            ));
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                        Err(AuthReject::InvalidPassword) => {
                            let backoff_opt = runtime.rate_limiter.record_failure(remote_ip);
                            let msg = match backoff_opt {
                                Some(secs) => format!("房间密码错误，请 {} 秒后再试", secs),
                                None => "房间密码错误".to_string(),
                            };
                            log_host(
                                app.as_ref(),
                                "warn",
                                "wss-server",
                                format!("{} 房间密码校验失败", remote_addr),
                            );
                            let _ = out_tx.send(SignalEnvelope::new(
                                "auth_err",
                                json!({
                                    "code": "invalid_password",
                                    "retry_after_secs": backoff_opt,
                                    "message": msg,
                                }),
                            ));
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            break;
                        }
                    }
                }

                // 4. Clear IP failure history and atomically register peer
                runtime.rate_limiter.record_success(remote_ip);

                // B1: Server-authoritative member_session_id (ignore client-claimed peer_id)
                let assigned_peer_id = format!("peer-{}", &Uuid::new_v4().to_string()[..8]);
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
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_else(|| vec!["voice_mesh_v1".to_string()]);

                if let Err(err_msg) = runtime
                    .try_register_peer(
                        assigned_peer_id.clone(),
                        verified_client_fp.clone(),
                        nickname,
                        caps.clone(),
                        out_tx.clone(),
                        last_seen.clone(),
                        abort_tx_opt.take(),
                    )
                    .await
                {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("拒绝 {} 加入: {}", remote_addr, err_msg),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": "room_full", "message": err_msg }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                log_host(
                    app.as_ref(),
                    "info",
                    "wss-server",
                    format!(
                        "对端 {} ({}) 握手成功, capabilities={:?}",
                        assigned_peer_id, remote_addr, caps
                    ),
                );

                // 5. Send auth_ok and broadcast room_state
                let _ = out_tx.send(SignalEnvelope::new(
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
                ));

                if let Some(peer) = runtime.state.write().await.peers.get_mut(&assigned_peer_id) {
                    peer.chat_ready = true;
                }
                registered_peer_id = Some(assigned_peer_id);
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "rtc_signal" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let _ = runtime
                    .route_rtc_signal(auth_peer_id, &env, app.as_ref())
                    .await;
            }
            "handover_ready" | "handover_reject" => {
                if let Some(id) = registered_peer_id.as_deref() {
                    runtime.handover_response(id, &env, app.as_ref()).await;
                }
            }
            "friend_req" | "friend_resp" => {
                if let (Some(sender), Some(app)) = (registered_peer_id.as_deref(), app.as_ref()) {
                    let _ = runtime.route_friend(app, sender, &env).await;
                }
            }
            "avatar_put" | "avatar_clear" => {
                if !avatar_updates.admit() { continue; }
                if let Some(id) = registered_peer_id.as_deref() {
                    let avatar = if env.msg_type == "avatar_put" {
                        let Some(image) = super::avatar::check_payload(env.payload, false).await else { continue };
                        Some(image)
                    } else { None };
                    runtime.set_avatar(app.as_ref(), id, avatar).await;
                }
            }
            "avatar_get" => {
                if !avatar_reads.admit() { continue; }
                if let Some(hash) = env.payload["hash"].as_str() {
                    if let Some(image) = runtime.avatar(hash).await {
                        match avatar_tx.try_send(image) {
                            Ok(()) => (),
                            Err(mpsc::error::TrySendError::Full(_)) => log_host(
                                app.as_ref(), "warn", "wss-server", "Avatar reply queue full.",
                            ),
                            Err(mpsc::error::TrySendError::Closed(_)) => break,
                        }
                    }
                }
            }
            "audio_share_start" | "audio_share_stop" => {
                if let Some(sender) = registered_peer_id.as_deref() {
                    let start = (env.msg_type == "audio_share_start").then_some(&env.payload);
                    if let Err(code) = runtime.share_request(app.as_ref(), sender, start).await {
                        let _ = out_tx.send(SignalEnvelope::new("audio_share_err", json!({"code":code, "message":super::audio_share::error_message(&code)})));
                    }
                }
            }
            "chat_msg" => {
                if let Some(sender) = registered_peer_id.as_deref() {
                    let result = runtime.chat(app.as_ref(), sender, env.payload["text"].as_str().unwrap_or("")).await;
                    let _ = out_tx.send(SignalEnvelope::new("chat_result", json!({
                        "request_id": env.id, "error": result.err()
                    })));
                }
            }
            "member_report" => {
                if let (Some(sender), Some(app)) = (registered_peer_id.as_deref(), app.as_ref()) {
                    super::report::receive(&runtime, app, sender, &env.payload, runtime.report_secret.as_ref()).await;
                }
            }
            "profile_update" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let nickname = env
                    .payload
                    .get("nickname")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                runtime.update_peer_nickname(auth_peer_id, nickname).await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "voice_state" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let is_mic_muted = env
                    .payload
                    .get("is_mic_muted")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let is_deafened = env
                    .payload
                    .get("is_deafened")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                runtime
                    .update_peer_voice_state(auth_peer_id, is_mic_muted, is_deafened)
                    .await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "mesh_health" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let unreachable: Vec<String> = env
                    .payload
                    .get("unreachable_peer_ids")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                runtime.set_mesh_report(auth_peer_id, unreachable).await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "ping" => {
                let ts = env.payload.get("ts").cloned().unwrap_or(json!(0));
                let _ = out_tx.send(SignalEnvelope::new("pong", json!({ "ts": ts })));
            }
            "pong" => {
                if let (Some(sender), Some(id)) = (registered_peer_id.as_deref(), env.payload["activated_handover_id"].as_str()) {
                    runtime.finish_handover(sender, id, app.as_ref()).await;
                    continue;
                }
                if let Some(ts) = env.payload.get("ts").and_then(|v| v.as_u64()) {
                    let now = Utc::now().timestamp_millis() as u64;
                    let rtt = now.saturating_sub(ts);
                    runtime.state.write().await.last_rtt_ms = Some(rtt);
                    if let Some(ref app_handle) = app {
                        let snap = runtime.snapshot().await;
                        emit_state(app_handle, &snap);
                    }
                }
            }
            other => {
                log_host(
                    app.as_ref(),
                    "debug",
                    "wss-server",
                    format!("忽略未处理消息类型: {}", other),
                );
            }
        }
    }

    write_task.abort();

    if let Some(peer_id) = registered_peer_id {
        if runtime.remove_peer(&peer_id).await {
            log_host(
                app.as_ref(),
                "info",
                "wss-server",
                format!("对端 {} 已断开连接", peer_id),
            );
            runtime.broadcast_room_state_opt(app.as_ref()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_test_host() -> Arc<HostRuntime> {
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(HostRuntime {
            channel_name: None,
            storage: Arc::new(JsonFileStorage::new(Path::new(".")).unwrap()),
            device_fp: "00".repeat(32),
            report_secret: None,
            activated: watch::channel(true).0,
            channel_id: "ch_0123456789abcdef".to_string(),
            host_instance_id: "inst-test".to_string(),
            local_peer_id: "host-0001".to_string(),
            mode: ChannelMode::Ephemeral,
            invite_code: "lv2:test".to_string(),
            fingerprint: "a".repeat(64),
            listen_addr: "127.0.0.1:40000".to_string(),
            allowed_subnet: None,
            auth: Arc::new(RoomAuthenticator::passwordless()),
            rate_limiter: Arc::new(IpRateLimiter::new()),
            state: RwLock::new(HostState {
                audio_share: Default::default(),
                show_member_count: true,
                avatars: Default::default(),
                host_chat_window: Default::default(),
                friend_requests: Default::default(),
                pending_handover: None,
                transferring: false,
                max_members: 10,
                local_profile: ("房主-0001".to_string(), false, false),
                mesh_reports: HashMap::new(),
                generation: 1,
                peers: HashMap::new(),
                last_rtt_ms: None,
            }),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        })
    }

    #[tokio::test]
    async fn host_enforces_10_member_limit_and_deterministic_sorting() {
        let host = make_test_host();
        for i in (1..=9).rev() {
            let (tx, _rx) = mpsc::unbounded_channel();
            let res = host
                .try_register_peer(
                    format!("peer-{:02}", i),
                    None,
                    format!("玩家{}", i),
                    vec!["voice_mesh_v1".to_string()],
                    tx,
                    Arc::new(StdMutex::new(Instant::now())),
                    None,
                )
                .await;
            assert!(res.is_ok(), "peer {} should succeed", i);
        }

        let (tx10, _rx10) = mpsc::unbounded_channel();
        let rejected = host
            .try_register_peer(
                "peer-10".to_string(),
                None,
                "玩家10".to_string(),
                vec!["voice_mesh_v1".to_string()],
                tx10,
                Arc::new(StdMutex::new(Instant::now())),
                None,
            )
            .await;
        assert!(rejected.is_err());
        assert!(rejected.unwrap_err().contains("10/10"));

        let snap = host.snapshot().await;
        assert_eq!(snap.peers.len(), 10);
        assert_eq!(snap.peers[0].peer_id, "host-0001");
        for i in 1..=9 {
            assert_eq!(snap.peers[i].peer_id, format!("peer-{:02}", i));
        }
    }

    #[tokio::test]
    async fn host_set_max_members_rejects_below_online_count() {
        let host = make_test_host();
        for i in 1..=3 {
            let (tx, _rx) = mpsc::unbounded_channel();
            host.try_register_peer(
                format!("peer-{:02}", i),
                None,
                "".to_string(),
                vec!["voice_mesh_v1".to_string()],
                tx,
                Arc::new(StdMutex::new(Instant::now())),
                None,
            )
            .await
            .unwrap();
        }
        let err = host.set_max_members(3).await.expect_err("must reject below 4");
        assert!(err.contains("4"));

        let ok = host.set_max_members(4).await.expect("4 should succeed");
        assert_eq!(ok, 4);
    }

    #[tokio::test]
    async fn concurrent_register_and_set_max_members_preserve_limit_invariant() {
        let host = make_test_host();
        host.set_max_members(4).await.unwrap();

        let mut handles = Vec::new();
        for i in 0..8 {
            let h = host.clone();
            handles.push(tokio::spawn(async move {
                let (tx, _rx) = mpsc::unbounded_channel();
                h.try_register_peer(
                    format!("peer-{:02}", i),
                    None,
                    format!("P{}", i),
                    vec!["voice_mesh_v1".to_string()],
                    tx,
                    Arc::new(StdMutex::new(Instant::now())),
                    None,
                )
                .await
            }));
        }

        let mut ok_count = 0;
        for handle in handles {
            if handle.await.unwrap().is_ok() {
                ok_count += 1;
            }
        }
        // max_members = 4 (1 host + 3 remote peers)
        assert_eq!(ok_count, 3);
        let snap = host.snapshot().await;
        assert_eq!(snap.peers.len(), 4);
    }

    #[tokio::test]
    async fn host_overrides_spoofed_from_on_rtc_signal() {
        let host = make_test_host();
        let (tx_a, _rx_a) = mpsc::unbounded_channel();
        let (tx_b, mut rx_b) = mpsc::unbounded_channel();

        host.try_register_peer(
            "peer-a".to_string(),
            None,
            "Alice".to_string(),
            vec!["voice_mesh_v1".to_string()],
            tx_a,
            Arc::new(StdMutex::new(Instant::now())),
            None,
        )
        .await
        .unwrap();
        host.try_register_peer(
            "peer-b".to_string(),
            None,
            "Bob".to_string(),
            vec!["voice_mesh_v1".to_string()],
            tx_b,
            Arc::new(StdMutex::new(Instant::now())),
            None,
        )
        .await
        .unwrap();

        let spoofed_env = SignalEnvelope::new(
            "rtc_signal",
            json!({
                "kind": "offer",
                "from": "host-0001",
                "to": "peer-b",
                "generation": 3,
                "data": { "sdp": "fake" }
            }),
        );
        host.route_rtc_signal::<tauri::Wry>("peer-a", &spoofed_env, None)
            .await
            .unwrap();

        let delivered = rx_b.try_recv().expect("peer-b should receive signal");
        assert_eq!(delivered.payload["from"], "peer-a");
        assert_eq!(delivered.payload["to"], "peer-b");
    }

    async fn make_protected_test_host(password: Option<&str>) -> Arc<HostRuntime> {
        let (shutdown_tx, _) = watch::channel(false);
        let auth = Arc::new(
            RoomAuthenticator::new(password.map(|s| s.to_string()))
                .await
                .unwrap(),
        );
        Arc::new(HostRuntime {
            channel_name: None,
            storage: Arc::new(JsonFileStorage::new(Path::new(".")).unwrap()),
            device_fp: "00".repeat(32),
            report_secret: None,
            activated: watch::channel(true).0,
            channel_id: "ch_0123456789abcdef".to_string(),
            host_instance_id: "inst-test".to_string(),
            local_peer_id: "host-0001".to_string(),
            mode: ChannelMode::Ephemeral,
            invite_code: "lv2:test".to_string(),
            fingerprint: "a".repeat(64),
            listen_addr: "127.0.0.1:40000".to_string(),
            allowed_subnet: None,
            auth,
            rate_limiter: Arc::new(IpRateLimiter::new()),
            state: RwLock::new(HostState {
                audio_share: Default::default(),
                show_member_count: true,
                avatars: Default::default(),
                host_chat_window: Default::default(),
                friend_requests: Default::default(),
                pending_handover: None,
                transferring: false,
                max_members: 10,
                local_profile: ("房主-0001".to_string(), false, false),
                mesh_reports: HashMap::new(),
                generation: 1,
                peers: HashMap::new(),
                last_rtt_ms: None,
            }),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        })
    }

    #[tokio::test]
    async fn wrong_password_returns_auth_err_and_never_sends_room_state() {
        let host = make_protected_test_host(Some("Correct#123")).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            let (tcp, peer_addr) = listener.accept().await.unwrap();
            let rx = h.shutdown_tx.subscribe();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
            .await
            .unwrap();
        let (mut sink, mut src) = ws.split();

        let env = SignalEnvelope::new(
            "auth_hello",
            json!({
                "capabilities": CAPABILITIES,
                "role": "peer",
                "nickname": "Eve",
                "channel_id": "ch_0123456789abcdef",
                "password": "WrongPassword",
            }),
        );
        sink.send(Message::Text(serde_json::to_string(&env).unwrap().into()))
            .await
            .unwrap();

        let mut saw_invalid_password = false;
        let mut saw_room_state = false;
        while let Some(Ok(msg)) = src.next().await {
            match msg {
                Message::Text(txt) => {
                    let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
                    if resp.msg_type == "auth_err"
                        && resp.payload["code"] == "invalid_password"
                    {
                        saw_invalid_password = true;
                    }
                    if resp.msg_type == "room_state" {
                        saw_room_state = true;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        assert!(saw_invalid_password);
        assert!(!saw_room_state);
        assert_eq!(host.snapshot().await.peers.len(), 1);
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn unauthenticated_ping_and_pong_are_rejected_without_updating_rtt() {
        let host = make_protected_test_host(None).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            let (tcp, peer_addr) = listener.accept().await.unwrap();
            let rx = h.shutdown_tx.subscribe();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
            .await
            .unwrap();
        let (mut sink, mut src) = ws.split();

        let spoof_pong = SignalEnvelope::new("pong", json!({ "ts": 1000u64 }));
        sink.send(Message::Text(serde_json::to_string(&spoof_pong).unwrap().into()))
            .await
            .unwrap();

        let mut saw_auth_required = false;
        while let Some(Ok(msg)) = src.next().await {
            if let Message::Text(txt) = msg {
                let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
                if resp.msg_type == "auth_err" && resp.payload["code"] == "auth_required" {
                    saw_auth_required = true;
                }
            }
        }
        assert!(saw_auth_required);
        assert_eq!(host.snapshot().await.last_rtt_ms, None);
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn unauthenticated_connection_times_out_with_auth_timeout() {
        let host = make_protected_test_host(None).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            let (tcp, peer_addr) = listener.accept().await.unwrap();
            let rx = h.shutdown_tx.subscribe();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, Duration::from_millis(150)).await;
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
            .await
            .unwrap();
        let (_sink, mut src) = ws.split();

        let mut saw_timeout = false;
        while let Some(Ok(msg)) = src.next().await {
            if let Message::Text(txt) = msg {
                let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
                if resp.msg_type == "auth_err" && resp.payload["code"] == "auth_timeout" {
                    saw_timeout = true;
                }
            }
        }
        assert!(saw_timeout);
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_ws_message_over_128kib_is_rejected() {
        let host = make_protected_test_host(None).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            let (tcp, peer_addr) = listener.accept().await.unwrap();
            let rx = h.shutdown_tx.subscribe();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
            .await
            .unwrap();
        let (mut sink, mut src) = ws.split();

        let big_payload = "x".repeat(140 * 1024);
        let _ = sink.send(Message::Text(big_payload.into())).await;

        // Server must close/reject the oversized frame
        let next = tokio::time::timeout(Duration::from_secs(2), src.next())
            .await
            .expect("server should close promptly");
        assert!(matches!(next, None | Some(Ok(Message::Close(_))) | Some(Err(_))));
        assert_eq!(host.snapshot().await.peers.len(), 1);
        server_task.await.unwrap();
    }

    async fn make_subnet_test_host(allowed_subnet: Option<(Ipv4Addr, u8)>) -> Arc<HostRuntime> {
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(HostRuntime {
            channel_name: None,
            storage: Arc::new(JsonFileStorage::new(Path::new(".")).unwrap()),
            device_fp: "00".repeat(32),
            report_secret: None,
            activated: watch::channel(true).0,
            channel_id: "ch_0123456789abcdef".to_string(),
            host_instance_id: "inst-test".to_string(),
            local_peer_id: "host-0001".to_string(),
            mode: ChannelMode::Ephemeral,
            invite_code: "lv2:test".to_string(),
            fingerprint: "a".repeat(64),
            listen_addr: "26.10.0.1:40000".to_string(),
            allowed_subnet,
            auth: Arc::new(RoomAuthenticator::passwordless()),
            rate_limiter: Arc::new(IpRateLimiter::new()),
            state: RwLock::new(HostState {
                audio_share: Default::default(),
                show_member_count: true,
                avatars: Default::default(),
                host_chat_window: Default::default(),
                friend_requests: Default::default(),
                pending_handover: None,
                transferring: false,
                max_members: 10,
                local_profile: ("房主-0001".to_string(), false, false),
                mesh_reports: HashMap::new(),
                generation: 1,
                peers: HashMap::new(),
                last_rtt_ms: None,
            }),
            shutdown_tx,
            tasks: Mutex::new(Vec::new()),
        })
    }

    #[tokio::test]
    async fn strict_subnet_rejects_foreign_ip_and_allows_same_subnet_and_loopback() {
        let host = make_subnet_test_host(Some((Ipv4Addr::new(26, 10, 0, 1), 8))).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            // 1. Foreign IP 192.168.1.99 -> must be rejected with subnet_denied
            let (tcp1, _) = listener.accept().await.unwrap();
            let rx1 = h.shutdown_tx.subscribe();
            let foreign_addr: SocketAddr = "192.168.1.99:50001".parse().unwrap();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp1, foreign_addr, h.clone(), None, rx1, AUTH_TIMEOUT).await;

            // 2. Same /8 IP 26.55.1.2 -> allowed
            let (tcp2, _) = listener.accept().await.unwrap();
            let rx2 = h.shutdown_tx.subscribe();
            let same_addr: SocketAddr = "26.55.1.2:50002".parse().unwrap();
            tokio::spawn(handle_host_ws_stream::<_, tauri::Wry>(
                None,
                tcp2,
                same_addr,
                h.clone(),
                None,
                rx2,
                AUTH_TIMEOUT,
            ));

            // 3. Loopback 127.0.0.1 -> allowed
            let (tcp3, _) = listener.accept().await.unwrap();
            let rx3 = h.shutdown_tx.subscribe();
            let loopback_addr: SocketAddr = "127.0.0.1:50003".parse().unwrap();
            tokio::spawn(handle_host_ws_stream::<_, tauri::Wry>(
                None,
                tcp3,
                loopback_addr,
                h,
                None,
                rx3,
                AUTH_TIMEOUT,
            ));
        });

        // Client 1: foreign IP
        let tcp1 = TcpStream::connect(addr).await.unwrap();
        let (ws1, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp1)
            .await
            .unwrap();
        let (mut sink1, mut src1) = ws1.split();
        let hello = SignalEnvelope::new(
            "auth_hello",
            json!({
                "capabilities": CAPABILITIES,
                "role": "peer",
                "nickname": "Foreign",
                "channel_id": "ch_0123456789abcdef",
            }),
        );
        sink1
            .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
            .await
            .unwrap();

        let mut saw_subnet_denied = false;
        let mut saw_room_state = false;
        while let Some(Ok(msg)) = src1.next().await {
            if let Message::Text(txt) = msg {
                let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
                if resp.msg_type == "auth_err" && resp.payload["code"] == "subnet_denied" {
                    saw_subnet_denied = true;
                }
                if resp.msg_type == "room_state" {
                    saw_room_state = true;
                }
            }
        }
        assert!(saw_subnet_denied);
        assert!(!saw_room_state);

        // Client 2: same /8 IP
        let tcp2 = TcpStream::connect(addr).await.unwrap();
        let (ws2, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp2)
            .await
            .unwrap();
        let (mut sink2, mut src2) = ws2.split();
        let ok2 = super::super::client::perform_client_handshake(
            &mut sink2,
            &mut src2,
            "ch_0123456789abcdef",
            "RadminPeer",
            None,
        )
        .await;
        assert!(ok2.is_ok());

        // Client 3: loopback IP
        let tcp3 = TcpStream::connect(addr).await.unwrap();
        let (ws3, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp3)
            .await
            .unwrap();
        let (mut sink3, mut src3) = ws3.split();
        let ok3 = super::super::client::perform_client_handshake(
            &mut sink3,
            &mut src3,
            "ch_0123456789abcdef",
            "LoopbackPeer",
            None,
        )
        .await;
        assert!(ok3.is_ok());

        let _ = host.shutdown_tx.send(true);
        server_task.await.unwrap();
    }

    #[tokio::test]
    async fn disabled_strict_subnet_allows_foreign_ip() {
        let host = make_subnet_test_host(None).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h = host.clone();
        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let rx = h.shutdown_tx.subscribe();
            let foreign_addr: SocketAddr = "192.168.1.99:50004".parse().unwrap();
            handle_host_ws_stream::<_, tauri::Wry>(None, tcp, foreign_addr, h, None, rx, AUTH_TIMEOUT).await;
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
            .await
            .unwrap();
        let (mut sink, mut src) = ws.split();
        let ok = super::super::client::perform_client_handshake(
            &mut sink,
            &mut src,
            "ch_0123456789abcdef",
            "ForeignAllowed",
            None,
        )
        .await;
        assert!(ok.is_ok());

        let _ = host.shutdown_tx.send(true);
        server_task.await.unwrap();
    }
}
