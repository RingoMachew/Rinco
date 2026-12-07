use super::{
    host::{HostRuntime, HostState},
    ActiveSession, RoomManager, SignalEnvelope,
};
use crate::storage::avatar::{valid_hash, Avatar};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tauri::{AppHandle, Emitter, Runtime};

#[derive(Default)]
pub struct HostAvatars {
    pub(super) channel_hash: Option<String>,
    pub(super) local_hash: Option<String>,
    by_hash: HashMap<String, Arc<Avatar>>,
}

pub(super) struct AvatarWindow {
    times: std::collections::VecDeque<std::time::Instant>,
    limit: usize,
    period: std::time::Duration,
}

impl AvatarWindow {
    pub(super) fn new(limit: usize, period: std::time::Duration) -> Self {
        Self {
            times: Default::default(),
            limit,
            period,
        }
    }

    pub(super) fn admit(&mut self) -> bool {
        let now = std::time::Instant::now();
        while self
            .times
            .front()
            .is_some_and(|t| now.duration_since(*t) >= self.period)
        {
            self.times.pop_front();
        }
        if self.times.len() >= self.limit {
            return false;
        }
        self.times.push_back(now);
        true
    }
}

impl HostAvatars {
    pub(super) fn new(local: Option<Avatar>, channel: Option<Avatar>) -> Self {
        let mut cache = Self::default();
        if let Some(avatar) = local {
            cache.local_hash = Some(avatar.hash.clone());
            cache.by_hash.insert(avatar.hash.clone(), Arc::new(avatar));
        }
        if let Some(image) = channel {
            cache.channel_hash = Some(image.hash.clone());
            cache.by_hash.insert(image.hash.clone(), Arc::new(image));
        }
        cache
    }
}

impl HostState {
    pub(super) fn prune_avatars(&mut self) {
        self.avatars.by_hash.retain(|hash, _| {
            self.avatars.channel_hash.as_ref() == Some(hash) || self.avatars.local_hash.as_ref() == Some(hash)
                || self
                    .peers
                    .values()
                    .any(|p| p.summary.avatar_hash.as_ref() == Some(hash))
        });
    }
}

impl HostRuntime {
    pub(super) async fn avatar(&self, hash: &str) -> Option<Arc<Avatar>> {
        self.state.read().await.avatars.by_hash.get(hash).cloned()
    }

    pub(super) async fn set_channel_avatar<R: Runtime>(&self, app: Option<&AppHandle<R>>, image: Option<Avatar>) {
        {
            let mut state = self.state.write().await;
            let hash = image.as_ref().map(|a| a.hash.clone());
            if state.avatars.channel_hash == hash { return; }
            state.avatars.channel_hash = hash;
            if let Some(a) = image {
                state.avatars.by_hash.insert(a.hash.clone(), Arc::new(a));
            }
            state.prune_avatars();
        }
        self.broadcast_room_state_opt(app).await;
    }

    pub(super) async fn set_avatar<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        id: &str,
        avatar: Option<Avatar>,
    ) {
        {
            let mut state = self.state.write().await;
            let previous = if id == self.local_peer_id {
                &mut state.avatars.local_hash
            } else if let Some(peer) = state.peers.get_mut(id) {
                &mut peer.summary.avatar_hash
            } else {
                return;
            };
            let hash = avatar.as_ref().map(|a| a.hash.clone());
            if *previous == hash {
                return;
            }
            *previous = hash;
            state.prune_avatars();
            if let Some(img) = avatar {
                state
                    .avatars
                    .by_hash
                    .entry(img.hash.clone())
                    .or_insert_with(|| Arc::new(img));
            }
        }
        self.broadcast_room_state_opt(app).await;
    }
}

pub(super) async fn check_payload(payload: Value, require_hash: bool) -> Option<Avatar> {
    tokio::task::spawn_blocking(move || {
        let hash = match payload.get("hash") {
            Some(h) => Some(h.as_str()?),
            None if !require_hash => None,
            None => return None,
        };
        Avatar::checked(
            payload["data_base64"].as_str()?,
            payload["mime"].as_str()?,
            hash,
        )
        .ok()
    })
    .await
    .ok()
    .flatten()
}

pub(super) fn update_envelope(avatar: Option<&Avatar>) -> SignalEnvelope {
    match avatar {
        Some(a) => SignalEnvelope::new(
            "avatar_put",
            json!({"mime":a.mime, "data_base64":a.data_base64}),
        ),
        None => SignalEnvelope::new("avatar_clear", json!({})),
    }
}

pub(super) async fn read_local(
    store: Arc<crate::storage::JsonFileStorage>,
) -> Result<Option<Avatar>, String> {
    tokio::task::spawn_blocking(move || store.load_avatar())
        .await
        .map_err(|_| "Avatar storage unavailable.")?
}

impl super::client::PeerRuntime {
    /// A fast promotion can happen before the WebView has persisted the new hash.
    pub(super) async fn prepare_channel_picture(
        &self, store: Arc<crate::storage::JsonFileStorage>, id: String, expected: Option<String>,
    ) -> Result<(), String> {
        let read_store = store.clone();
        let read_id = id.clone();
        let saved = tokio::task::spawn_blocking(move || read_store.load_channel_avatar(&read_id))
            .await.map_err(|_| "Avatar storage unavailable.")??;
        if saved.as_ref().map(|a| &a.hash) == expected.as_ref() { return Ok(()); }
        let Some(hash) = expected else {
            return tokio::task::spawn_blocking(move || store.clear_channel_avatar(&id))
                .await.map_err(|_| "Avatar storage unavailable.")?;
        };
        let mut images = self.channel_image.subscribe();
        if !images.borrow().as_ref().is_some_and(|image| image.hash == hash) {
            self.send_envelope(SignalEnvelope::new("avatar_get", json!({"hash":hash})))?;
        }
        let image = tokio::time::timeout(std::time::Duration::from_secs(4),
            images.wait_for(|a| a.as_ref().is_some_and(|a| a.hash == hash)))
            .await.map_err(|_| "Channel picture unavailable.")?.map_err(|_| "Host disconnected")?
            .as_ref().cloned().ok_or("Channel picture unavailable.")?;
        tokio::task::spawn_blocking(move || store.save_channel_avatar(&id, &image.data_base64))
            .await.map_err(|_| "Avatar storage unavailable.")??;
        Ok(())
    }
}

impl RoomManager {
    pub async fn request_avatar(&self, app: &AppHandle, hash: String) -> Result<(), String> {
        if !valid_hash(&hash) {
            return Err("Invalid avatar hash.".into());
        }
        match self.active_session().await {
            ActiveSession::Host(host) => {
                let img = host.avatar(&hash).await.ok_or("Avatar unavailable.")?;
                app.emit("room://avatar", img.as_ref())
                    .map_err(|_| "Avatar unavailable.".into())
            }
            ActiveSession::Peer(peer) if peer.supports_avatars() => {
                peer.send_envelope(SignalEnvelope::new("avatar_get", json!({"hash":hash})))
            }
            _ => Err("Avatar unavailable.".into()),
        }
    }
}
