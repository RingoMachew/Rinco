use super::{
    chat::{clean, Draft},
    host::HostRuntime,
    ChatAttachmentMeta, SignalEnvelope,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Runtime};
use uuid::Uuid;

pub(super) const CHUNK: usize = 64 * 1024;
const BUDGET: usize = 64 * 1024 * 1024;
const WINDOW: Duration = Duration::from_secs(30);
pub(super) const INVALID: &str = "attachment_invalid";
pub(super) const EXPIRED: &str = "attachment_expired";
pub(super) const BUSY: &str = "attachment_busy";
pub(super) const CAP: &str = "room_chat_files_v1";

pub(crate) fn check_size(kind: &str, size: usize) -> Result<(), String> {
    match kind {
        "image" if size > 4 * 1024 * 1024 => Err("attachment_image_large".into()),
        "file" if size > 16 * 1024 * 1024 => Err("attachment_file_large".into()),
        "file" => Ok(()),
        "image" if size > 0 => Ok(()),
        _ => Err(INVALID.into()),
    }
}

pub(super) fn chunks(size: usize) -> usize {
    size.div_ceil(CHUNK).max(1)
}
pub(super) fn chunk_size(size: usize, index: usize) -> Result<usize, String> {
    if index >= chunks(size) {
        return Err(INVALID.into());
    }
    Ok((size - index * CHUNK).min(CHUNK))
}

fn image_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else {
        None
    }
}

pub(super) fn safe_name(raw: &str) -> String {
    let name: String = raw
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    let name = name.replace("..", "");
    let name: String = name.trim().chars().take(120).collect();
    if name.is_empty() {
        "file".into()
    } else {
        name
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Init {
    pub upload_id: String,
    pub kind: String,
    pub name: String,
    pub size: usize,
    pub sha256: String,
    pub total_chunks: usize,
    #[serde(flatten)]
    pub draft: Draft,
}

impl Init {
    fn sanitized(mut self) -> Result<Self, String> {
        check_size(&self.kind, self.size)?;
        if Uuid::parse_str(&self.upload_id).is_err()
            || self.total_chunks != chunks(self.size)
            || self.sha256.len() != 64
            || !self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(INVALID.into());
        }
        self.name = safe_name(&self.name);
        self.draft.text = match clean(&self.draft.text) {
            Err(e) if e == "chat_empty" => String::new(),
            other => other?,
        };
        Ok(self)
    }
}

struct Upload {
    init: Init,
    bytes: Option<Vec<u8>>,
    next: usize,
    touched: Instant,
}

#[derive(Default)]
pub struct HostAttachmentCache {
    stored: VecDeque<(ChatAttachmentMeta, Arc<Vec<u8>>)>,
    uploads: HashMap<String, Upload>,
    starts: HashMap<String, VecDeque<Instant>>,
}

impl HostAttachmentCache {
    pub(super) fn expire(&mut self) {
        self.uploads
            .retain(|_, u| u.bytes.is_none() || u.touched.elapsed() < WINDOW);
        self.starts.retain(|_, times| {
            times.retain(|t| t.elapsed() < WINDOW);
            !times.is_empty()
        });
    }

    pub(super) fn forget(&mut self, peer: &str) {
        self.discard_partial(peer);
        self.starts.remove(peer);
    }

    fn discard_partial(&mut self, peer: &str) {
        // Verification owns the buffer outside the lock; keep its reservation until completion.
        if self.uploads.get(peer).is_some_and(|u| u.bytes.is_some()) {
            self.uploads.remove(peer);
        }
    }

    fn begin(&mut self, peer: &str, init: Init, local: bool) -> Result<(), String> {
        self.expire();
        if self.uploads.get(peer).is_some_and(|upload| upload.bytes.is_none()) {
            return Err(BUSY.into());
        }
        let starts = self.starts.entry(peer.to_owned()).or_default();
        if starts.len() >= 5 {
            return Err("attachment_rate".into());
        }
        self.uploads.remove(peer);
        let reserved = self.uploads.values().map(|u| u.init.size).sum::<usize>() + init.size;
        if reserved > BUDGET {
            return Err(BUSY.into());
        }
        let mut used = reserved + self.stored.iter().map(|(m, _)| m.size).sum::<usize>();
        while used > BUDGET {
            used -= self.stored.pop_front().unwrap().0.size;
        }
        starts.push_back(Instant::now());
        let bytes = (!local).then(|| Vec::with_capacity(init.size));
        self.uploads.insert(
            peer.to_owned(),
            Upload {
                init,
                bytes,
                next: 0,
                touched: Instant::now(),
            },
        );
        Ok(())
    }

    fn append(
        &mut self,
        peer: &str,
        id: &str,
        index: usize,
        data: &[u8],
    ) -> Result<Option<(Init, Vec<u8>)>, String> {
        let u = self.uploads.get_mut(peer).ok_or(EXPIRED)?;
        if u.init.upload_id != id
            || u.next != index
            || u.touched.elapsed() >= WINDOW
            || data.len() != chunk_size(u.init.size, index)?
        {
            return Err(INVALID.into());
        }
        u.bytes.as_mut().ok_or(BUSY)?.extend_from_slice(data);
        u.touched = Instant::now();
        u.next += 1;
        Ok(if u.next == u.init.total_chunks {
            Some((u.init.clone(), u.bytes.take().unwrap()))
        } else {
            None
        })
    }

    fn insert(&mut self, meta: ChatAttachmentMeta, bytes: Vec<u8>) {
        if self.stored.len() == 32 {
            self.stored.pop_front();
        }
        self.stored.push_back((meta, Arc::new(bytes)));
    }

    pub(super) fn read(&self, id: &str, index: usize) -> Result<(usize, Vec<u8>), String> {
        let (meta, bytes) = self
            .stored
            .iter()
            .find(|(m, _)| m.id == id)
            .ok_or(EXPIRED)?;
        let len = chunk_size(meta.size, index)?;
        Ok((
            chunks(meta.size),
            bytes[index * CHUNK..index * CHUNK + len].to_vec(),
        ))
    }
}

pub(super) fn verify(
    kind: &str,
    size: usize,
    hash: &str,
    bytes: &[u8],
) -> Result<&'static str, String> {
    check_size(kind, size)?;
    if size != bytes.len() || hex::encode(Sha256::digest(bytes)) != hash {
        return Err(INVALID.into());
    }
    match kind {
        "image" => image_type(bytes).ok_or_else(|| "attachment_image_type".into()),
        _ => Ok("application/octet-stream"),
    }
}

