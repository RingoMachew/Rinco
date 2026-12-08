use crate::network::{decode_invite, InvitePayload};
use crate::room::{self, RoomStateSnapshot};
use crate::security::CertMode;
use crate::storage::{CertModeSetting, ChannelMode, RecentRoom, StorageBackend};
use crate::AppState;
use chrono::Utc;
use serde_json::Value;
use tauri::{AppHandle, State};

fn to_security_cert_mode(mode: CertModeSetting) -> CertMode {
    match mode {
        CertModeSetting::Ephemeral => CertMode::Ephemeral,
        CertModeSetting::PersistentDevice => CertMode::PersistentDevice,
    }
}

fn remember_room(state: &AppState, snap: &RoomStateSnapshot) {
    if let Some(code) = &snap.invite_code {
        if let Ok(invite) = decode_invite(code) {
            let _ = state.storage.record_recent_room(RecentRoom {
                invite_code: code.clone(), channel_id: invite.channel_id, host: invite.host,
                port: invite.port, mode: invite.mode, last_used_at: Utc::now().to_rfc3339(),
                trusted_fingerprints: Vec::new(),
            });
        }
    }
}

async fn room_settings(
    state: &AppState, epoch: &mut tokio::sync::watch::Receiver<u64>,
) -> Result<crate::storage::AppSettings, String> {
    let store = state.storage.clone();
    tokio::select! {
        biased;
        _ = epoch.changed() => Err("Room changed".into()),
        settings = tokio::task::spawn_blocking(move || store.load_settings()) =>
            settings.map_err(|e| e.to_string())?,
    }
}

#[tauri::command]
pub(crate) fn cmd_parse_invite(invite_code: String) -> Result<InvitePayload, String> {
    decode_invite(&invite_code)
}

#[tauri::command]
pub(crate) async fn cmd_start_host(
    app: AppHandle,
    state: State<'_, AppState>,
    bind_ip: String,
    port: Option<u16>,
    cert_mode: Option<CertModeSetting>,
    channel_mode: Option<ChannelMode>,
    max_members: Option<usize>,
    nickname: Option<String>,
    password: Option<String>,
    strict_subnet_only: Option<bool>,
    channel_id: Option<String>,
    channel_name: Option<String>,
    show_member_count: Option<bool>,
) -> Result<RoomStateSnapshot, String> {
    let mut epoch = state.room.begin_transition(&app).await?;
    let settings = room_settings(&state, &mut epoch).await?;
    let resolved_cert_mode = cert_mode.unwrap_or(settings.cert_mode);
    let resolved_channel_mode = channel_mode.unwrap_or(ChannelMode::Ephemeral);
    let resolved_max = max_members.unwrap_or(settings.max_room_members).clamp(2, 10);
    let resolved_nick = nickname.unwrap_or(settings.nickname);
    let resolved_strict_subnet = strict_subnet_only.unwrap_or(settings.strict_subnet_only);

    let snap = state
        .room
        .start_host_at(
            epoch,
            app,
            bind_ip,
            port.unwrap_or(0),
            to_security_cert_mode(resolved_cert_mode),
            resolved_channel_mode,
            resolved_max,
            resolved_nick,
            password,
            resolved_strict_subnet,
            channel_id,
            channel_name,
            show_member_count,
        )
        .await?;

    remember_room(&state, &snap);
    Ok(snap)
}

#[tauri::command]
pub(crate) async fn cmd_join_room(
    app: AppHandle,
    state: State<'_, AppState>,
    invite_code: String,
    nickname: Option<String>,
    password: Option<String>,
) -> Result<RoomStateSnapshot, String> {
    let mut epoch = state.room.begin_transition(&app).await?;
    let settings = room_settings(&state, &mut epoch).await?;
    let resolved_nick = nickname.unwrap_or(settings.nickname);
    let snap = state
        .room
        .join_room_at(epoch, app, invite_code, resolved_nick, password)
        .await?;

    remember_room(&state, &snap);
    Ok(snap)
}

#[tauri::command]
pub(crate) async fn cmd_request_handover(app: AppHandle, state: State<'_, AppState>, target_peer_id: String, stay_as_peer: bool) -> Result<String,String> {
    state.room.request_handover(app, target_peer_id, stay_as_peer).await
}

#[tauri::command]
pub(crate) async fn cmd_reject_handover(state: State<'_, AppState>, handover_id: String, reason: Option<String>) -> Result<(),String> {
    state.room.reject_handover(handover_id, reason).await
}

#[tauri::command]
pub(crate) async fn cmd_accept_handover(app: AppHandle, state: State<'_, AppState>, handover_id: String, bind_ip: String, port: u16,
    cert_mode: CertModeSetting, channel_mode: ChannelMode, channel_id: String, max_members: usize,
    nickname: String, password: Option<String>, strict_subnet_only: bool) -> Result<(),String> {
    let snap = state.room.accept_handover(app, handover_id, bind_ip, port, to_security_cert_mode(cert_mode), channel_mode,
        channel_id, max_members, nickname, password, strict_subnet_only).await?;
    remember_room(&state, &snap);
    Ok(())
}

