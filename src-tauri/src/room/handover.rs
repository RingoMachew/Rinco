use super::{audio_share::AudioShareState, host::HostRuntime, protocol::SignalEnvelope, ActiveSession, RoomManager};
use crate::{network::decode_invite, security::CertMode, storage::ChannelMode};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Runtime};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const TIMEOUT: Duration = Duration::from_secs(15);
pub struct PendingHandover {
    session: std::sync::Weak<tokio::sync::Mutex<ActiveSession>>,
    id: String,
    target: String,
    stay: bool,
    deadline: Instant,
    ready: Option<Migration>,
}

impl PendingHandover {
    pub(super) fn is_committed(&self) -> bool { self.ready.is_some() }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Request {
    pub handover_id: String,
    #[serde(default)]
    pub activation_receipt: bool,
    pub from_peer_id: String,
    pub from_nickname: String,
    pub channel_id: String,
    pub mode: ChannelMode,
    pub max_members: usize,
    #[serde(default)]
    pub password_protected: bool,
    #[serde(default)]
    pub audio_share_policy: AudioShareState,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Migration {
    pub handover_id: String,
    pub channel_id: String,
    pub new_host_instance_id: String,
    pub new_host_peer_id: String,
    pub new_host_nickname: String,
    pub invite_code: String,
    pub password_required: bool,
}

#[derive(Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum HandoverEvent {
    IncomingRequest(Request),
    Migrating {
        #[serde(flatten)]
        invite: Migration,
        stay_as_peer: bool,
        from_host_instance_id: String,
    },
    Rejected {
        handover_id: String,
        reason: String,
    },
    Timeout {
        handover_id: String,
    },
    Failed {
        handover_id: String,
        reason: String,
    },
    Completed {
        handover_id: String,
    },
}
impl HandoverEvent {
    pub fn emit<R: Runtime>(&self, app: &AppHandle<R>) {
        let _ = app.emit("room://handover", self);
    }
}

impl RoomManager {
    pub async fn request_handover<R: Runtime>(
        &self,
        app: AppHandle<R>,
        target: String,
        stay: bool,
    ) -> Result<String, String> {
        let ActiveSession::Host(host) = self.active_session().await else {
            return Err("Only the host can transfer the room".into());
        };
        let id = Uuid::new_v4().to_string();
        let deadline = Instant::now() + TIMEOUT;
        {
            let mut st = host.state.write().await;
            if st.pending_handover.is_some() || st.transferring {
                return Err("Transfer already in progress".into());
            }
            let peer = st.peers.get(&target).ok_or("Member is offline")?;
            if !peer
                .summary
                .capabilities
                .iter()
                .any(|cap| cap == "host_handover_v1")
            {
                return Err("Selected member does not support host transfer".into());
            }
            let request = Request {
                activation_receipt: true,
                handover_id: id.clone(),
                from_peer_id: host.local_peer_id.clone(),
                from_nickname: st.local_profile.0.clone(),
                channel_id: host.channel_id.clone(),
                mode: host.mode,
                max_members: st.max_members,
                password_protected: host.auth.is_password_protected(),
                audio_share_policy: st.audio_share.policy_only(st.max_members),
            };
            peer.tx
                .send(SignalEnvelope::new("handover_req", json!(request)))
                .map_err(|_| "Member is offline")?;
            st.pending_handover = Some(PendingHandover {
                session: Arc::downgrade(&self.session),
                id: id.clone(),
                target,
                stay,
                deadline,
                ready: None,
            });
        }
        let weak = Arc::downgrade(&host);
        let timer_id = id.clone();
        let mut stop = host.shutdown_tx.subscribe();
        tokio::spawn(async move {
            let mut expires = deadline;
            loop {
                tokio::select! { _ = stop.changed() => return, _ = tokio::time::sleep_until(expires) => {} }
                let Some(host) = weak.upgrade() else { return };
                let mut st = host.state.write().await;
                let Some(p) = &st.pending_handover else {
                    return;
                };
                if p.id != timer_id {
                    return;
                }
                if p.deadline > Instant::now() {
                    expires = p.deadline;
                    continue;
                }
                st.pending_handover = None;
                drop(st);
                HandoverEvent::Timeout {
                    handover_id: timer_id,
                }
                .emit(&app);
                return;
            }
        });
        Ok(id)
    }
}

impl HostRuntime {
    pub async fn handover_response<R: Runtime>(
        self: &Arc<Self>,
        sender: &str,
        env: &SignalEnvelope,
        app: Option<&AppHandle<R>>,
    ) {
        let mut st = self.state.write().await;
        let Some(p) = &st.pending_handover else {
            return;
        };
        if p.target != sender || env.payload["handover_id"] != p.id || Instant::now() >= p.deadline
        {
            return;
        }
        let id = p.id.clone();
        if env.msg_type == "handover_reject" {
            st.pending_handover = None;
            drop(st);
            if let Some(app) = app {
                HandoverEvent::Rejected {
                    handover_id: id,
                    reason: env.payload["reason"]
                        .as_str()
                        .unwrap_or("Transfer declined")
                        .chars()
                        .take(160)
                        .collect(),
                }
                .emit(app);
            }
            return;
        }
        if p.ready.is_some() {
            return;
        }
        let Some(code) = env.payload["invite_code"].as_str() else {
            return;
        };
        if !code.starts_with("lv2:") || code.len() != 70 {
            return;
        }
        let Ok(parsed) = decode_invite(code) else {
            return;
        };
        let Some(instance) = env.payload["new_host_instance_id"].as_str() else {
            return;
        };
        let Some(required) = env.payload["password_required"].as_bool() else {
            return;
        };
        if parsed.channel_id != self.channel_id
            || parsed.mode != self.mode
            || parsed.fp == self.fingerprint
            || Uuid::parse_str(instance).is_err()
            || instance == self.host_instance_id
        {
            return;
        }
        let Some(peer) = st.peers.get(sender) else {
            return;
        };
        let invite = Migration {
            handover_id: id.clone(),
            channel_id: self.channel_id.clone(),
            new_host_instance_id: instance.into(),
            new_host_peer_id: format!("host-{}", &instance[..8]),
            new_host_nickname: peer.summary.nickname.clone(),
            invite_code: code.into(),
            password_required: required,
        };
        // Explicit receipt on the existing authenticated socket prevents a late ready
        // from promoting a peer after the original host's deadline.
        let receipt = env.payload["activation_receipt"].as_bool().unwrap_or(false);
        if receipt
            && peer
                .tx
                .send(SignalEnvelope::new(
                    "pong",
                    json!({"committed_handover_id": id, "audio_share_policy":st.audio_share.policy_only(st.max_members)}),
                ))
                .is_err()
        {
            return;
        }
        let pending = st.pending_handover.as_mut().unwrap();
        pending.ready = Some(invite);
        pending.deadline = Instant::now() + TIMEOUT;
        drop(st);
        if !receipt {
            self.finish_handover(sender, &id, app).await;
        }
    }