// One bounded worker per connection keeps decoding and final verification off the signaling reader.
pub(super) fn file_worker<R: Runtime>(
    host: Arc<HostRuntime>,
    app: Option<AppHandle<R>>,
    replies: tokio::sync::mpsc::Sender<SignalEnvelope>,
) -> (tokio::sync::mpsc::Sender<(String, SignalEnvelope)>, tokio::task::JoinHandle<()>) {
    let (tx, mut requests) = tokio::sync::mpsc::channel::<(String, SignalEnvelope)>(4);
    let worker = tokio::spawn(async move {
        while let Some((peer, env)) = requests.recv().await {
            let Ok(slot) = replies.reserve().await else {
                break;
            };
            slot.send(host.file_request(app.as_ref(), &peer, env).await);
        }
    });
    (tx, worker)
}

impl HostRuntime {
    async fn finish_file<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        peer: &str,
        init: Init,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        let size = init.size;
        let kind = init.kind.clone();
        let hash = init.sha256.clone();
        let checked = tokio::task::spawn_blocking(move || {
            verify(&kind, size, &hash, &bytes).map(|mime| (mime, bytes))
        })
        .await;
        let meta = {
            let mut state = self.state.write().await;
            let upload = state.files.uploads.remove(peer).ok_or(EXPIRED)?;
            if upload.init.upload_id != init.upload_id
                || *self.shutdown_tx.borrow()
                || (peer != self.local_peer_id && !state.peers.contains_key(peer))
            {
                return Err(EXPIRED.into());
            }
            let (mime, bytes) = checked.map_err(|_| INVALID)??;
            let meta = ChatAttachmentMeta {
                id: Uuid::new_v4().to_string(),
                kind: init.kind,
                name: init.name,
                mime: mime.into(),
                size,
                sha256: init.sha256,
            };
            state.files.insert(meta.clone(), bytes);
            meta
        };
        self.chat(app, peer, init.draft, Some(meta)).await
    }

    pub(super) async fn local_file<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        init: Init,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        let mut init = init.sanitized()?;
        {
            let mut state = self.state.write().await;
            if *self.shutdown_tx.borrow() {
                return Err(EXPIRED.into());
            }
            init.draft.mentions = super::chat::filter_mentions(init.draft.mentions, &state, &self.local_peer_id, &self.local_peer_id);
            state.files.begin(&self.local_peer_id, init.clone(), true)?;
        }
        self.finish_file(Some(app), &self.local_peer_id, init, bytes)
            .await
    }

    pub(super) async fn file_request<R: Runtime>(
        self: &Arc<Self>,
        app: Option<&AppHandle<R>>,
        peer: &str,
        env: SignalEnvelope,
    ) -> SignalEnvelope {
        let get = env.msg_type == "chat_attach_get";
        let chunk = env.msg_type == "chat_attach_chunk";
        let result: Result<Value, String> = async {
            if env.id.len() > 64 { return Err(INVALID.into()); }
            if !self.state.read().await.peers.get(peer).is_some_and(|p| p.summary.capabilities.iter().any(|c| c == CAP)) {
                return Err("chat_unavailable".into());
            }
            let p = env.payload;
            if get {
                let id = p["attachment_id"].as_str().ok_or(INVALID)?;
                let index = number(&p["chunk_index"])?;
                let (total, bytes) = self.state.read().await.files.read(id, index)?;
                return Ok(json!({"attachment_id":id,"chunk_index":index,"total_chunks":total,"data_base64":STANDARD.encode(bytes)}));
            }
            if env.msg_type == "chat_attach_init" {
                let init: Init = serde_json::from_value(p).map_err(|_| INVALID)?;
                let mut init = init.sanitized()?;
                let ack = json!({"upload_id":init.upload_id});
                let mut state = self.state.write().await;
                if !state.peers.contains_key(peer) || *self.shutdown_tx.borrow() { return Err(EXPIRED.into()); }
                init.draft.mentions = super::chat::filter_mentions(init.draft.mentions, &state, &self.local_peer_id, peer);
                state.files.begin(peer, init, false)?;
                return Ok(ack);
            }
            let id = p["upload_id"].as_str().ok_or(INVALID)?;
            let index = number(&p["index"])?;
            let data = decode(&p["data_base64"])?;
            let completed = self.state.write().await.files.append(peer, id, index, &data)?;
            if let Some((init, bytes)) = completed {
                // Verification owns the reservation until its blocking hash finishes,
                // including when the connection worker is aborted during disconnect.
                let host = self.clone();
                let app = app.cloned();
                let peer = peer.to_owned();
                tokio::spawn(async move { host.finish_file(app.as_ref(), &peer, init, bytes).await })
                    .await.map_err(|_| INVALID)??;
            }
            Ok(json!({"upload_id":id,"index":index}))
        }.await;
        if chunk && result.is_err() {
            self.state.write().await.files.discard_partial(peer);
        }
        let mut payload = result.unwrap_or_else(|e| json!({"error":e}));
        if env.id.len() <= 64 {
            payload["request_id"] = json!(env.id);
        }
        SignalEnvelope::new(
            if get {
                "chat_attach_chunk_data"
            } else {
                "chat_attach_ack"
            },
            payload,
        )
    }
}

pub(super) fn decode(v: &Value) -> Result<Vec<u8>, String> {
    let data = v
        .as_str()
        .filter(|s| s.len() <= CHUNK.div_ceil(3) * 4)
        .ok_or(INVALID)?;
    STANDARD.decode(data).map_err(|_| INVALID.into())
}
fn number(v: &Value) -> Result<usize, String> {
    v.as_u64()
        .and_then(|n| n.try_into().ok())
        .ok_or(INVALID.into())
}

#[cfg(test)]
#[path = "chat_files_tests.rs"]
mod tests;
