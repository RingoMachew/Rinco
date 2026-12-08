#[cfg(desktop)]
use crate::desktop;
use crate::network::{list_ipv4_adapters, NetworkAdapterInfo};
use crate::storage::{self, AppSettings, RecentRoom, StorageBackend};
use crate::stress::StressRuntimeConfig;
use crate::AppState;
use std::sync::Mutex;
use tauri::{AppHandle, State};
#[cfg(desktop)]
use tauri::Manager;

#[tauri::command]
pub(crate) fn cmd_get_stress_config(config: State<'_, Mutex<StressRuntimeConfig>>) -> Result<StressRuntimeConfig, String> {
    Ok(config.lock().map_err(|_| "Runtime configuration unavailable")?.take_for_frontend())
}

#[tauri::command]
pub(crate) fn cmd_list_adapters() -> Result<Vec<NetworkAdapterInfo>, String> {
    list_ipv4_adapters()
}

#[tauri::command]
pub(crate) fn cmd_load_settings(app: AppHandle, state: State<'_, AppState>) -> Result<AppSettings, String> {
    let settings = state.storage.load_settings()?;
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() {
        tray.set_preferences(settings.close_action, &settings.language).map_err(|e| e.to_string())?;
    }
    Ok(settings)
}

#[tauri::command]
pub(crate) fn cmd_save_settings(app: AppHandle, state: State<'_, AppState>, settings: AppSettings) -> Result<(), String> {
    let settings = settings.sanitized();
    state.storage.save_settings(&settings)?;
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() {
        tray.set_preferences(settings.close_action, &settings.language).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn cmd_sync_tray_state(app: AppHandle, muted: bool, in_room: bool) -> Result<(), String> {
    #[cfg(desktop)]
    if let Some(tray) = app.try_state::<desktop::tray::TrayState>() { tray.sync(muted, in_room).map_err(|err| err.to_string())?; }
    Ok(())
}

#[tauri::command]
pub(crate) fn cmd_load_recent_rooms(state: State<'_, AppState>) -> Result<Vec<RecentRoom>, String> {
    state.storage.load_recent_rooms()
}

#[tauri::command]
pub(crate) fn cmd_remove_recent_room(state: State<'_, AppState>, channel_id: String) -> Result<Vec<RecentRoom>, String> {
    if storage::avatar::valid_channel_id(&channel_id) { state.storage.clear_channel_avatar(&channel_id)?; }
    state.storage.remove_recent_room(&channel_id)
}

#[tauri::command]
pub(crate) fn cmd_set_mute_shortcut(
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
pub(crate) fn cmd_append_monitor_log(
    state: State<'_, AppState>,
    session_id: String,
    json_line: String,
) -> Result<String, String> {
    state.storage.append_monitor_line(&session_id, &json_line)
}

#[tauri::command]
pub(crate) async fn cmd_confirm_close(
    app: AppHandle, state: State<'_, AppState>, action: String, remember: bool,
) -> Result<(), String> {
    use storage::CloseActionSetting;
    let choice = match action.as_str() {
        "quit" => CloseActionSetting::Quit,
        "minimize" => CloseActionSetting::Minimize,
        _ => return Err("Invalid close action".into()),
    };
    #[cfg(desktop)]
    {
        let tray = app.try_state::<desktop::tray::TrayState>().ok_or("Tray unavailable")?;
        if remember {
            let storage = state.storage.clone();
            tokio::task::spawn_blocking(move || storage.set_close_action(choice))
                .await.map_err(|e| e.to_string())??;
            tray.set_close_action(choice);
        }
        if choice == CloseActionSetting::Minimize {
            return app.get_webview_window("main").ok_or("Window unavailable")?
                .hide().map_err(|e| e.to_string());
        }
        let _ = state.capture.stop().await;
        tray.mark_quitting();
        app.exit(0);
        Ok(())
    }
    #[cfg(not(desktop))]
    Err("Desktop unavailable".into())
}
