use super::protocol::{emit_friend_event, FriendEvent};
use super::{client::PeerRuntime, host::HostRuntime, ActiveSession, RoomManager, SignalEnvelope};
use crate::storage::friends::valid_device_fp;
use crate::storage::{JsonFileStorage, StorageBackend};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tokio::sync::mpsc;
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(120);
const COOLDOWN: Duration = Duration::from_secs(3);

impl FriendEvent {
    fn kind(&self) -> &'static str {
        if self.accepted.is_some() {
            "friend_resp"
        } else {
            "friend_req"
        }
    }
    async fn publish<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        store: &Arc<JsonFileStorage>,
    ) -> Result<(), String> {
        if self.accepted == Some(true) {
            let (store, fp, nick) = (
                store.clone(),
                self.from_device_fp.clone(),
                self.from_nickname.clone(),
            );
            tokio::task::spawn_blocking(move || store.remember_seen_friend(&fp, &nick))
                .await
                .map_err(|e| e.to_string())??;
        }
        emit_friend_event(app, self)
    }
}

#[derive(Default)]
pub struct HostRequests {
    // At most one pending invitation per ordered pair of current members.
    pending: HashMap<(String, String), (String, Instant)>,
    last: HashMap<(String, bool), Instant>,
}
impl HostRequests {
    pub(super) fn forget(&mut self, pid: &str) {
        self.pending.retain(|(a, b), _| a != pid && b != pid);
        self.last.retain(|(a, _), _| a != pid);
    }
    fn authorize(&mut self, from: &str, to: &str, id: &str, response: bool) -> Result<(), String> {
        let now = Instant::now();
        self.pending
            .retain(|_, (_, ts)| now.duration_since(*ts) < TTL);
        let key = (from.to_owned(), response);
        if self
            .last
            .get(&key)
            .is_some_and(|ts| now.duration_since(*ts) < COOLDOWN)
        {
            return Err("Friend request cooldown".into());
        }
        if response {
            let pair = (to.to_owned(), from.to_owned());
            if !self.pending.get(&pair).is_some_and(|(req, _)| req == id) {
                return Err("No matching friend request".into());
            }
            self.pending.remove(&pair);
        } else {
            self.pending
                .insert((from.to_owned(), to.to_owned()), (id.to_owned(), now));
        }
        self.last.insert(key, now);
        Ok(())
    }
}

struct Member {
    id: String,
    nick: String,
    fp: String,
    tx: Option<mpsc::UnboundedSender<SignalEnvelope>>,
}
impl Member {
    fn event(&self, to: &Member, host: &str, id: &str, accepted: Option<bool>) -> FriendEvent {
        FriendEvent {
            host_instance_id: host.into(),
            request_id: id.into(),
            from: self.id.clone(),
            from_nickname: self.nick.clone(),
            from_device_fp: self.fp.clone(),
            to: to.id.clone(),
            accepted,
        }
    }
    async fn deliver<R: tauri::Runtime>(
        &self,
        event: FriendEvent,
        app: &AppHandle<R>,
        store: &Arc<JsonFileStorage>,
    ) -> Result<(), String> {
        if let Some(tx) = &self.tx {
            tx.send(SignalEnvelope::new(event.kind(), json!(event)))
                .map_err(|_| "Member disconnected".into())
        } else {
            event.publish(app, store).await
        }
    }
}

impl HostRuntime {
    pub(super) async fn is_trusted_friend(&self, fp: Option<&str>) -> bool {
        let Some(fp) = fp else { return false };
        let store = self.storage.clone();
        let fp = fp.to_owned();
        tokio::task::spawn_blocking(move || {
            store
                .load_settings()
                .is_ok_and(|s| s.allow_friends_password_bypass)
                && store
                    .load_friends()
                    .is_ok_and(|rows| rows.iter().any(|r| r.device_fp == fp))
        })
        .await
        .unwrap_or(false)
    }

