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
    pub tx: PeerOutbox,
    pub last_seen: Arc<StdMutex<Instant>>,
    pub abort_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct HostState {
    pub files: super::chat_files::HostAttachmentCache,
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
mod handshake;
mod outbox;
pub use outbox::PeerOutbox;
mod lifecycle;
mod session;
mod snapshot;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod subnet_tests;

pub use lifecycle::start_host_runtime;
pub(crate) use lifecycle::prepare_host_runtime;
pub(crate) use session::handle_host_ws_stream;
use handshake::handle_host_client;

impl HostState {
    fn remove_peer_locked(&mut self, pid: &str) -> Option<ConnectedPeer> {
        let removed = self.peers.remove(pid)?;
        self.files.forget(pid);
        self.prune_avatars();
        self.audio_share.forget(pid);
        self.friend_requests.forget(pid);
        self.mesh_reports.remove(pid);
        for others in self.mesh_reports.values_mut() {
            others.retain(|other| other != pid);
        }
        self.mesh_reports.retain(|_, others| !others.is_empty());
        self.generation += 1;
        Some(removed)
    }
}

#[derive(Debug)]
pub enum AdmissionError {
    RoomFull(usize, usize),
    Transferring,
}

impl AdmissionError {
    fn code(&self) -> &'static str {
        match self {
            Self::RoomFull(..) => "room_full",
            Self::Transferring => "server_busy",
        }
    }
}

impl std::fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RoomFull(count, limit) => write!(f, "房间人数已达上限 ({}/{})", count, limit),
            Self::Transferring => f.write_str("Host transfer in progress"),
        }
    }
}

impl HostRuntime {
    /// Atomically registers a new peer under the single `HostState` write lock.
    pub async fn try_register_peer(
        &self,
        peer_id: String,
        device_fp: Option<String>,
        nickname: String,
        capabilities: Vec<String>,
        tx: PeerOutbox,
        last_seen: Arc<StdMutex<Instant>>,
        abort_tx: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<u64, AdmissionError> {
        let mut st = self.state.write().await;
        if st.transferring || st.pending_handover.is_some() {
            return Err(AdmissionError::Transferring);
        }
        let current_total = st.peers.len() + 1;
        if !st.peers.contains_key(&peer_id) && current_total >= st.max_members {
            return Err(AdmissionError::RoomFull(current_total, st.max_members));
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
        self.state.write().await.remove_peer_locked(peer_id).is_some()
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
        st.files = Default::default();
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

fn log_host<R: tauri::Runtime>(app: Option<&AppHandle<R>>, level: &str, source: &str, message: impl Into<String>) {
    if let Some(app_handle) = app {
        emit_log(app_handle, level, source, message);
    }
}
