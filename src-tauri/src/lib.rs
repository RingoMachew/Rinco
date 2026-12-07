pub mod desktop;
pub mod network;
pub mod room;
pub mod security;
pub mod storage;
mod stress;
use stress::StressRuntimeConfig;
use std::sync::Mutex;

use chrono::Utc;
use desktop::ShortcutManager;
use network::{decode_invite, list_ipv4_adapters, InvitePayload, NetworkAdapterInfo};
use room::{RoomManager, RoomStateSnapshot};
use security::CertMode;
use serde_json::Value;
use std::sync::Arc;
use storage::{
    AppSettings, CertModeSetting, ChannelMode, JsonFileStorage, RecentRoom, StorageBackend,
};
use tauri::{AppHandle, Manager, State};

pub struct AppState {
    capture: desktop::audio_capture::AppAudioCaptureManager,
    pub storage: Arc<JsonFileStorage>,
    pub room: Arc<RoomManager>,
    pub shortcuts: Arc<ShortcutManager>,
}

#[tauri::command]
async fn cmd_list_audio_capture_targets() -> Result<Vec<desktop::audio_capture::AudioCaptureTarget>, String> {
    tauri::async_runtime::spawn_blocking(desktop::audio_capture::list).await
        .map_err(|_| "app_audio_capture_failed")?.map_err(str::to_owned)
}

#[tauri::command]
async fn cmd_start_app_audio_capture(state: State<'_, AppState>, pid: u32,
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>) -> Result<(),String> {
    state.capture.start(pid, channel).await
}

#[tauri::command]
async fn cmd_stop_app_audio_capture(state: State<'_, AppState>) -> Result<(),String> {
    state.capture.stop().await
}

#[tauri::command]
fn cmd_get_my_friend_card(state: State<'_, AppState>) -> Result<Value, String> {
    let identity = state.storage.device_identity()?;
    let code = room::friends::encode_card(&identity, &state.storage.load_settings()?.nickname)?;
    Ok(serde_json::json!({ "device_fp": identity.fingerprint_sha256, "card": code }))
}
#[tauri::command]
fn cmd_load_friends(state: State<'_, AppState>) -> Result<Vec<storage::FriendRecord>, String> {
    state.storage.load_friends()
}
#[tauri::command]
fn cmd_add_friend_by_card(
    state: State<'_, AppState>,
    card: String,
) -> Result<storage::FriendRecord, String> {
    room::friends::add_card(&state.storage, &card)
}
#[tauri::command]
fn cmd_update_friend(
    state: State<'_, AppState>,
    device_fp: String,
    note: Option<String>,
    preferred_volume: Option<f32>,
) -> Result<storage::FriendRecord, String> {
    state
        .storage
        .update_friend(&device_fp, note, preferred_volume)
}
#[tauri::command]
fn cmd_remove_friend(state: State<'_, AppState>, device_fp: String) -> Result<(), String> {
    state.storage.remove_friend(&device_fp)
}
#[tauri::command]
async fn cmd_send_friend_request(
    app: AppHandle,
    state: State<'_, AppState>,
    to: String,
) -> Result<String, String> {
    let env = room::SignalEnvelope::new("friend_req", serde_json::json!({"to":to}));
    let id = env.id.clone();
    state.room.friend_message(&app, env).await?;
    Ok(id)
}
#[tauri::command]
async fn cmd_respond_friend_request(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    to: String,
    accepted: bool,
) -> Result<(), String> {
    state
        .room
        .friend_message(
            &app,
            room::SignalEnvelope::new(
                "friend_resp",
                serde_json::json!({"request_id":request_id, "to":to, "accepted":accepted}),
            ),
        )
        .await
}
#[tauri::command]
async fn cmd_set_friends_bypass(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.room.set_friends_bypass(enabled).await
}

#[tauri::command]
async fn cmd_load_channel_avatar(state: State<'_, AppState>, channel_id: String) -> Result<Option<storage::avatar::Avatar>, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.load_channel_avatar(&channel_id)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_save_channel_avatar(state: State<'_, AppState>, channel_id: String, image_base64: String) -> Result<storage::avatar::Avatar, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.save_channel_avatar(&channel_id, &image_base64)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_clear_channel_avatar(state: State<'_, AppState>, channel_id: String) -> Result<(), String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.clear_channel_avatar(&channel_id)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_set_show_member_count(app: AppHandle, state: State<'_, AppState>, show: bool) -> Result<(), String> {
    state.room.set_show_member_count(&app, show).await
}

