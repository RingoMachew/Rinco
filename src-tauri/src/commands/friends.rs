use crate::room;
use crate::storage::{self, StorageBackend};
use crate::AppState;
use serde_json::Value;
use tauri::{AppHandle, State};

#[tauri::command]
pub(crate) fn cmd_get_my_friend_card(state: State<'_, AppState>) -> Result<Value, String> {
    let identity = state.storage.device_identity()?;
    let code = room::friends::encode_card(&identity, &state.storage.load_settings()?.nickname)?;
    Ok(serde_json::json!({ "device_fp": identity.fingerprint_sha256, "card": code }))
}
#[tauri::command]
pub(crate) fn cmd_load_friends(state: State<'_, AppState>) -> Result<Vec<storage::FriendRecord>, String> {
    state.storage.load_friends()
}
#[tauri::command]
pub(crate) fn cmd_add_friend_by_card(
    state: State<'_, AppState>,
    card: String,
) -> Result<storage::FriendRecord, String> {
    room::friends::add_card(&state.storage, &card)
}
#[tauri::command]
pub(crate) fn cmd_update_friend(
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
pub(crate) fn cmd_remove_friend(state: State<'_, AppState>, device_fp: String) -> Result<(), String> {
    state.storage.remove_friend(&device_fp)
}
#[tauri::command]
pub(crate) async fn cmd_send_friend_request(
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
pub(crate) async fn cmd_respond_friend_request(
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
pub(crate) async fn cmd_set_friends_bypass(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.room.set_friends_bypass(enabled).await
}
