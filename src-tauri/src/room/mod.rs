pub mod audio_share;
pub mod auth;
pub mod avatar;
pub mod chat;
pub mod chat_files;
pub(crate) mod chat_transfer;
pub mod client;
pub mod host;
pub mod handover;
pub mod protocol;
mod report;
pub mod friends;
mod friend_signaling;

pub use protocol::*;

use client::PeerRuntime;
use host::HostRuntime;
use crate::security::CertMode;
use crate::storage::ChannelMode;
use serde_json::{json, Value};
use crate::storage::JsonFileStorage;
use std::sync::Arc;
use tauri::AppHandle;
use tokio::sync::{watch, Mutex};

#[derive(Clone)]
enum ActiveSession {
    Idle,
    Host(Arc<HostRuntime>),
    Peer(Arc<PeerRuntime>),
}

pub struct RoomManager {
    storage: Arc<JsonFileStorage>,
    session: Arc<Mutex<ActiveSession>>,
    transition_epoch: watch::Sender<u64>,
}

impl RoomManager {
    pub fn new(storage: Arc<JsonFileStorage>) -> Self {
        Self {
            storage,
            transition_epoch: watch::channel(0).0,
            session: Arc::new(Mutex::new(ActiveSession::Idle)),
        }
    }

    async fn active_session(&self) -> ActiveSession {
        let guard = self.session.lock().await;
        let session = guard.clone();
        drop(guard);
        session
    }

    pub async fn retry_signaling(&self) {
        if let ActiveSession::Peer(peer) = self.active_session().await {
            peer.trigger_reconnect();
        }
    }

    pub async fn stop_session<R: tauri::Runtime>(&self, app: &AppHandle<R>) -> Result<(), String> {
        self.begin_transition(app).await?;
        Ok(())
    }

    // Epoch changes and taking/installing the session share the same short critical section.
    fn advance_epoch(&self) -> watch::Receiver<u64> {
        self.transition_epoch.send_modify(|epoch| *epoch += 1);
        self.transition_epoch.subscribe()
    }

    pub(crate) async fn begin_transition<R: tauri::Runtime>(&self, app: &AppHandle<R>) -> Result<watch::Receiver<u64>, String> {
        let (epoch, previous) = {
            let mut session = self.session.lock().await;
            (self.advance_epoch(), std::mem::replace(&mut *session, ActiveSession::Idle))
        };
        match previous {
            ActiveSession::Idle => {}
            ActiveSession::Host(host) => {
                host.shutdown().await;
                emit_log(app, "info", "room", "已停止房主 WSS 服务");
            }
            ActiveSession::Peer(peer) => {
                peer.shutdown().await;
                emit_log(app, "info", "room", "已断开与房主的 WSS 连接");
            }
        }
        let _session = self.session.lock().await;
        if epoch.has_changed().unwrap_or(true) { return Err("Room changed".into()); }
        emit_network_status(app, true, "idle", "");
        emit_state(
            app,
            &RoomStateSnapshot {
                audio_share: Default::default(),
                active: false,
                channel_name: None,
                channel_avatar_hash: None,
                show_member_count: true,
                signaling_reconnecting: false,
                role: "idle".to_string(),
                channel_id: String::new(),
                host_instance_id: String::new(),
                local_peer_id: String::new(),
                mode: ChannelMode::Ephemeral,
                generation: 0,
                max_members: 10,
                password_protected: false,
                invite_code: None,
                fingerprint: None,
                listen_addr: None,
                peers: Vec::new(),
                mesh_warnings: Vec::new(),
                last_rtt_ms: None,
            },
        );
        Ok(epoch)
    }