#[tauri::command]
async fn cmd_save_avatar(state: State<'_, AppState>, image_base64: String) -> Result<storage::avatar::Avatar, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.save_avatar(&image_base64)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_load_avatar(state: State<'_, AppState>) -> Result<Option<storage::avatar::Avatar>, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.load_avatar()).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_clear_avatar(state: State<'_, AppState>) -> Result<(), String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.clear_avatar()).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
async fn cmd_request_avatar(app: AppHandle, state: State<'_, AppState>, hash: String) -> Result<(), String> {
    state.room.request_avatar(&app, hash).await
}

fn to_security_cert_mode(mode: CertModeSetting) -> CertMode {
    match mode {
        CertModeSetting::Ephemeral => CertMode::Ephemeral,
        CertModeSetting::PersistentDevice => CertMode::PersistentDevice,
    }
}

#[tauri::command]
async fn cmd_save_custom_sound(state: State<'_, AppState>, name: String, audio_base64: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    if audio_base64.len() > storage::MAX_SOUND_BYTES.div_ceil(3) * 4 {
        return Err("Choose a sound no larger than 2 MiB.".into());
    }
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || {
        let bytes = STANDARD.decode(audio_base64).map_err(|_| "Invalid audio encoding.")?;
        storage.save_custom_sound(&name, &bytes)
    }).await.map_err(|_| "Could not save the sound.")?
}

#[tauri::command]
async fn cmd_load_custom_sound(state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
    let storage = state.storage.clone();
    let bytes = tokio::task::spawn_blocking(move || storage.load_custom_sound())
        .await.map_err(|_| "Could not load the sound.")??;
    Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
}

#[tauri::command]
async fn cmd_clear_custom_sound(state: State<'_, AppState>) -> Result<(), String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || storage.clear_custom_sound())
        .await.map_err(|_| "Could not reset the sound.")?
}

#[tauri::command]
fn cmd_get_stress_config(config: State<'_, Mutex<StressRuntimeConfig>>) -> Result<StressRuntimeConfig, String> {
    Ok(config.lock().map_err(|_| "Runtime configuration unavailable")?.take_for_frontend())
}

#[tauri::command]
fn cmd_list_adapters() -> Result<Vec<NetworkAdapterInfo>, String> {
    list_ipv4_adapters()
}

#[tauri::command]
fn cmd_load_settings(app: AppHandle, state: State<'_, AppState>) -> Result<AppSettings, String> {
    let settings = state.storage.load_settings()?;
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() {
        tray.set_preferences(settings.minimize_to_tray_on_close, &settings.language).map_err(|e| e.to_string())?;
    }
    Ok(settings)
}

