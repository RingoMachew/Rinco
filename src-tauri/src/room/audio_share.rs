use super::{host::HostRuntime, ActiveSession, RoomManager, SignalEnvelope};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AudioSharerInfo {
    pub peer_id: String,
    pub source: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioShareState {
    pub allow_all: bool,
    pub max_concurrent: usize,
    pub blocked_peer_ids: Vec<String>,
    pub active_sharers: Vec<AudioSharerInfo>,
}

impl Default for AudioShareState {
    fn default() -> Self {
        Self {
            allow_all: true,
            max_concurrent: 1,
            blocked_peer_ids: vec![],
            active_sharers: vec![],
        }
    }
}

impl AudioShareState {
    pub(super) fn policy_only(&self, capacity: usize) -> Self {
        Self {
            allow_all: self.allow_all,
            max_concurrent: self.max_concurrent.clamp(1, capacity),
            ..Default::default()
        }
    }

    // Host storage is in admission order. Only the wire snapshot is sorted by identity.
    pub(super) fn snapshot(&self) -> Self {
        let mut snapshot = self.clone();
        snapshot
            .active_sharers
            .sort_by(|a, b| a.peer_id.cmp(&b.peer_id));
        snapshot
    }

    fn stop(&mut self, id: &str) -> bool {
        let old = self.active_sharers.len();
        self.active_sharers.retain(|s| s.peer_id != id);
        self.active_sharers.len() != old
    }

    pub(super) fn forget(&mut self, id: &str) {
        self.stop(id);
        self.blocked_peer_ids.retain(|p| p != id);
    }

    fn start(&mut self, id: &str, host: &str, payload: &Value) -> Result<(), &'static str> {
        let source = payload["source"]
            .as_str()
            .filter(|s| matches!(*s, "file" | "app"))
            .ok_or("invalid_share_request")?;
        let title = match payload.get("title") {
            None | Some(Value::Null) => "",
            Some(v) => v.as_str().ok_or("invalid_share_request")?,
        };
        if id != host && !self.allow_all {
            return Err("share_host_only");
        }
        if self.blocked_peer_ids.iter().any(|p| p == id) {
            return Err("share_blocked");
        }
        let info = AudioSharerInfo {
            peer_id: id.into(),
            source: source.into(),
            title: title
                .chars()
                .filter(|c| !c.is_control())
                .take(48)
                .collect::<String>()
                .trim()
                .into(),
        };
        if let Some(old) = self.active_sharers.iter_mut().find(|s| s.peer_id == id) {
            *old = info;
        } else if self.active_sharers.len() >= self.max_concurrent {
            return Err("share_limit_reached");
        } else {
            self.active_sharers.push(info);
        }
        Ok(())
    }

    fn set_policy(&mut self, host: &str, allow: bool, limit: usize) -> Vec<(String, &'static str)> {
        self.allow_all = allow;
        self.max_concurrent = limit;
        let host_slots = usize::from(self.active_sharers.iter().any(|s| s.peer_id == host));
        let mut remaining = limit - host_slots;
        let mut revoked = vec![];
        self.active_sharers.retain(|s| {
            if s.peer_id == host {
                return true;
            }
            if allow && remaining > 0 {
                remaining -= 1;
                return true;
            }
            revoked.push((
                s.peer_id.clone(),
                if allow { "limit_reduced" } else { "host_only" },
            ));
            false
        });
        revoked
    }
}

pub(super) fn error_message(code: &str) -> &'static str {
    match code {
        "share_host_only" => "Only the host can share audio.",
        "share_blocked" => "The host has blocked your audio sharing.",
        "share_limit_reached" => "All audio sharing slots are in use.",
        _ => "Invalid audio sharing request.",
    }
}

pub enum Management {
    Policy(bool, usize),
    Block(String, bool),
    Stop(String),
}

impl HostRuntime {
    pub(super) async fn share_request<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        id: &str,
        start: Option<&Value>,
    ) -> Result<(), String> {
        {
            let mut state = self.state.write().await;
            if id != self.local_peer_id && !state.peers.contains_key(id) {
                return Err("invalid_share_request".into());
            }
            if let Some(payload) = start {
                state.audio_share.start(id, &self.local_peer_id, payload)?;
            } else if !state.audio_share.stop(id) {
                return Ok(());
            }
        }
        self.broadcast_room_state_opt(app).await;
        Ok(())
    }

    pub(super) async fn manage_share<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        action: Management,
    ) -> Result<(), String> {
        {
            let mut state = self.state.write().await;
            let revoked = match action {
                Management::Policy(allow, max) => {
                    // The final receipt has already assigned the policy to the successor.
                    if state.transferring
                        || state
                            .pending_handover
                            .as_ref()
                            .is_some_and(|p| p.is_committed())
                    {
                        return Err("invalid_share_request".into());
                    }
                    let limit = max.clamp(1, state.max_members);
                    state
                        .audio_share
                        .set_policy(&self.local_peer_id, allow, limit)
                }
                Management::Block(id, block) => {
                    if !state.peers.contains_key(&id) {
                        return Err("invalid_share_request".into());
                    }
                    let share = &mut state.audio_share;
                    match share.blocked_peer_ids.binary_search(&id) {
                        Err(at) if block => share.blocked_peer_ids.insert(at, id.clone()),
                        Ok(at) if !block => {
                            share.blocked_peer_ids.remove(at);
                        }
                        _ => {}
                    }
                    if block && share.stop(&id) {
                        vec![(id, "blocked")]
                    } else {
                        vec![]
                    }
                }
                Management::Stop(id) => {
                    if !state.peers.contains_key(&id) {
                        return Err("invalid_share_request".into());
                    }
                    if state.audio_share.stop(&id) {
                        vec![(id, "host_stopped")]
                    } else {
                        vec![]
                    }
                }
            };
            // Enqueue in mutation order. Socket writes run on the existing writer task.
            for (id, reason) in revoked {
                if let Some(peer) = state.peers.get(&id) {
                    let _ = peer.tx.send(SignalEnvelope::new(
                        "audio_share_revoked",
                        json!({ "reason":reason }),
                    ));
                }
            }
        }
        self.broadcast_room_state(app).await;
        Ok(())
    }
}

impl RoomManager {
    pub async fn manage_audio_share<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        action: Management,
    ) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Host(host) => host.manage_share(app, action).await,
            _ => Err("share_host_only".into()),
        }
    }

    pub async fn request_audio_share<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        start: Option<Value>,
    ) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Host(host) => {
                host.share_request(Some(app), &host.local_peer_id, start.as_ref())
                    .await
            }
            ActiveSession::Peer(peer) => {
                let supported = peer.state.read().await.peers.iter().any(|p| {
                    p.role == "host" && p.capabilities.iter().any(|c| c == "audio_share_v1")
                });
                if !supported {
                    return Err("invalid_share_request".into());
                }
                let kind = if start.is_some() {
                    "audio_share_start"
                } else {
                    "audio_share_stop"
                };
                peer.send_envelope(SignalEnvelope::new(
                    kind,
                    start.unwrap_or_else(|| json!({})),
                ))
            }
            _ => Err("invalid_share_request".into()),
        }
    }
}

#[cfg(test)]
#[path = "audio_share_tests.rs"]
mod tests;
