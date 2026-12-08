use super::{
    chat::Draft, chat_files::*, client::PeerRuntime, ActiveSession, ChatAttachmentMeta,
    RoomManager, SignalEnvelope,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Mutex, time::Duration};
use tauri::AppHandle;
use tokio::sync::oneshot;

#[derive(Default)]
pub(super) struct PeerTransfers {
    reply: Mutex<Option<(String, oneshot::Sender<Value>)>>,
}

impl PeerTransfers {
    pub(super) fn receive(&self, env: SignalEnvelope) {
        let mut pending = self.reply.lock().unwrap();
        if pending
            .as_ref()
            .is_some_and(|(id, _)| env.payload["request_id"].as_str() == Some(id))
        {
            if let Some((_, tx)) = pending.take() {
                let _ = tx.send(env.payload);
            }
        }
    }
}

impl PeerRuntime {
    async fn exchange(&self, kind: &str, payload: Value) -> Result<Value, String> {
        let env = SignalEnvelope::new(kind, payload);
        let key = env.id.clone();
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = self.files.reply.lock().unwrap();
            if slot.as_ref().is_some_and(|(_, tx)| !tx.is_closed()) {
                return Err(BUSY.into());
            }
            *slot = Some((key.clone(), tx));
        }
        let result = async {
            self.send_envelope(env)?;
            let payload = tokio::time::timeout(Duration::from_secs(10), rx)
                .await
                .map_err(|_| "chat_unconfirmed")?
                .map_err(|_| "chat_unavailable")?;
            if let Some(code) = payload["error"].as_str() {
                return Err(code.into());
            }
            Ok(payload)
        }
        .await;
        let mut slot = self.files.reply.lock().unwrap();
        if slot.as_ref().is_some_and(|(id, _)| id == &key) {
            slot.take();
        }
        result
    }

    pub(super) async fn upload_file(&self, init: Init, bytes: &[u8]) -> Result<(), String> {
        let mut payload = json!(&init);
        payload["mime"] = json!("application/octet-stream");
        let ack = self.exchange("chat_attach_init", payload).await?;
        if ack["upload_id"] != init.upload_id {
            return Err(INVALID.into());
        }
        for index in 0..init.total_chunks {
            let len = chunk_size(init.size, index)?;
            let data = STANDARD.encode(&bytes[index * CHUNK..index * CHUNK + len]);
            let ack = self
                .exchange(
                    "chat_attach_chunk",
                    json!({"index":index,"upload_id":init.upload_id,"data_base64":data}),
                )
                .await?;
            if ack["upload_id"] != init.upload_id || ack["index"].as_u64() != Some(index as u64) {
                return Err(INVALID.into());
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
pub struct AttachmentDraft {
    pub host_instance_id: String,
    pub kind: String,
    pub name: String,
    #[serde(flatten)]
    pub draft: Draft,
}

impl RoomManager {
    async fn file_session(&self, host_id: &str) -> Result<ActiveSession, String> {
        let session = self.active_session().await;
        let valid = match &session {
            ActiveSession::Host(h) => h.host_instance_id == host_id && !*h.shutdown_tx.borrow(),
            ActiveSession::Peer(p) => {
                let s = p.state.read().await;
                s.host_instance_id == host_id
                    && !s.signaling_reconnecting
                    && s.peers
                        .iter()
                        .any(|p| p.role == "host" && p.capabilities.iter().any(|cap| cap == CAP))
            }
            _ => false,
        };
        if valid {
            Ok(session)
        } else {
            Err("chat_unavailable".into())
        }
    }

    pub async fn send_file(
        &self,
        app: &AppHandle,
        draft: AttachmentDraft,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        check_size(&draft.kind, bytes.len())?;
        let mut epoch = self.transition_epoch.subscribe();
        let session = self.file_session(&draft.host_instance_id).await?;
        let (hash, bytes) =
            tokio::task::spawn_blocking(move || (hex::encode(Sha256::digest(&bytes)), bytes))
                .await
                .map_err(|_| INVALID)?;
        let init = Init {
            upload_id: uuid::Uuid::new_v4().to_string(),
            kind: draft.kind,
            name: draft.name,
            size: bytes.len(),
            sha256: hash,
            total_chunks: chunks(bytes.len()),
            draft: draft.draft,
        };
        match session {
            ActiveSession::Host(h) => h.local_file(app, init, bytes).await,
            ActiveSession::Peer(p) => tokio::select! {
                biased;
                _ = epoch.changed() => Err("chat_unavailable".into()),
                result = p.upload_file(init, &bytes) => result,
            },
            _ => Err("chat_unavailable".into()),
        }
    }

    pub async fn fetch_file(
        &self,
        host_id: String,
        meta: ChatAttachmentMeta,
    ) -> Result<Vec<u8>, String> {
        let mut epoch = self.transition_epoch.subscribe();
        let session = self.file_session(&host_id).await?;
        tokio::select! {
            biased;
            _ = epoch.changed() => Err("chat_unavailable".into()),
            result = fetch(&session, &meta) => result,
        }
    }
}

pub(super) async fn fetch(
    session: &ActiveSession,
    meta: &ChatAttachmentMeta,
) -> Result<Vec<u8>, String> {
    check_size(&meta.kind, meta.size)?;
    let total = chunks(meta.size);
    let mut bytes = Vec::with_capacity(meta.size);
    for index in 0..total {
        let (count, data) = match session {
            ActiveSession::Host(h) => h.state.read().await.files.read(&meta.id, index)?,
            ActiveSession::Peer(p) => {
                let reply = p
                    .exchange(
                        "chat_attach_get",
                        json!({"attachment_id":meta.id,"chunk_index":index}),
                    )
                    .await?;
                if reply["attachment_id"] != meta.id
                    || reply["chunk_index"] != index
                    || reply["total_chunks"] != total
                {
                    return Err(INVALID.into());
                }
                (total, decode(&reply["data_base64"])?)
            }
            _ => return Err(EXPIRED.into()),
        };
        if count != total || data.len() != chunk_size(meta.size, index)? {
            return Err(INVALID.into());
        }
        bytes.extend_from_slice(&data);
    }
    let meta = meta.clone();
    tokio::task::spawn_blocking(move || {
        let mime = verify(&meta.kind, meta.size, &meta.sha256, &bytes)?;
        if mime != meta.mime {
            return Err(INVALID.into());
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| INVALID)?
}