#[tauri::command]
pub(crate) async fn cmd_retry_signaling(state: State<'_, AppState>) -> Result<(), String> {
    state.room.retry_signaling().await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn cmd_stop_room(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let (room, capture) = tokio::join!(state.room.stop_session(&app), state.capture.stop());
    room.and(capture)
}

#[tauri::command]
pub(crate) async fn cmd_start_audio_share(app: AppHandle, state: State<'_, AppState>, source: String, title: Option<String>) -> Result<(), String> {
    state.room.request_audio_share(&app, Some(serde_json::json!({"source":source,"title":title}))).await
}

#[tauri::command]
pub(crate) async fn cmd_stop_audio_share(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.room.request_audio_share(&app, None).await
}

#[tauri::command]
pub(crate) async fn cmd_set_audio_share_policy(app: AppHandle, state: State<'_, AppState>, allow_all: bool, max_concurrent: usize) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Policy(allow_all, max_concurrent)).await
}

#[tauri::command]
pub(crate) async fn cmd_set_peer_audio_share_blocked(app: AppHandle, state: State<'_, AppState>, peer_id: String, blocked: bool) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Block(peer_id, blocked)).await
}

#[tauri::command]
pub(crate) async fn cmd_stop_peer_audio_share(app: AppHandle, state: State<'_, AppState>, peer_id: String) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Stop(peer_id)).await
}

#[tauri::command]
pub(crate) async fn cmd_set_max_members(
    app: AppHandle,
    state: State<'_, AppState>,
    max_members: usize,
) -> Result<RoomStateSnapshot, String> {
    let snap = state.room.set_max_members(&app, max_members).await?;
    let mut settings = state.storage.load_settings()?;
    settings.max_room_members = snap.max_members;
    state.storage.save_settings(&settings)?;
    Ok(snap)
}

#[tauri::command]
pub(crate) async fn cmd_update_nickname(
    app: AppHandle,
    state: State<'_, AppState>,
    nickname: String,
) -> Result<(), String> {
    let mut settings = state.storage.load_settings()?;
    settings.nickname = nickname.trim().chars().take(24).collect();
    state.storage.save_settings(&settings)?;
    state.room.update_nickname(&app, settings.nickname).await
}

#[tauri::command]
pub(crate) async fn cmd_update_voice_state(
    app: AppHandle,
    state: State<'_, AppState>,
    is_mic_muted: bool,
    is_deafened: bool,
) -> Result<(), String> {
    state
        .room
        .update_voice_state(&app, is_mic_muted, is_deafened)
        .await
}

#[tauri::command]
pub(crate) async fn cmd_send_chat_message(app: AppHandle, state: State<'_, AppState>, text: String,
    mentions: Option<Vec<String>>, mention_all: Option<bool>) -> Result<(), String> {
    state.room.send_chat_message(&app, crate::room::chat::Draft {
        text, mentions: mentions.unwrap_or_default(), mention_all: mention_all.unwrap_or_default()
    }).await
}

#[tauri::command]
pub(crate) async fn cmd_send_member_report(state: State<'_, AppState>, note: String, metrics: room::MemberReportMetrics) -> Result<(), String> {
    state.room.send_member_report(note, metrics).await
}

#[tauri::command]
pub(crate) async fn cmd_report_mesh_health(
    app: AppHandle,
    state: State<'_, AppState>,
    unreachable_peer_ids: Vec<String>,
) -> Result<(), String> {
    state
        .room
        .report_mesh_health(&app, unreachable_peer_ids)
        .await
}

#[tauri::command]
pub(crate) async fn cmd_send_rtc_signal(
    state: State<'_, AppState>,
    kind: String,
    to: String,
    generation: u64,
    data: Value,
) -> Result<(), String> {
    state.room.send_rtc_signal(kind, to, generation, data).await
}

// Binary IPC: four little-endian header-length bytes, UTF-8 JSON metadata, then file bytes.
#[tauri::command]
pub(crate) async fn cmd_send_chat_attachment(app: AppHandle, state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else { return Err("attachment_invalid".into()); };
    let len = body.get(..4).and_then(|b| b.try_into().ok()).map(u32::from_le_bytes)
        .filter(|n| *n <= 8192).ok_or("attachment_invalid")? as usize;
    let header = body.get(4..4+len).ok_or("attachment_invalid")?;
    let draft: crate::room::chat_transfer::AttachmentDraft = serde_json::from_slice(header).map_err(|_| "attachment_invalid")?;
    let bytes = &body[4+len..];
    crate::room::chat_files::check_size(&draft.kind, bytes.len())?;
    state.room.send_file(&app, draft, bytes.to_vec()).await
}

#[tauri::command]
pub(crate) async fn cmd_fetch_chat_attachment(state: State<'_, AppState>, host_instance_id: String,
    attachment: crate::room::ChatAttachmentMeta) -> Result<tauri::ipc::Response, String> {
    state.room.fetch_file(host_instance_id, attachment).await.map(tauri::ipc::Response::new)
}
