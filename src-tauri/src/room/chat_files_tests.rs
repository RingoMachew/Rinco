use super::*;

#[test]
fn limits_signatures_and_safe_names() {
    for (bytes, mime) in [
        (b"GIF89a".as_slice(), "image/gif"),
        (b"RIFF0000WEBP", "image/webp"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"\x89PNG\r\n\x1a\n", "image/png"),
    ] {
        assert_eq!(
            verify(
                "image",
                bytes.len(),
                &hex::encode(Sha256::digest(bytes)),
                bytes
            )
            .unwrap(),
            mime
        );
    }
    assert!(verify("image", 3, &hex::encode(Sha256::digest(b"bad")), b"bad").is_err());
    assert!(verify("file", 3, &"0".repeat(64), b"bad").is_err());
    assert!(check_size("image", 4 * 1024 * 1024 + 1).is_err());
    assert!(check_size("file", 16 * 1024 * 1024 + 1).is_err());
    assert_eq!(safe_name("../\\..\0"), "file");
    assert_eq!(safe_name(&"🎮".repeat(150)).chars().count(), 120);
}

fn init(size: usize) -> Init {
    Init {
        upload_id: Uuid::new_v4().to_string(),
        kind: "file".into(),
        name: "game.bin".into(),
        size,
        total_chunks: chunks(size),
        sha256: "0".repeat(64),
        draft: Draft::default(),
    }
}

#[test]
fn reservations_timeouts_rate_and_fifo_bound_stored_and_inflight_bytes() {
    let mut cache = HostAttachmentCache::default();
    let seed = |cache: &mut HostAttachmentCache, i: usize, size| {
        // Exercise the same reservation and completion accounting as a local send.
        let peer = format!("sender-{i}");
        cache.begin(&peer, init(size), true).unwrap();
        cache.uploads.remove(&peer);
        cache.insert(
            ChatAttachmentMeta {
                id: i.to_string(),
                kind: "file".into(),
                name: "n".into(),
                mime: "application/octet-stream".into(),
                size,
                sha256: "0".repeat(64),
            },
            vec![0; size],
        );
    };
    for i in 0..33 {
        seed(&mut cache, i, 1);
    }
    assert_eq!(cache.read("0", 0).unwrap_err(), EXPIRED);
    assert!(cache.read("1", 0).is_ok());
    for i in 33..37 {
        seed(&mut cache, i, BUDGET / 4);
    }
    assert_eq!(cache.stored.len(), 4);
    let spec = init(BUDGET / 4);
    cache.begin("live", spec.clone(), false).unwrap();
    assert_eq!(cache.read("33", 0).unwrap_err(), EXPIRED);
    assert!(cache.read("34", 0).is_ok());
    assert!(cache.append("live", &spec.upload_id, 1, &[0]).is_err());
    cache.uploads.get_mut("live").unwrap().touched -= WINDOW;
    cache.expire();
    assert!(!cache.uploads.contains_key("live"));
    for _ in 0..4 {
        cache.begin("live", init(0), true).unwrap();
        cache.uploads.remove("live");
    }
    assert_eq!(
        cache.begin("live", init(1), true).unwrap_err(),
        "attachment_rate"
    );
}

#[test]
fn replacement_uploads_count_toward_limit_and_preserve_verifying_reservations() {
    let mut cache = HostAttachmentCache::default();
    for _ in 0..5 {
        let spec = init(CHUNK + 1);
        cache.begin("peer", spec.clone(), false).unwrap();
        assert!(cache.append("peer", &spec.upload_id, 0, &vec![0; CHUNK]).unwrap().is_none());
    }
    assert_eq!(cache.begin("peer", init(1), false).unwrap_err(), "attachment_rate");
    let spec = init(1);
    cache.begin("other", spec.clone(), false).unwrap();
    assert!(cache.append("other", &spec.upload_id, 0, &[0]).unwrap().is_some());
    assert_eq!(cache.begin("other", init(1), false).unwrap_err(), BUSY);
    cache.discard_partial("other");
    assert!(cache.uploads.contains_key("other"));
}

