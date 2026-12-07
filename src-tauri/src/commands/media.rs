use crate::{desktop, storage, AppState};
use tauri::{AppHandle, State};

#[tauri::command]
pub(crate) async fn cmd_list_audio_capture_targets() -> Result<Vec<desktop::audio_capture::AudioCaptureTarget>, String> {
    tauri::async_runtime::spawn_blocking(desktop::audio_capture::list).await
        .map_err(|_| "app_audio_capture_failed")?.map_err(str::to_owned)
}

#[tauri::command]
pub(crate) async fn cmd_start_app_audio_capture(state: State<'_, AppState>, pid: u32,
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>) -> Result<(),String> {
    state.capture.start(pid, channel).await
}

#[tauri::command]
pub(crate) async fn cmd_stop_app_audio_capture(state: State<'_, AppState>) -> Result<(),String> {
    state.capture.stop().await
}

#[tauri::command]
pub(crate) async fn cmd_load_channel_avatar(state: State<'_, AppState>, channel_id: String) -> Result<Option<storage::avatar::Avatar>, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.load_channel_avatar(&channel_id)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_save_channel_avatar(state: State<'_, AppState>, channel_id: String, image_base64: String) -> Result<storage::avatar::Avatar, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.save_channel_avatar(&channel_id, &image_base64)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_clear_channel_avatar(state: State<'_, AppState>, channel_id: String) -> Result<(), String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.clear_channel_avatar(&channel_id)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_set_show_member_count(app: AppHandle, state: State<'_, AppState>, show: bool) -> Result<(), String> {
    state.room.set_show_member_count(&app, show).await
}

#[tauri::command]
pub(crate) async fn cmd_save_avatar(state: State<'_, AppState>, image_base64: String) -> Result<storage::avatar::Avatar, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.save_avatar(&image_base64)).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_load_avatar(state: State<'_, AppState>) -> Result<Option<storage::avatar::Avatar>, String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.load_avatar()).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_clear_avatar(state: State<'_, AppState>) -> Result<(), String> {
    let store = state.storage.clone();
    tokio::task::spawn_blocking(move || store.clear_avatar()).await.map_err(|_| "Avatar storage unavailable.")?
}

#[tauri::command]
pub(crate) async fn cmd_request_avatar(app: AppHandle, state: State<'_, AppState>, hash: String) -> Result<(), String> {
    state.room.request_avatar(&app, hash).await
}

#[tauri::command]
pub(crate) async fn cmd_save_custom_sound(state: State<'_, AppState>, name: String, audio_base64: String) -> Result<String, String> {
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
pub(crate) async fn cmd_load_custom_sound(state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
    let storage = state.storage.clone();
    let bytes = tokio::task::spawn_blocking(move || storage.load_custom_sound())
        .await.map_err(|_| "Could not load the sound.")??;
    Ok(tauri::ipc::Response::new(bytes.unwrap_or_default()))
}

#[tauri::command]
pub(crate) async fn cmd_clear_custom_sound(state: State<'_, AppState>) -> Result<(), String> {
    let storage = state.storage.clone();
    tokio::task::spawn_blocking(move || storage.clear_custom_sound())
        .await.map_err(|_| "Could not reset the sound.")?
}
