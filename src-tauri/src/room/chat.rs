use super::{client::PeerRuntime, host::HostRuntime, protocol::*};
use serde_json::{json, Value};
use std::{collections::VecDeque, time::{Duration, Instant}};
use tauri::{AppHandle, Runtime};
use tokio::sync::oneshot;

pub(super) fn clean(text: &str) -> Result<String, String> {
    let filtered: String = text.chars().filter(|c| *c == '\n' || !c.is_control()).collect();
    let mut result = String::new();
    let mut blank = false;
    for line in filtered.trim().lines() {
        let empty = line.trim().is_empty();
        if !blank || !empty {
            if !result.is_empty() { result.push('\n'); }
            if !empty { result.push_str(line); }
        }
        blank = empty;
    }
    if result.is_empty() { return Err("chat_empty".into()); }
    if result.chars().count() > 500 { return Err("chat_too_long".into()); }
    Ok(result)
}

#[derive(Default)]
pub struct ChatWindow(VecDeque<Instant>);

impl ChatWindow {
    fn admit(&mut self, now: Instant) -> Result<(), String> {
        while self.0.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(5)) {
            self.0.pop_front();
        }
        if self.0.len() >= 5 { return Err("chat_rate_limited".into()); }
        self.0.push_back(now);
        Ok(())
    }
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct Draft {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub mention_all: bool,
    #[serde(default)]
    pub mentions: Vec<String>,
}

impl From<&str> for Draft {
    fn from(text: &str) -> Self { Self { text: text.into(), ..Default::default() } }
}

pub(super) fn filter_mentions(ids: Vec<String>, state: &super::host::HostState, host: &str, sender: &str) -> Vec<String> {
    let mut mentions = Vec::new();
    for id in ids {
        if id != sender && (id == host || state.peers.contains_key(&id)) && !mentions.contains(&id) {
            mentions.push(id);
            if mentions.len() == 10 { break; }
        }
    }
    mentions
}

impl HostRuntime {
    pub(super) async fn chat<R: Runtime>(&self, app: Option<&AppHandle<R>>, sender: &str, draft: Draft,
        attachment: Option<ChatAttachmentMeta>) -> Result<(), String> {
        let text = match clean(&draft.text) {
            Err(e) if attachment.is_some() && e == "chat_empty" => String::new(),
            result => result?,
        };
        let (nickname, fp, mentions, recipients) = {
            let mut state = self.state.write().await;
            let (nickname, fp) = if sender == self.local_peer_id {
                if attachment.is_none() { state.host_chat_window.admit(Instant::now())?; }
                (state.local_profile.0.clone(), Some(self.device_fp.clone()))
            } else {
                let peer = state.peers.get_mut(sender).filter(|p| p.chat_ready).ok_or("chat_unavailable")?;
                if attachment.is_none() { peer.chat_window.admit(Instant::now())?; }
                (peer.summary.nickname.clone(), peer.summary.device_fp.clone())
            };
            let mentions = filter_mentions(draft.mentions, &state, &self.local_peer_id, sender);
            let recipients = state.peers.values().filter(|p| p.chat_ready && (attachment.is_none() ||
                p.summary.capabilities.iter().any(|c| c == "room_chat_files_v1"))).map(|p| p.tx.clone()).collect::<Vec<_>>();
            (nickname, fp, mentions, recipients)
        };
        let event = ChatMessageEvent {
            id: uuid::Uuid::new_v4().to_string(), ts: chrono::Utc::now().to_rfc3339(),
            host_instance_id: self.host_instance_id.clone(), from_peer_id: sender.to_owned(),
            from_nickname: nickname, from_device_fp: fp, text, mentions, mention_all: draft.mention_all, attachment,
        };
        let envelope = SignalEnvelope::new("chat_msg", json!(&event));
        for tx in recipients {
            if event.attachment.is_some() { tx.send_attachment_notice(envelope.clone()); }
            else { let _ = tx.send(envelope.clone()); }
        }
        if let Some(app) = app { emit_chat_message(app, &event); }
        Ok(())
    }
}

pub(super) type PendingChat = (String, oneshot::Sender<Result<(), String>>);

impl PeerRuntime {
    pub(super) async fn send_chat(&self, mut draft: Draft) -> Result<(), String> {
        draft.text = clean(&draft.text)?;
        let env = SignalEnvelope::new("chat_msg", json!(draft));
        let id = env.id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.chat_reply.lock().unwrap();
            if pending.as_ref().is_some_and(|(_, tx)| !tx.is_closed()) { return Err("chat_pending".into()); }
            *pending = Some((id.clone(), tx));
        }
        let result = match self.send_envelope(env) {
            Ok(()) => tokio::time::timeout(Duration::from_secs(5), rx).await.ok()
                .and_then(Result::ok).unwrap_or_else(|| Err("chat_unconfirmed".into())),
            Err(_) => Err("chat_unavailable".into()),
        };
        let mut pending = self.chat_reply.lock().unwrap();
        if pending.as_ref().is_some_and(|(key, _)| *key == id) { pending.take(); }
        result
    }

    pub(super) fn finish_chat(&self, payload: &Value) {
        let mut pending = self.chat_reply.lock().unwrap();
        if pending.as_ref().is_some_and(|(id, _)| Some(id.as_str()) == payload["request_id"].as_str()) {
            if let Some((_, tx)) = pending.take() {
                let _ = tx.send(match &payload["error"] {
                    Value::Null => Ok(()),
                    Value::String(code) if code == "chat_rate_limited" => Err(code.clone()),
                    _ => Err("chat_unavailable".into()),
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_text_and_per_sender_sliding_window() {
        assert_eq!(clean("  🎮\0\n \n\n\n好  ").unwrap(), "🎮\n\n好");
        assert!(clean(" \n\0 ").is_err());
        assert!(clean(&"🎮".repeat(500)).is_ok());
        assert!(clean(&"🎮".repeat(501)).is_err());
        let now = Instant::now();
        let mut window = ChatWindow::default();
        for _ in 0..5 { window.admit(now).unwrap(); }
        assert_eq!(window.admit(now + Duration::from_millis(4999)).unwrap_err(), "chat_rate_limited");
        window.admit(now + Duration::from_secs(5)).unwrap();
    }
}