#[tauri::command]
fn cmd_save_settings(app: AppHandle, state: State<'_, AppState>, settings: AppSettings) -> Result<(), String> {
    let settings = settings.sanitized();
    state.storage.save_settings(&settings)?;
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() {
        tray.set_preferences(settings.minimize_to_tray_on_close, &settings.language).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn cmd_sync_tray_state(app: AppHandle, muted: bool, in_room: bool) -> Result<(), String> {
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() { tray.sync(muted, in_room).map_err(|err| err.to_string())?; }
    Ok(())
}

#[tauri::command]
fn cmd_load_recent_rooms(state: State<'_, AppState>) -> Result<Vec<RecentRoom>, String> {
    state.storage.load_recent_rooms()
}

#[tauri::command]
fn cmd_remove_recent_room(state: State<'_, AppState>, channel_id: String) -> Result<Vec<RecentRoom>, String> {
    if storage::avatar::valid_channel_id(&channel_id) { state.storage.clear_channel_avatar(&channel_id)?; }
    state.storage.remove_recent_room(&channel_id)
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

#[tauri::command]
fn cmd_parse_invite(invite_code: String) -> Result<InvitePayload, String> {
    decode_invite(&invite_code)
}

#[tauri::command]
async fn cmd_start_host(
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
    let settings = state.storage.load_settings()?;
    let resolved_cert_mode = cert_mode.unwrap_or(settings.cert_mode);
    let resolved_channel_mode = channel_mode.unwrap_or(ChannelMode::Ephemeral);
    let resolved_max = max_members.unwrap_or(settings.max_room_members).clamp(2, 10);
    let resolved_nick = nickname.unwrap_or(settings.nickname);
    let resolved_strict_subnet = strict_subnet_only.unwrap_or(settings.strict_subnet_only);

    let snap = state
        .room
        .start_host(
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
async fn cmd_join_room(
    app: AppHandle,
    state: State<'_, AppState>,
    invite_code: String,
    nickname: Option<String>,
    password: Option<String>,
) -> Result<RoomStateSnapshot, String> {
    let settings = state.storage.load_settings()?;
    let resolved_nick = nickname.unwrap_or(settings.nickname);
    let snap = state
        .room
        .join_room(app, invite_code, resolved_nick, password)
        .await?;

    remember_room(&state, &snap);
    Ok(snap)
}

#[tauri::command]
async fn cmd_request_handover(app: AppHandle, state: State<'_, AppState>, target_peer_id: String, stay_as_peer: bool) -> Result<String,String> {
    state.room.request_handover(app, target_peer_id, stay_as_peer).await
}

#[tauri::command]
async fn cmd_reject_handover(state: State<'_, AppState>, handover_id: String, reason: Option<String>) -> Result<(),String> {
    state.room.reject_handover(handover_id, reason).await
}

#[tauri::command]
async fn cmd_accept_handover(app: AppHandle, state: State<'_, AppState>, handover_id: String, bind_ip: String, port: u16,
    cert_mode: CertModeSetting, channel_mode: ChannelMode, channel_id: String, max_members: usize,
    nickname: String, password: Option<String>, strict_subnet_only: bool) -> Result<(),String> {
    let snap = state.room.accept_handover(app, handover_id, bind_ip, port, to_security_cert_mode(cert_mode), channel_mode,
        channel_id, max_members, nickname, password, strict_subnet_only).await?;
    remember_room(&state, &snap);
    Ok(())
}

#[tauri::command]
async fn cmd_retry_signaling(state: State<'_, AppState>) -> Result<(), String> {
    state.room.retry_signaling().await;
    Ok(())
}

#[tauri::command]
async fn cmd_stop_room(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.capture.stop().await?;
    state.room.stop_session(&app).await
}

#[tauri::command]
async fn cmd_start_audio_share(app: AppHandle, state: State<'_, AppState>, source: String, title: Option<String>) -> Result<(), String> {
    state.room.request_audio_share(&app, Some(serde_json::json!({"source":source,"title":title}))).await
}

#[tauri::command]
async fn cmd_stop_audio_share(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.room.request_audio_share(&app, None).await
}

#[tauri::command]
async fn cmd_set_audio_share_policy(app: AppHandle, state: State<'_, AppState>, allow_all: bool, max_concurrent: usize) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Policy(allow_all, max_concurrent)).await
}

#[tauri::command]
async fn cmd_set_peer_audio_share_blocked(app: AppHandle, state: State<'_, AppState>, peer_id: String, blocked: bool) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Block(peer_id, blocked)).await
}

#[tauri::command]
async fn cmd_stop_peer_audio_share(app: AppHandle, state: State<'_, AppState>, peer_id: String) -> Result<(), String> {
    state.room.manage_audio_share(&app, room::audio_share::Management::Stop(peer_id)).await
}

#[tauri::command]
async fn cmd_set_max_members(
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
async fn cmd_update_nickname(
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
async fn cmd_update_voice_state(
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
async fn cmd_send_chat_message(app: AppHandle, state: State<'_, AppState>, text: String) -> Result<(), String> {
    state.room.send_chat_message(&app, text).await
}

#[tauri::command]
async fn cmd_send_member_report(state: State<'_, AppState>, note: String, metrics: room::MemberReportMetrics) -> Result<(), String> {
    state.room.send_member_report(note, metrics).await
}

#[tauri::command]
async fn cmd_report_mesh_health(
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
async fn cmd_send_rtc_signal(
    state: State<'_, AppState>,
    kind: String,
    to: String,
    generation: u64,
    data: Value,
) -> Result<(), String> {
    state.room.send_rtc_signal(kind, to, generation, data).await
}

#[tauri::command]
fn cmd_set_mute_shortcut(
    app: AppHandle,
    state: State<'_, AppState>,
    shortcut: String,
) -> Result<String, String> {
    let registered = state.shortcuts.register_mute_shortcut(&app, &shortcut)?;
    let mut settings = state.storage.load_settings()?;
    settings.mute_shortcut = registered.clone();
    state.storage.save_settings(&settings)?;
    Ok(registered)
}

#[tauri::command]
fn cmd_append_monitor_log(
    state: State<'_, AppState>,
    session_id: String,
    json_line: String,
) -> Result<String, String> {
    state.storage.append_monitor_line(&session_id, &json_line)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let config = StressRuntimeConfig::from_process();
    let builder = tauri::Builder::default();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    #[cfg(desktop)]
    let builder = builder.on_window_event(desktop::tray::on_window_event);

    builder
        .setup(move |app| {
            let data_dir = match &config.data_dir {
                Some(path) => path.clone(),
                None => app.path().app_data_dir().map_err(|e| format!("解析应用数据目录失败: {}", e))?,
            };

            let storage = Arc::new(
                JsonFileStorage::new(&data_dir)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );
            let room = Arc::new(RoomManager::new(storage.clone()));
            let shortcuts = Arc::new(ShortcutManager::default());

            let settings = storage.load_settings().unwrap_or_default();
            let _ = shortcuts.register_mute_shortcut(app.handle(), &settings.mute_shortcut);
            #[cfg(desktop)]
            if !config.disable_tray { desktop::tray::install(app.handle(), settings.minimize_to_tray_on_close, &settings.language)?; }
            desktop::power::start_power_monitor(app.handle())?;

            app.manage(Mutex::new(config));
            app.manage(AppState {
                capture: desktop::audio_capture::AppAudioCaptureManager::new(),
                storage,
                room,
                shortcuts,
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_list_audio_capture_targets, cmd_start_app_audio_capture, cmd_stop_app_audio_capture,
            cmd_get_my_friend_card,
            cmd_load_friends,
            cmd_add_friend_by_card,
            cmd_update_friend,
            cmd_remove_friend,
            cmd_send_friend_request,
            cmd_respond_friend_request,
            cmd_set_friends_bypass,
            cmd_get_stress_config,
            cmd_save_channel_avatar,
            cmd_load_channel_avatar,
            cmd_clear_channel_avatar,
            cmd_set_show_member_count,
            cmd_save_avatar,
            cmd_load_avatar,
            cmd_clear_avatar,
            cmd_request_avatar,
            cmd_save_custom_sound,
            cmd_load_custom_sound,
            cmd_clear_custom_sound,
            cmd_list_adapters,
            cmd_load_settings,
            cmd_save_settings,
            cmd_sync_tray_state,
            cmd_load_recent_rooms,
            cmd_remove_recent_room,
            cmd_send_chat_message,
            cmd_send_member_report,
            cmd_parse_invite,
            cmd_start_host,
            cmd_join_room,
            cmd_stop_room,
            cmd_retry_signaling,
            cmd_request_handover,
            cmd_accept_handover,
            cmd_reject_handover,
            cmd_start_audio_share,
            cmd_stop_audio_share,
            cmd_set_audio_share_policy,
            cmd_set_peer_audio_share_blocked,
            cmd_stop_peer_audio_share,
            cmd_set_max_members,
            cmd_update_nickname,
            cmd_update_voice_state,
            cmd_report_mesh_health,
            cmd_send_rtc_signal,
            cmd_set_mute_shortcut,
            cmd_append_monitor_log,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "windows")]
            if matches!(_event, tauri::RunEvent::Exit) {
                if let Some(state) = _app.try_state::<AppState>() {
                    let _ = tauri::async_runtime::block_on(state.capture.stop());
                }
                desktop::power::stop_power_monitor(_app);
            }
        });
}
