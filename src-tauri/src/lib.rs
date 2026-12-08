mod commands;
pub mod desktop;
pub mod network;
pub mod room;
pub mod security;
pub mod storage;
mod stress;
use stress::StressRuntimeConfig;
use std::sync::Mutex;
use desktop::ShortcutManager;
use room::RoomManager;
use std::sync::Arc;
use storage::{JsonFileStorage, StorageBackend};
use tauri::Manager;

pub struct AppState {
    capture: desktop::audio_capture::AppAudioCaptureManager,
    pub storage: Arc<JsonFileStorage>,
    pub room: Arc<RoomManager>,
    pub shortcuts: Arc<ShortcutManager>,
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
            if !config.disable_tray { desktop::tray::install(app.handle(), settings.close_action, &settings.language)?; }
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
            commands::media::cmd_list_audio_capture_targets, commands::media::cmd_start_app_audio_capture, commands::media::cmd_stop_app_audio_capture,
            commands::friends::cmd_get_my_friend_card,
            commands::friends::cmd_load_friends,
            commands::friends::cmd_add_friend_by_card,
            commands::friends::cmd_update_friend,
            commands::friends::cmd_remove_friend,
            commands::friends::cmd_send_friend_request,
            commands::friends::cmd_respond_friend_request,
            commands::friends::cmd_set_friends_bypass,
            commands::settings::cmd_get_stress_config,
            commands::media::cmd_save_channel_avatar,
            commands::media::cmd_load_channel_avatar,
            commands::media::cmd_clear_channel_avatar,
            commands::media::cmd_set_show_member_count,
            commands::media::cmd_save_avatar,
            commands::media::cmd_load_avatar,
            commands::media::cmd_clear_avatar,
            commands::media::cmd_request_avatar,
            commands::media::cmd_save_custom_sound,
            commands::media::cmd_load_custom_sound,
            commands::media::cmd_clear_custom_sound,
            commands::settings::cmd_list_adapters,
            commands::settings::cmd_load_settings,
            commands::settings::cmd_save_settings,
            commands::settings::cmd_confirm_close,
            commands::settings::cmd_sync_tray_state,
            commands::settings::cmd_load_recent_rooms,
            commands::settings::cmd_remove_recent_room,
            commands::rooms::cmd_send_chat_message,
            commands::rooms::cmd_send_chat_attachment,
            commands::rooms::cmd_fetch_chat_attachment,
            commands::rooms::cmd_send_member_report,
            commands::rooms::cmd_parse_invite,
            commands::rooms::cmd_start_host,
            commands::rooms::cmd_join_room,
            commands::rooms::cmd_stop_room,
            commands::rooms::cmd_retry_signaling,
            commands::rooms::cmd_request_handover,
            commands::rooms::cmd_accept_handover,
            commands::rooms::cmd_reject_handover,
            commands::rooms::cmd_start_audio_share,
            commands::rooms::cmd_stop_audio_share,
            commands::rooms::cmd_set_audio_share_policy,
            commands::rooms::cmd_set_peer_audio_share_blocked,
            commands::rooms::cmd_stop_peer_audio_share,
            commands::rooms::cmd_set_max_members,
            commands::rooms::cmd_update_nickname,
            commands::rooms::cmd_update_voice_state,
            commands::rooms::cmd_report_mesh_health,
            commands::rooms::cmd_send_rtc_signal,
            commands::settings::cmd_set_mute_shortcut,
            commands::settings::cmd_append_monitor_log,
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