    pub async fn start_host<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        bind_ip: String,
        port: u16,
        cert_mode: CertMode,
        channel_mode: ChannelMode,
        max_members: usize,
        nickname: String,
        password: Option<String>,
        strict_subnet_only: bool,
        channel_id: Option<String>,
        channel_name: Option<String>,
        show_member_count: Option<bool>,
    ) -> Result<RoomStateSnapshot, String> {
        let epoch = self.begin_transition(&app).await?;
        self.start_host_at(epoch, app, bind_ip, port, cert_mode, channel_mode, max_members,
            nickname, password, strict_subnet_only, channel_id, channel_name, show_member_count).await
    }

    pub(crate) async fn start_host_at<R: tauri::Runtime>(
        &self,
        mut epoch: watch::Receiver<u64>,
        app: AppHandle<R>,
        bind_ip: String,
        port: u16,
        cert_mode: CertMode,
        channel_mode: ChannelMode,
        max_members: usize,
        nickname: String,
        password: Option<String>,
        strict_subnet_only: bool,
        channel_id: Option<String>,
        channel_name: Option<String>,
        show_member_count: Option<bool>,
    ) -> Result<RoomStateSnapshot, String> {
        let prepare = host::prepare_host_runtime(
            app.clone(),
            self.storage.clone(),
            bind_ip,
            port,
            cert_mode,
            channel_mode,
            max_members,
            nickname,
            password,
            strict_subnet_only,
            host::HostChannel { id: channel_id, name: channel_name, promoting: false, audio_share: Default::default(), show_member_count },
        );
        let (runtime, snap) = tokio::select! {
            biased;
            _ = epoch.changed() => return Err("Room changed".into()),
            result = prepare => result?,
        };
        let mut session = self.session.lock().await;
        if epoch.has_changed().unwrap_or(true) {
            drop(session);
            runtime.shutdown().await;
            return Err("Room changed".into());
        }
        *session = ActiveSession::Host(runtime.clone());
        emit_state(&app, &snap);
        runtime.activated.send_replace(true);
        Ok(snap)
    }

    pub async fn join_room<R: tauri::Runtime>(
        &self,
        app: AppHandle<R>,
        invite_code: String,
        nickname: String,
        password: Option<String>,
    ) -> Result<RoomStateSnapshot, String> {
        let epoch = self.begin_transition(&app).await?;
        self.join_room_at(epoch, app, invite_code, nickname, password).await
    }

    pub(crate) async fn join_room_at<R: tauri::Runtime>(
        &self,
        mut epoch: watch::Receiver<u64>,
        app: AppHandle<R>,
        invite_code: String,
        nickname: String,
        password: Option<String>,
    ) -> Result<RoomStateSnapshot, String> {
        let prepare = client::prepare_peer(app.clone(), Some(self.storage.clone()), invite_code, nickname, password);
        let (runtime, snap, activate) = tokio::select! {
            biased;
            _ = epoch.changed() => return Err("Room changed".into()),
            result = prepare => result?,
        };
        let mut session = self.session.lock().await;
        if epoch.has_changed().unwrap_or(true) {
            drop(session);
            runtime.shutdown().await;
            return Err("Room changed".into());
        }
        *session = ActiveSession::Peer(runtime);
        emit_state(&app, &snap);
        activate.send_replace(true);
        Ok(snap)
    }

    pub async fn set_show_member_count<R: tauri::Runtime>(&self, app: &AppHandle<R>, show: bool) -> Result<(), String> {
        let ActiveSession::Host(host) = self.active_session().await else { return Err("Host required".into()) };
        host.state.write().await.show_member_count = show;
        host.broadcast_room_state(app).await;
        Ok(())
    }

    pub async fn set_max_members(
        &self,
        app: &AppHandle,
        max_members: usize,
    ) -> Result<RoomStateSnapshot, String> {
        match self.active_session().await {
            ActiveSession::Host(host) => {
                host.set_max_members(max_members).await?;
                host.broadcast_room_state(app).await;
                Ok(host.snapshot().await)
            }
            ActiveSession::Peer(_) => Err("仅房主可修改房间人数上限".to_string()),
            ActiveSession::Idle => Err("当前未启动房间".to_string()),
        }
    }

    pub async fn update_nickname(&self, app: &AppHandle, nickname: String) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Idle => Ok(()),
            ActiveSession::Host(host) => {
                let pid = host.local_peer_id.clone();
                host.update_peer_nickname(&pid, &nickname).await;
                host.broadcast_room_state(app).await;
                Ok(())
            }
            ActiveSession::Peer(peer) => {
                let cleaned: String = nickname.trim().chars().take(24).collect();
                peer.send_envelope(SignalEnvelope::new(
                    "profile_update",
                    json!({ "nickname": cleaned }),
                ))
            }
        }
    }

    pub async fn update_voice_state(
        &self,
        app: &AppHandle,
        is_mic_muted: bool,
        is_deafened: bool,
    ) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Idle => Ok(()),
            ActiveSession::Host(host) => {
                let pid = host.local_peer_id.clone();
                host.update_peer_voice_state(&pid, is_mic_muted, is_deafened)
                    .await;
                host.broadcast_room_state(app).await;
                Ok(())
            }
            ActiveSession::Peer(peer) => peer.send_envelope(SignalEnvelope::new(
                "voice_state",
                json!({
                    "is_mic_muted": is_mic_muted,
                    "is_deafened": is_deafened,
                }),
            )),
        }
    }

    pub async fn send_chat_message(&self, app: &AppHandle, draft: chat::Draft) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Host(host) => host.chat(Some(app), &host.local_peer_id, draft, None).await,
            ActiveSession::Peer(peer) => peer.send_chat(draft).await,
            ActiveSession::Idle => Err("chat_unavailable".into()),
        }
    }

    pub async fn send_member_report(&self, note: String, metrics: MemberReportMetrics) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Peer(peer) => peer.send_report(note, metrics),
            ActiveSession::Idle => Err("Join a room before sending a report".into()),
            ActiveSession::Host(_) => Err("Only a room member can report to the host".into()),
        }
    }

    pub async fn report_mesh_health(
        &self,
        app: &AppHandle,
        unreachable_peer_ids: Vec<String>,
    ) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Idle => Ok(()),
            ActiveSession::Host(host) => {
                let pid = host.local_peer_id.clone();
                host.set_mesh_report(&pid, unreachable_peer_ids).await;
                host.broadcast_room_state(app).await;
                Ok(())
            }
            ActiveSession::Peer(peer) => peer.send_envelope(SignalEnvelope::new(
                "mesh_health",
                json!({ "unreachable_peer_ids": unreachable_peer_ids }),
            )),
        }
    }

    pub async fn send_rtc_signal(
        &self,
        kind: String,
        to: String,
        generation: u64,
        data: Value,
    ) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Idle => Err("当前未加入或启动任何房间".to_string()),
            ActiveSession::Host(host) => host.send_rtc_to_peer(kind, to, generation, data).await,
            ActiveSession::Peer(peer) => peer.send_envelope(SignalEnvelope::new(
                "rtc_signal",
                json!({
                    "kind": kind,
                    "from": peer.local_peer_id(),
                    "to": to,
                    "generation": generation,
                    "data": data,
                }),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stop_cancels_pending_handshakes_and_leaves_no_session() {
        use crate::network::{encode_invite, InvitePayload};
        use tokio::io::AsyncReadExt;
        use tokio::time::{timeout, Duration};
        let app = tauri::test::mock_app();
        let manager = Arc::new(RoomManager::new(test_store(app.handle())));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let code = encode_invite(&InvitePayload { v: 2, mode: ChannelMode::Ephemeral,
            host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port(),
            channel_id: "ch_0123456789abcdef".into(), fp: "ab".repeat(32) }).unwrap();
        let join = || {
            let (manager, handle, code) = (manager.clone(), app.handle().clone(), code.clone());
            tokio::spawn(async move { manager.join_room(handle, code, "test".into(), None).await })
        };
        let first = join();
        let (mut socket_a, _) = timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
        let second = join();
        let (mut socket_b, _) = timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
        timeout(Duration::from_secs(2), async {
            manager.stop_session(app.handle()).await.unwrap();
            for task in [first, second] {
                assert_eq!(task.await.unwrap().unwrap_err(), "Room changed");
            }
            for socket in [&mut socket_a, &mut socket_b] {
                let mut hello = Vec::new();
                socket.read_to_end(&mut hello).await.unwrap();
            }
        }).await.expect("stop must not wait for the TLS handshake timeout");
        assert!(matches!(manager.active_session().await, ActiveSession::Idle));
    }

    #[test]
    fn signal_envelope_matches_v1_schema() {
        let env = SignalEnvelope::new(
            "hello",
            json!({
                "capabilities": CAPABILITIES,
                "channel_id": "ch-1",
                "host_instance_id": "host-1"
            }),
        );
        let value = serde_json::to_value(&env).expect("serialize");
        assert_eq!(value["v"], 1);
        assert_eq!(value["type"], "hello");
        assert!(value["id"].as_str().is_some());
        assert_eq!(value["payload"]["capabilities"][0], "voice_mesh_v1");
        assert_eq!(value["payload"]["channel_id"], "ch-1");
        assert_eq!(value["payload"]["host_instance_id"], "host-1");
    }
}

#[cfg(test)]
fn test_store(app: &AppHandle<tauri::test::MockRuntime>) -> Arc<JsonFileStorage> {
    use tauri::Manager;
    struct Directory(std::path::PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    let path = std::env::temp_dir().join(format!("rinco-room-test-{}", uuid::Uuid::new_v4()));
    let store = Arc::new(JsonFileStorage::new(&path).unwrap());
    app.manage(Directory(path));
    store
}