#[tokio::test]
async fn pinned_wss_attachment_chunks_and_authoritative_mentions() {
    use super::super::{
        chat_transfer::fetch, client::join_room_runtime, host::start_host_runtime, test_store,
        ActiveSession,
    };
    use crate::{security::CertMode, storage::ChannelMode};
    use tauri::{test::mock_app, Listener};
    let apps = [mock_app(), mock_app(), mock_app()];
    let h = apps[0].handle();
    let (host, _) = start_host_runtime(
        h.clone(),
        test_store(h),
        "127.0.0.1".into(),
        0,
        CertMode::Ephemeral,
        ChannelMode::Ephemeral,
        4,
        "Host".into(),
        None,
        true,
        Default::default(),
    )
    .await
    .unwrap();
    let join = |i: usize| {
        join_room_runtime(
            apps[i].handle().clone(),
            host.invite_code.clone(),
            "Friend".into(),
            None,
        )
    };
    let (sender, _) = join(1).await.unwrap();
    let (receiver, _) = join(2).await.unwrap();
    let peer = receiver.local_peer_id();
    let (reply_tx, mut replies) = tokio::sync::mpsc::channel(1);
    reply_tx.send(SignalEnvelope::new("fixture", json!({}))).await.unwrap();
    let (requests, worker) = file_worker(host.clone(), Some(h.clone()), reply_tx);
    for (index, data) in [(0, "!"), (1, "AA=="), (0, "")] {
        let spec = init(1);
        requests.send((peer.clone(), SignalEnvelope::new("chat_attach_init", json!(spec)))).await.unwrap();
        if replies.capacity() == 0 && index == 0 && data == "!" {
            // The worker has dequeued the request while its only reply slot is occupied.
            tokio::time::timeout(Duration::from_secs(2), async {
                while requests.capacity() != 4 { tokio::task::yield_now().await; }
            }).await.unwrap();
            assert_eq!(replies.recv().await.unwrap().msg_type, "fixture");
        }
        let ack = tokio::time::timeout(Duration::from_secs(2), replies.recv()).await.unwrap().unwrap();
        assert_eq!(ack.payload["upload_id"], spec.upload_id);
        let chunk = json!({"upload_id":spec.upload_id,"index":index,"data_base64":data});
        requests.send((peer.clone(), SignalEnvelope::new("chat_attach_chunk", chunk))).await.unwrap();
        let ack = tokio::time::timeout(Duration::from_secs(2), replies.recv()).await.unwrap().unwrap();
        assert_eq!(ack.payload["error"], INVALID);
        assert!(!host.state.read().await.files.uploads.contains_key(&peer));
    }
    drop(requests);
    worker.await.unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    apps[2].listen("room://chat", move |event| {
        let _ = tx.send(event.payload().to_owned());
    });
    let mut bytes: Vec<u8> = (0..CHUNK * 2 + 11).map(|i| (i % 253) as u8).collect();
    bytes[..6].copy_from_slice(b"GIF89a");
    for (kind, size, code) in [
        ("image", 4*1024*1024+1, "attachment_image_large"),
        ("file", 16*1024*1024+1, "attachment_file_large"),
    ] {
        let mut invalid = init(size);
        invalid.kind = kind.into();
        assert_eq!(sender.upload_file(invalid, &[]).await.unwrap_err(), code);
    }
    let mut disguised = init(3);
    disguised.kind = "image".into();
    disguised.sha256 = hex::encode(Sha256::digest(b"bad"));
    assert_eq!(sender.upload_file(disguised, b"bad").await.unwrap_err(), "attachment_image_type");
    let mut spec = init(bytes.len());
    spec.kind = "image".into();
    spec.draft.mention_all = true;
    spec.draft.mentions = vec![
        "invalid".into(),
        sender.local_peer_id(),
        receiver.local_peer_id(),
        receiver.local_peer_id(),
    ];
    assert_eq!(
        sender.upload_file(spec.clone(), &bytes).await.unwrap_err(),
        INVALID
    );
    spec.upload_id = Uuid::new_v4().to_string();
    spec.sha256 = hex::encode(Sha256::digest(&bytes));
    sender.upload_file(spec, &bytes).await.unwrap();
    let event = tokio::time::timeout(Duration::from_secs(4), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(event.len() < 2048 && !event.contains("data_base64"));
    let message: super::super::ChatMessageEvent = serde_json::from_str(&event).unwrap();
    assert_eq!(message.from_peer_id, sender.local_peer_id());
    assert!(message.text.is_empty() && message.mention_all);
    assert_eq!(message.mentions, vec![receiver.local_peer_id()]);
    let mut meta = message.attachment.unwrap();
    assert_eq!(meta.mime, "image/gif");
    let session = ActiveSession::Peer(receiver.clone());
    assert_eq!(fetch(&session, &meta).await.unwrap(), bytes);
    meta.id = Uuid::new_v4().to_string();
    assert_eq!(fetch(&session, &meta).await.unwrap_err(), EXPIRED);
    // Local host sends directly and the receiver still pulls the bytes over pinned WSS.
    let mut local = init(bytes.len());
    local.sha256 = hex::encode(Sha256::digest(&bytes));
    local.draft.text = "host caption".into();
    host.local_file(h, local, bytes.clone()).await.unwrap();
    let event = tokio::time::timeout(Duration::from_secs(4), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let local: super::super::ChatMessageEvent = serde_json::from_str(&event).unwrap();
    assert_eq!(local.text, "host caption");
    assert_eq!(local.from_peer_id, host.local_peer_id);
    assert_eq!(
        fetch(&session, &local.attachment.unwrap()).await.unwrap(),
        bytes
    );
    sender.shutdown().await;
    receiver.shutdown().await;
    host.shutdown().await;
    assert!(host.state.read().await.files.stored.is_empty());
}