    pub async fn route_friend<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        sender: &str,
        env: &SignalEnvelope,
    ) -> Result<(), String> {
        let to = env.payload["to"].as_str().ok_or("Missing recipient")?;
        let (id, accepted) = match env.msg_type.as_str() {
            "friend_req" => (env.id.as_str(), None),
            "friend_resp" => (
                env.payload["request_id"]
                    .as_str()
                    .ok_or("Missing request ID")?,
                Some(
                    env.payload["accepted"]
                        .as_bool()
                        .ok_or("Missing decision")?,
                ),
            ),
            _ => return Err("Unknown friend message".into()),
        };
        Uuid::parse_str(id).map_err(|_| "Invalid request ID")?;
        let (from, target) = {
            let mut st = self.state.write().await;
            let member = |pid: &str| -> Result<Member, String> {
                if pid == self.local_peer_id {
                    return Ok(Member {
                        id: pid.into(),
                        nick: st.local_profile.0.clone(),
                        fp: self.device_fp.clone(),
                        tx: None,
                    });
                }
                let peer = st.peers.get(pid).ok_or("Member offline")?;
                if !peer.summary.capabilities.iter().any(|c| c == "friends_v1") {
                    return Err("Member does not support friend requests".into());
                }
                let fp = peer
                    .summary
                    .device_fp
                    .clone()
                    .filter(|s| valid_device_fp(s))
                    .ok_or("Unverified device")?;
                Ok(Member {
                    id: pid.into(),
                    nick: peer.summary.nickname.clone(),
                    fp,
                    tx: Some(peer.tx.clone()),
                })
            };
            let from = member(sender)?;
            let target = member(to)?;
            if from.id == target.id || from.fp == target.fp {
                return Err("Cannot add this device".into());
            }
            st.friend_requests
                .authorize(sender, to, id, accepted.is_some())?;
            (from, target)
        };
        target
            .deliver(
                from.event(&target, &self.host_instance_id, id, accepted),
                app,
                &self.storage,
            )
            .await?;
        if accepted.is_some() {
            from.deliver(
                target.event(&from, &self.host_instance_id, id, accepted),
                app,
                &self.storage,
            )
            .await?;
        }
        Ok(())
    }
}

struct Pending {
    peer: String,
    fp: String,
    until: Instant,
    direction: Direction,
}
#[derive(PartialEq)]
enum Direction {
    Incoming,
    Outgoing,
    Answered(bool),
}
#[derive(Default)]
pub(super) struct PeerRequests {
    pending: HashMap<String, Pending>,
    last_request: Option<Instant>,
    last_response: Option<Instant>,
}
impl PeerRequests {
    fn prune(&mut self) {
        self.pending.retain(|_, p| p.until > Instant::now());
    }
}

impl PeerRuntime {
    pub async fn send_friend(&self, env: SignalEnvelope) -> Result<(), String> {
        let to = env.payload["to"].as_str().ok_or("Missing recipient")?;
        let snap = self.state.read().await;
        if !snap.active || snap.signaling_reconnecting {
            return Err("Signaling unavailable".into());
        }
        let peer = snap
            .peers
            .iter()
            .find(|p| p.peer_id == to && p.capabilities.iter().any(|c| c == "friends_v1"))
            .ok_or("Member unavailable")?;
        let fp = peer
            .device_fp
            .clone()
            .filter(|s| valid_device_fp(s))
            .ok_or("Unverified device")?;
        if self.device_fp.as_ref() == Some(&fp) || self.device_fp.is_none() {
            return Err("Invalid friend device".into());
        }
        let mut requests = self.friends.lock().unwrap();
        requests.prune();
        let request = env.msg_type == "friend_req";
        let last = if request {
            requests.last_request
        } else {
            requests.last_response
        };
        if last.is_some_and(|ts| ts.elapsed() < COOLDOWN) {
            return Err("Friend request cooldown".into());
        }
        if request {
            let peer = to.to_owned();
            let id = env.id.clone();
            if requests
                .pending
                .values()
                .any(|p| p.peer == peer && p.direction == Direction::Outgoing)
            {
                return Err("Friend request pending".into());
            }
            self.send_envelope(env)?;
            requests.last_request = Some(Instant::now());
            requests.pending.insert(
                id,
                Pending {
                    peer,
                    fp,
                    until: Instant::now() + TTL,
                    direction: Direction::Outgoing,
                },
            );
        } else {
            let id = env.payload["request_id"]
                .as_str()
                .ok_or("Missing request ID")?;
            let accepted = env.payload["accepted"]
                .as_bool()
                .ok_or("Missing decision")?;
            let p = requests
                .pending
                .get_mut(id)
                .filter(|p| p.peer == to && p.fp == fp && p.direction == Direction::Incoming)
                .ok_or("No matching friend request")?;
            self.send_envelope(env)?;
            p.direction = Direction::Answered(accepted);
            requests.last_response = Some(Instant::now());
        }
        Ok(())
    }