    pub async fn finish_handover<R: Runtime>(
        self: &Arc<Self>,
        sender: &str,
        id: &str,
        app: Option<&AppHandle<R>>,
    ) {
        let mut st = self.state.write().await;
        let Some(p) = &mut st.pending_handover else {
            return;
        };
        if p.target != sender || p.id != id || Instant::now() >= p.deadline {
            return;
        }
        let Some(invite) = p.ready.take() else { return };
        let stay = p.stay;
        let owner = p.session.clone();
        let recipients: Vec<_> = st
            .peers
            .iter()
            .filter(|(pid, _)| pid.as_str() != sender)
            .map(|(_, p)| p.tx.clone())
            .collect();
        st.pending_handover = None;
        st.transferring = true;
        drop(st);
        let msg = SignalEnvelope::new("handover_invite", json!(invite));
        for tx in recipients {
            let _ = tx.send(msg.clone());
        }
        let host = self.clone();
        let app = app.cloned();
        let mut stop = self.shutdown_tx.subscribe();
        tokio::spawn(async move {
            tokio::select! { _ = stop.changed() => return, _ = tokio::time::sleep(Duration::from_millis(250)) => {} }
            host.shutdown().await;
            let Some(owner) = owner.upgrade() else { return };
            let mut session = owner.lock().await;
            if !matches!(&*session, ActiveSession::Host(current) if Arc::ptr_eq(current, &host)) {
                return;
            }
            *session = ActiveSession::Idle;
            drop(session);
            if let Some(app) = app {
                HandoverEvent::Migrating {
                    invite,
                    stay_as_peer: stay,
                    from_host_instance_id: host.host_instance_id.clone(),
                }
                .emit(&app);
            }
        });
    }
}

impl RoomManager {
    pub async fn reject_handover(&self, id: String, reason: Option<String>) -> Result<(), String> {
        let ActiveSession::Peer(peer) = self.active_session().await else {
            return Err("No pending request".into());
        };
        peer.take_request(&id)?;
        peer.send_envelope(SignalEnvelope::new(
            "handover_reject",
            json!({"handover_id":id,"reason":reason.unwrap_or_else(||"Transfer declined".into())}),
        ))
    }

