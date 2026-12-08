use crate::storage::ChannelMode;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

fn default_true() -> bool { true }

pub const PROTOCOL_VERSION: u8 = 1;
pub const CAPABILITIES: [&str; 7] = ["voice_mesh_v1", "host_handover_v1", "friends_v1", "room_chat_v1", "avatars_v1", "audio_share_v1", "room_chat_files_v1"];
pub const MAX_ROOM_MEMBERS: usize = 10;

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
pub const ADAPTER_CHECK_INTERVAL: Duration = Duration::from_secs(3);
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_WS_MESSAGE_BYTES: usize = 128 * 1024;

pub fn ws_config() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
    tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_WS_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_WS_MESSAGE_BYTES))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignalEnvelope {
    pub v: u8,
    pub id: String,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub payload: Value,
}

impl SignalEnvelope {
    pub fn new(msg_type: &str, payload: Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            id: Uuid::new_v4().to_string(),
            msg_type: msg_type.to_string(),
            payload,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerSummary {
    #[serde(default)]
    pub avatar_hash: Option<String>,
    #[serde(default)]
    pub device_fp: Option<String>,
    pub peer_id: String,
    pub role: String,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub is_mic_muted: bool,
    #[serde(default)]
    pub is_deafened: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MeshIsolationWarning {
    pub peer_a_id: String,
    pub peer_a_name: String,
    pub peer_b_id: String,
    pub peer_b_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomStateSnapshot {
    #[serde(default)]
    pub audio_share: super::audio_share::AudioShareState,
    #[serde(default)]
    pub channel_name: Option<String>,
    #[serde(default)]
    pub channel_avatar_hash: Option<String>,
    #[serde(default = "default_true")]
    pub show_member_count: bool,
    pub active: bool,
    #[serde(default)]
    pub signaling_reconnecting: bool,
    pub role: String,
    pub channel_id: String,
    pub host_instance_id: String,
    pub local_peer_id: String,
    pub mode: ChannelMode,
    pub generation: u64,
    pub max_members: usize,
    #[serde(default)]
    pub password_protected: bool,
    pub invite_code: Option<String>,
    pub fingerprint: Option<String>,
    pub listen_addr: Option<String>,
    pub peers: Vec<PeerSummary>,
    #[serde(default)]
    pub mesh_warnings: Vec<MeshIsolationWarning>,
    pub last_rtt_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomSignalEvent {
    pub kind: String,
    pub from: String,
    pub to: String,
    pub generation: u64,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEvent {
    pub ts: String,
    pub level: String,
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkStatusEvent {
    pub ok: bool,
    pub kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkAlertEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_instance_id: Option<String>,
    pub kind: String,
    pub message: String,
}

pub fn sanitize_nickname(raw: &str, fallback_prefix: &str, peer_id: &str) -> String {
    let cleaned: String = raw.trim().chars().take(24).collect();
    if !cleaned.is_empty() {
        return cleaned;
    }
    let suffix = if peer_id.len() >= 4 {
        &peer_id[peer_id.len() - 4..]
    } else {
        peer_id
    };
    format!("{}-{}", fallback_prefix, suffix)
}

pub fn emit_log<R: tauri::Runtime>(app: &AppHandle<R>, level: &str, source: &str, message: impl Into<String>) {
    let evt = LogEvent {
        ts: Utc::now().format("%H:%M:%S%.3f").to_string(),
        level: level.to_string(),
        source: source.to_string(),
        message: message.into(),
    };
    let _ = app.emit("room://log", evt);
}

pub fn emit_state<R: tauri::Runtime>(app: &AppHandle<R>, snapshot: &RoomStateSnapshot) {
    let _ = app.emit("room://state", snapshot.clone());
}

pub fn emit_rtc_signal<R: tauri::Runtime>(app: &AppHandle<R>, signal: RoomSignalEvent) {
    let _ = app.emit("room://rtc-signal", signal);
}

pub fn emit_network_status<R: tauri::Runtime>(app: &AppHandle<R>, ok: bool, kind: &str, reason: impl Into<String>) {
    let _ = app.emit(
        "network://status",
        NetworkStatusEvent {
            ok,
            kind: kind.to_string(),
            reason: reason.into(),
        },
    );
}

pub fn emit_network_alert<R: tauri::Runtime>(app: &AppHandle<R>, kind: &str, message: impl Into<String>, host_instance_id: Option<String>) {
    let _ = app.emit(
        "room://network-alert",
        NetworkAlertEvent {
            host_instance_id,
            kind: kind.to_string(),
            message: message.into(),
        },
    );
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemberReportMetrics {
    pub rtt_ms: Option<u64>,
    pub packet_loss_pct: Option<f32>,
    pub jitter_ms: Option<f32>,
    pub ice_state: String,
    pub media_path_status: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MemberReportEvent {
    pub id: String,
    pub ts: String,
    pub from_peer_id: String,
    pub from_nickname: String,
    pub note: String,
    pub metrics: MemberReportMetrics,
    pub host_instance_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct FriendEvent {
    pub host_instance_id: String,
    pub request_id: String,
    pub from: String,
    pub from_nickname: String,
    pub from_device_fp: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted: Option<bool>,
}

pub fn emit_friend_event<R: tauri::Runtime>(app: &AppHandle<R>, event: &FriendEvent) -> Result<(), String> {
    let name = if event.accepted.is_some() { "room://friend-response" } else { "room://friend-request" };
    app.emit(name, event).map_err(|err| err.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatAttachmentMeta {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub mime: String,
    pub size: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessageEvent {
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub mention_all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<ChatAttachmentMeta>,
    pub id: String,
    pub ts: String,
    pub host_instance_id: String,
    pub from_peer_id: String,
    pub from_nickname: String,
    #[serde(default)]
    pub from_device_fp: Option<String>,
    pub text: String,
}

pub fn emit_chat_message<R: tauri::Runtime>(app: &AppHandle<R>, event: &ChatMessageEvent) {
    let _ = app.emit("room://chat", event);
}