    pub(super) async fn receive_friend<R: tauri::Runtime>(
        &self,
        app: &AppHandle<R>,
        env: &SignalEnvelope,
    ) -> Result<(), String> {
        let e: FriendEvent =
            serde_json::from_value(env.payload.clone()).map_err(|_| "Invalid friend event")?;
        let store = self.store.as_ref().ok_or("Device identity unavailable")?;
        {
            let snap = self.state.read().await;
            if e.kind() != env.msg_type
                || e.host_instance_id != snap.host_instance_id
                || e.to != snap.local_peer_id
                || e.from == e.to
                || !valid_device_fp(&e.from_device_fp)
                || Some(&e.from_device_fp) == self.device_fp.as_ref()
                || !snap
                    .peers
                    .iter()
                    .any(|p| p.peer_id == e.from && p.device_fp.as_ref() == Some(&e.from_device_fp))
                || Uuid::parse_str(&e.request_id).is_err()
            {
                return Err("Invalid friend event identity".into());
            }
            let mut req = self.friends.lock().unwrap();
            req.prune();
            if let Some(accepted) = e.accepted {
                let p = req
                    .pending
                    .get(&e.request_id)
                    .ok_or("Unexpected friend response")?;
                if p.fp != e.from_device_fp
                    || p.peer != e.from
                    || !(p.direction == Direction::Outgoing
                        || p.direction == Direction::Answered(accepted))
                {
                    return Err("Unmatched friend response".into());
                }
                req.pending.remove(&e.request_id);
            } else {
                if req.pending.contains_key(&e.request_id) {
                    return Err("Duplicate friend request".into());
                }
                req.pending
                    .retain(|_, p| !(p.peer == e.from && p.direction == Direction::Incoming));
                req.pending.insert(
                    e.request_id.clone(),
                    Pending {
                        peer: e.from.clone(),
                        fp: e.from_device_fp.clone(),
                        until: Instant::now() + TTL,
                        direction: Direction::Incoming,
                    },
                );
            }
        }
        e.publish(app, store).await
    }
}

impl RoomManager {
    pub async fn friend_message(&self, app: &AppHandle, env: SignalEnvelope) -> Result<(), String> {
        match self.active_session().await {
            ActiveSession::Host(h) => h.route_friend(app, &h.local_peer_id, &env).await,
            ActiveSession::Peer(p) => p.send_friend(env).await,
            ActiveSession::Idle => Err("Join a room first".into()),
        }
    }
    pub async fn set_friends_bypass(&self, enabled: bool) -> Result<(), String> {
        if matches!(self.active_session().await, ActiveSession::Peer(_)) {
            return Err("Only the host can change room admission".into());
        }
        self.storage.set_friends_bypass(enabled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requests_are_pair_scoped_single_use_and_rate_limited() {
        let mut requests = HostRequests::default();
        requests.authorize("a", "b", "first", false).unwrap();
        assert!(requests.authorize("a", "c", "second", false).is_err());
        assert!(requests.authorize("c", "a", "first", true).is_err());
        assert!(requests.authorize("b", "a", "wrong", true).is_err());
        requests.authorize("b", "a", "first", true).unwrap();
        assert!(requests.pending.is_empty());
        requests.forget("a");
        requests.authorize("a", "b", "later", false).unwrap();
        requests.forget("b");
        assert!(requests.authorize("b", "a", "later", true).is_err());
    }
}