    pub async fn accept_handover<R: Runtime>(
        &self,
        app: AppHandle<R>,
        id: String,
        bind_ip: String,
        port: u16,
        cert_mode: CertMode,
        mode: ChannelMode,
        channel_id: String,
        max_members: usize,
        nickname: String,
        password: Option<String>,
        strict: bool,
    ) -> Result<super::RoomStateSnapshot, String> {
        let (peer, request, epoch) = {
            let session = self.session.lock().await;
            let ActiveSession::Peer(peer) = &*session else { return Err("No pending request".into()); };
            let request = peer.take_request(&id)?;
            (peer.clone(), request, self.advance_epoch())
        };
        let mut cancelled = epoch.clone();
        let promotion: Result<super::RoomStateSnapshot, String> = async {
            let prepare = async {
                if channel_id != request.channel_id || mode != request.mode || max_members != request.max_members {
                    return Err("Room parameters changed".into());
                }
                let (name, show_member_count, channel_picture) = {
                    let snap = peer.state.read().await;
                    (snap.channel_name.clone(), Some(snap.show_member_count), snap.channel_avatar_hash.clone())
                };
                if mode == ChannelMode::Persistent {
                    peer.prepare_channel_picture(self.storage.clone(), channel_id.clone(), channel_picture).await?;
                }
                let channel = super::host::HostChannel { id: Some(channel_id), name, promoting: true, show_member_count, audio_share: request.audio_share_policy };
                super::host::prepare_host_runtime(app.clone(), self.storage.clone(), bind_ip, port, cert_mode,
                    mode, max_members, nickname, password, strict, channel).await
            };
            let (host, _) = tokio::select! {
                biased;
                _ = cancelled.changed() => return Err("Room changed".into()),
                result = prepare => result?,
            };
            let confirm = async {
                if peer.state.read().await.fingerprint.as_ref() == Some(&host.fingerprint) { return Err("The new host needs a different TLS identity".into()); }
                let mut receipt = peer.committed.subscribe();
                peer.send_envelope(SignalEnvelope::new("handover_ready",json!({"handover_id":id,"invite_code":host.invite_code,
                    "activation_receipt":request.activation_receipt, "new_host_instance_id":host.host_instance_id,"password_required":host.auth.is_password_protected()})))?;
                if request.activation_receipt {
                    let policy = tokio::time::timeout(TIMEOUT, receipt.wait_for(|(committed, _)| committed == &id)).await
                        .map_err(|_| "Transfer confirmation timed out")?.map_err(|_| "Host disconnected")?.1.clone();
                    if let Some(policy) = policy {
                        let mut state = host.state.write().await;
                        state.audio_share = policy.policy_only(state.max_members);
                    }
                } else {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                // Queueing is synchronous. Ownership and the receipt share one commit point.
                let flushed = {
                    let mut session = self.session.lock().await;
                    if epoch.has_changed().unwrap_or(true) ||
                        !matches!(&*session, ActiveSession::Peer(old) if Arc::ptr_eq(old, &peer)) {
                        return Err("Room changed".into());
                    }
                    let flushed = if request.activation_receipt {
                        Some(peer.queue_activation(&id, epoch.clone())?)
                    } else { None };
                    *session = ActiveSession::Host(host.clone());
                    flushed
                };
                if let Some(mut flushed) = flushed {
                    tokio::time::timeout(Duration::from_secs(2), flushed.wait_for(|value| value == &id)).await
                        .map_err(|_| "Unable to flush transfer confirmation")?.map_err(|_| "Host disconnected")?;
                }
                Ok(())
            };
            let result = tokio::select! {
                biased;
                _ = cancelled.changed() => Err("Room changed".into()),
                result = confirm => result,
            };
            if let Err(reason) = result {
                let superseded = {
                    let mut session = self.session.lock().await;
                    let superseded = epoch.has_changed().unwrap_or(true);
                    if !superseded && matches!(&*session, ActiveSession::Host(current) if Arc::ptr_eq(current, &host)) {
                        *session = ActiveSession::Peer(peer.clone());
                        self.advance_epoch(); // Fence a late write after a flush timeout.
                    }
                    superseded
                };
                if superseded { peer.shutdown().await; }
                host.shutdown().await;
                return Err(reason);
            }
            peer.shutdown().await;
            let snapshot = host.snapshot().await;
            let session = self.session.lock().await;
            if !matches!(&*session, ActiveSession::Host(current) if Arc::ptr_eq(current, &host)) {
                return Err("Room changed during transfer".into());
            }
            super::emit_state(&app,&snapshot);
            host.activated.send_replace(true);
            HandoverEvent::Completed { handover_id: id.clone() }.emit(&app);
            Ok(snapshot)
        }.await;
        if let Err(ref reason) = promotion {
            if epoch.has_changed().unwrap_or(true) && !matches!(self.active_session().await, ActiveSession::Peer(current) if Arc::ptr_eq(&current, &peer)) { return promotion; }
            let _ = peer.send_envelope(SignalEnvelope::new(
                "handover_reject",
                json!({"handover_id":id,"reason":"Unable to start or confirm the new host"}),
            ));
            HandoverEvent::Failed {
                handover_id: id,
                reason: reason.clone(),
            }
            .emit(&app);
        }
        promotion
    }
}

#[cfg(test)]
#[path = "handover_tests.rs"]
mod tests;
