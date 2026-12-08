use super::super::{client::join_room_runtime, host::start_host_runtime};
use super::*;
use crate::network::encode_invite;
use serde_json::Value;

use tauri::{
    test::{mock_app, MockRuntime},
    Listener,
};
use tokio::sync::mpsc;

fn events(app: &AppHandle<MockRuntime>) -> mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = mpsc::unbounded_channel();
    app.listen("room://handover", move |e| {
        let _ = tx.send(serde_json::from_str(e.payload()).unwrap());
    });
    rx
}
async fn next(rx: &mut mpsc::UnboundedReceiver<Value>, status: &str) -> Value {
    let event = tokio::time::timeout(Duration::from_secs(18), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event["status"], status);
    event
}

async fn host(app: &AppHandle<MockRuntime>) -> Arc<HostRuntime> {
    start_host_runtime(
        app.clone(),
        super::super::test_store(app),
        "127.0.0.1".into(),
        0,
        CertMode::Ephemeral,
        ChannelMode::Persistent,
        4,
        "A".into(),
        None,
        true,
        Default::default(),
    )
    .await
    .unwrap()
    .0
}

#[tokio::test]
async fn three_members_migrate_over_pinned_tls() {
    transfer_three_members(true).await;
}

#[tokio::test]
async fn leaving_host_is_idle_while_two_members_continue_over_pinned_tls() {
    transfer_three_members(false).await;
}

async fn manage_host(old: &Arc<HostRuntime>) -> RoomManager {
    let manager = RoomManager::new(old.storage.clone());
    *manager.session.lock().await = ActiveSession::Host(old.clone());
    manager
}

fn reconnect_events(app: &AppHandle<MockRuntime>) -> mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = mpsc::unbounded_channel();
    for name in ["room://state", "room://network-alert"] {
        let tx = tx.clone();
        app.listen(name, move |event| {
            let payload: Value = serde_json::from_str(event.payload()).unwrap();
            if payload["signaling_reconnecting"] == true || payload["kind"] == "signaling_reconnecting" {
                tx.send(payload).unwrap();
            }
        });
    }
    rx
}

async fn transfer_three_members(stay: bool) {
    let a = mock_app();
    let b = mock_app();
    let c = mock_app();
    let mut a_events = events(a.handle());
    let mut b_events = events(b.handle());
    let mut c_events = events(c.handle());
    let mut promoted_reconnects = reconnect_events(b.handle());
    let mut observer_reconnects = reconnect_events(c.handle());
    let store = super::super::test_store(a.handle());
    let channel_id = "ch_0123456789abcdef";
    let picture = store.save_channel_avatar(channel_id, "/9j/").unwrap();
    let original = RoomManager::new(store);
    let snap = original.start_host(a.handle().clone(), "127.0.0.1".into(), 0, CertMode::Ephemeral,
        ChannelMode::Persistent, 4, "A".into(), None, true, Some(channel_id.into()), Some(" TEST\n ".into()), Some(false)).await.unwrap();
    assert_eq!(snap.channel_id, channel_id);
    assert_eq!(snap.channel_name.as_deref(), Some("TEST"));
    let ActiveSession::Host(old) = original.active_session().await else { panic!("host missing") };
    let (target, _) = join_room_runtime(
        b.handle().clone(),
        old.invite_code.clone(),
        "B".into(),
        None,
    )
    .await
    .unwrap();
    let (observer, _) = join_room_runtime(
        c.handle().clone(),
        old.invite_code.clone(),
        "C".into(),
        None,
    )
    .await
    .unwrap();
    use super::super::audio_share::Management;
    original.manage_audio_share(a.handle(), Management::Policy(true, 2)).await.unwrap();
    original.manage_audio_share(a.handle(), Management::Block(observer.local_peer_id(), true)).await.unwrap();
    original.request_audio_share(a.handle(), Some(json!({"source":"file"}))).await.unwrap();
    let id = original
        .request_handover(a.handle().clone(), target.local_peer_id(), stay)
        .await
        .unwrap();
    assert_eq!(
        next(&mut b_events, "incoming_request").await["handover_id"],
        id
    );
    let manager = RoomManager::new(super::super::test_store(b.handle()));
    original.manage_audio_share(a.handle(), Management::Policy(false, 3)).await.unwrap();
    *manager.session.lock().await = ActiveSession::Peer(target);
    manager
        .accept_handover(
            b.handle().clone(),
            id,
            "127.0.0.1".into(),
            0,
            CertMode::Ephemeral,
            old.mode,
            old.channel_id.clone(),
            4,
            "B".into(),
            None,
            true,
        )
        .await
        .unwrap();
    next(&mut b_events, "completed").await;
    let migration = next(&mut c_events, "migrating").await;
    let code = migration["invite_code"].as_str().unwrap();
    let decoded = decode_invite(code).unwrap();
    assert_eq!(decoded.channel_id, old.channel_id);
    assert_ne!(decoded.fp, old.fingerprint);
    assert_ne!(migration["new_host_instance_id"], old.host_instance_id);
    let mut wrong_pin = decoded;
    wrong_pin.fp = old.fingerprint.clone();
    assert!(join_room_runtime(
        c.handle().clone(),
        encode_invite(&wrong_pin).unwrap(),
        "C".into(),
        None
    )
    .await
    .is_err());
    assert_eq!(next(&mut a_events, "migrating").await["stay_as_peer"], stay);
    assert!(matches!(original.active_session().await, ActiveSession::Idle));
    assert!(tokio::net::TcpStream::connect(&old.listen_addr).await.is_err());
    // Wait for the old client's socket driver to exit before checking its event history.
    tokio::time::timeout(Duration::from_secs(3), async {
        while observer.send_envelope(SignalEnvelope::new("ping", json!({}))).is_ok() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    assert!(!observer.state.read().await.signaling_reconnecting);
    observer.shutdown().await;
    assert!(promoted_reconnects.try_recv().is_err());
    assert!(observer_reconnects.try_recv().is_err());
    let (migrated, snap) = join_room_runtime(c.handle().clone(), code.into(), "C".into(), None)
        .await
        .unwrap();
    assert_eq!(snap.host_instance_id, migration["new_host_instance_id"]);
    assert!(*old.shutdown_tx.borrow());
    let ActiveSession::Host(promoted) = manager.active_session().await else {
        panic!("promotion missing")
    };
    assert_eq!(promoted.snapshot().await.channel_avatar_hash, Some(picture.hash));
    let share = promoted.snapshot().await.audio_share;
    assert!(!share.allow_all);
    assert_eq!(share.max_concurrent, 3);
    assert!(share.active_sharers.is_empty() && share.blocked_peer_ids.is_empty());
    assert!(!promoted.snapshot().await.show_member_count);
    assert_eq!(promoted.snapshot().await.channel_name.as_deref(), Some("TEST"));
    tokio::time::timeout(Duration::from_secs(3), async {
        while migrated.state.read().await.channel_name.as_deref() != Some("TEST") {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    let peers = promoted.snapshot().await.peers;
    assert_eq!(peers.len(), 2);
    assert!(peers.iter().any(|p| p.role == "host" && p.nickname == "B"));
    assert!(peers.iter().any(|p| p.peer_id == migrated.local_peer_id() && p.nickname == "C"));
    migrated.shutdown().await;
    promoted.shutdown().await;
}

#[tokio::test]
async fn intentional_peer_shutdown_does_not_publish_a_reconnect() {
    let a = mock_app();
    let b = mock_app();
    let mut reconnects = reconnect_events(b.handle());
    let old = host(a.handle()).await;
    let (peer, _) = join_room_runtime(b.handle().clone(), old.invite_code.clone(), "B".into(), None)
        .await.unwrap();
    peer.shutdown().await;
    old.shutdown().await;
    assert!(!peer.state.read().await.signaling_reconnecting);
    assert!(reconnects.try_recv().is_err());
}

#[tokio::test]
async fn invalid_responses_decline_and_bind_failure_preserve_original_room() {
    let a = mock_app();
    let b = mock_app();
    let c = mock_app();
    let mut host_events = events(a.handle());
    let mut target_events = events(b.handle());
    let old = host(a.handle()).await;
    let original = manage_host(&old).await;
    let (target, _) = join_room_runtime(
        b.handle().clone(),
        old.invite_code.clone(),
        "B".into(),
        None,
    )
    .await
    .unwrap();
    let (other, _) = join_room_runtime(
        c.handle().clone(),
        old.invite_code.clone(),
        "C".into(),
        None,
    )
    .await
    .unwrap();
    let manager = RoomManager::new(super::super::test_store(b.handle()));
    *manager.session.lock().await = ActiveSession::Peer(target.clone());
    let id = original
        .request_handover(a.handle().clone(), target.local_peer_id(), false)
        .await
        .unwrap();
    next(&mut target_events, "incoming_request").await;
    let generation = old.snapshot().await.generation;
    let mut candidate = decode_invite(&old.invite_code).unwrap();
    candidate.fp = "ff".repeat(32);
    let mut ready = SignalEnvelope::new(
        "handover_ready",
        json!({"handover_id":id,
        "invite_code":encode_invite(&candidate).unwrap(), "new_host_instance_id":Uuid::new_v4().to_string(), "password_required":false}),
    );
    other.send_envelope(ready.clone()).unwrap();
    ready.payload["handover_id"] = json!("stale");
    target.send_envelope(ready).unwrap();
    // Same-socket profile updates act as FIFO barriers for both responses.
    for (peer, nick) in [(&target, "B2"), (&other, "C2")] {
        peer.send_envelope(SignalEnvelope::new(
            "profile_update",
            json!({"nickname":nick}),
        ))
        .unwrap();
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let snap = old.snapshot().await;
            if ["B2", "C2"]
                .iter()
                .all(|nick| snap.peers.iter().any(|p| p.nickname == *nick))
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(old.state.read().await.pending_handover.is_some());
    manager.reject_handover(id, None).await.unwrap();
    next(&mut host_events, "rejected").await;
    let id = original
        .request_handover(a.handle().clone(), target.local_peer_id(), false)
        .await
        .unwrap();
    next(&mut target_events, "incoming_request").await;
    let occupied = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    assert!(manager
        .accept_handover(
            b.handle().clone(),
            id,
            "127.0.0.1".into(),
            occupied.local_addr().unwrap().port(),
            CertMode::Ephemeral,
            old.mode,
            old.channel_id.clone(),
            4,
            "B".into(),
            None,
            true
        )
        .await
        .is_err());
    next(&mut host_events, "rejected").await;
    assert!(old.state.read().await.pending_handover.is_none());
    assert!(target.state.read().await.active);
    let snap = old.snapshot().await;
    assert_eq!(snap.peers.len(), 3);
    assert_eq!(generation, snap.generation);
    target.shutdown().await;
    other.shutdown().await;
    old.shutdown().await;
}

#[tokio::test]
async fn unanswered_transfer_expires_and_leaves_members_connected() {
    let a = mock_app();
    let b = mock_app();
    let mut host_events = events(a.handle());
    let old = host(a.handle()).await;
    let original = manage_host(&old).await;
    let (target, _) = join_room_runtime(
        b.handle().clone(),
        old.invite_code.clone(),
        "B".into(),
        None,
    )
    .await
    .unwrap();
    let id = original
        .request_handover(a.handle().clone(), target.local_peer_id(), true)
        .await
        .unwrap();
    assert_eq!(next(&mut host_events, "timeout").await["handover_id"], id);
    assert_eq!(old.snapshot().await.peers.len(), 2);
    assert!(old.state.read().await.pending_handover.is_none());
    target.shutdown().await;
    old.shutdown().await;
}

#[tokio::test]
async fn handover_frames_require_a_completed_handshake() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let app = mock_app();
    let old = host(app.handle()).await;
    let tls = tokio_rustls::TlsConnector::from(
        crate::security::build_tls_client_config(&old.fingerprint).unwrap(),
    );
    let observer_app = mock_app();
    let (observer, _) = join_room_runtime(observer_app.handle().clone(), old.invite_code.clone(), "Observer".into(), None).await.unwrap();
    let (chat_tx, mut chat_rx) = mpsc::unbounded_channel();
    for handle in [app.handle(), observer_app.handle()] {
        let tx = chat_tx.clone();
        handle.listen("room://chat", move |_| { let _ = tx.send(()); });
    }
    for kind in ["handover_req", "handover_ready", "member_report", "chat_msg", "avatar_put", "avatar_clear", "avatar_get", "audio_share_start", "audio_share_stop"] {
        let tcp = tokio::net::TcpStream::connect(&old.listen_addr)
            .await
            .unwrap();
        let stream = tls
            .connect("127.0.0.1".try_into().unwrap(), tcp)
            .await
            .unwrap();
        let (mut ws, _) = tokio_tungstenite::client_async("wss://127.0.0.1/ws", stream)
            .await
            .unwrap();
        ws.send(Message::Text(
            serde_json::to_string(&SignalEnvelope::new(kind, json!({"text":"hello"})))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();
        let message = ws.next().await.unwrap().unwrap();
        let reply: SignalEnvelope = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(reply.msg_type, "auth_err");
        assert_eq!(reply.payload["code"], "auth_required");
    }
    assert!(tokio::time::timeout(Duration::from_millis(150), chat_rx.recv()).await.is_err());
    observer.shutdown().await;
    old.shutdown().await;
}

#[tokio::test]
async fn avatar_sync_uses_only_hash_in_snapshots_and_unicasts_verified_data() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    use crate::storage::avatar::Avatar;
    let app = mock_app();
    let other = mock_app();
    let host = host(app.handle()).await;
    let (sender, _) = join_room_runtime(other.handle().clone(), host.invite_code.clone(), "Sender".into(), None).await.unwrap();
    let tls = tokio_rustls::TlsConnector::from(crate::security::build_tls_client_config(&host.fingerprint).unwrap());
    let tcp = tokio::net::TcpStream::connect(&host.listen_addr).await.unwrap();
    let stream = tls.connect("127.0.0.1".try_into().unwrap(), tcp).await.unwrap();
    let (mut ws, _) = tokio_tungstenite::client_async("wss://127.0.0.1/ws", stream).await.unwrap();
    let frame = |kind, payload| Message::Text(serde_json::to_string(&SignalEnvelope::new(kind, payload)).unwrap().into());
    ws.send(frame("auth_hello", json!({"channel_id":host.channel_id}))).await.unwrap();
    let img = Avatar::checked("iVBORw0KGgo=", "image/png", None).unwrap();
    let (tx, mut unexpected) = mpsc::unbounded_channel();
    other.listen("room://avatar", move |_| { let _ = tx.send(()); });
    sender.send_envelope(super::super::avatar::update_envelope(Some(&img))).unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            let text = msg.to_text().unwrap();
            let env: SignalEnvelope = serde_json::from_str(text).unwrap();
            assert_ne!(env.msg_type, "avatar_data");
            if env.msg_type == "room_state" {
                assert!(!text.contains("data_base64") && !text.contains(&img.data_base64));
                if env.payload["peers"].as_array().unwrap().iter().any(|p|
                    p["peer_id"] == sender.local_peer_id() && p["avatar_hash"] == img.hash) { break; }
            }
        }
        ws.send(frame("avatar_get", json!({"hash":img.hash}))).await.unwrap();
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            let env: SignalEnvelope = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if env.msg_type == "avatar_data" {
                assert_eq!(env.payload, json!(&img));
                break;
            }
        }
    }).await.unwrap();
    assert!(tokio::time::timeout(Duration::from_millis(100), unexpected.recv()).await.is_err());
    let picture = host.storage.save_channel_avatar(&host.channel_id, "////").err();
    assert!(picture.is_some());
    let picture = host.storage.save_channel_avatar(&host.channel_id, "/9j/").unwrap();
    let manager = manage_host(&host).await;
    manager.set_show_member_count(app.handle(), false).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            let text = msg.to_text().unwrap();
            let env: SignalEnvelope = serde_json::from_str(text).unwrap();
            if env.msg_type == "room_state" {
                assert!(!text.contains("data_base64") && !text.contains(&picture.data_base64));
                if env.payload["channel_avatar_hash"] == picture.hash && env.payload["show_member_count"] == false { break; }
            }
        }
        ws.send(frame("avatar_get", json!({"hash":picture.hash}))).await.unwrap();
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            let env: SignalEnvelope = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if env.msg_type == "avatar_data" { assert_eq!(env.payload, json!(picture)); break; }
        }
        host.storage.clear_channel_avatar(&host.channel_id).unwrap();
        loop {
            let msg = ws.next().await.unwrap().unwrap();
            let env: SignalEnvelope = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            if env.msg_type == "room_state" && env.payload.get("channel_avatar_hash") == Some(&Value::Null) { break; }
        }
    }).await.unwrap();
    assert!(host.avatar(&picture.hash).await.is_none());
    assert!(tokio::time::timeout(Duration::from_millis(100), unexpected.recv()).await.is_err());
    sender.shutdown().await;
    host.shutdown().await;
}

#[tokio::test]
async fn saved_avatars_follow_membership_and_shared_hash_lifetime() {
    use super::super::client::join_room_with_store;
    let apps = [mock_app(), mock_app()];
    let device = super::super::test_store(apps[1].handle());
    let saved = device.save_avatar("iVBORw0KGgo=").unwrap();
    let host = host(apps[0].handle()).await;
    host.storage.save_avatar(&saved.data_base64).unwrap();
    let (member, _) = join_room_with_store(apps[1].handle().clone(), Some(device.clone()),
        host.invite_code.clone(), "Member".into(), None).await.unwrap();
    async fn wait_for(host: &HostRuntime, hash: &str, count: usize) {
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let snap = host.snapshot().await;
                if snap.peers.iter().filter(|p| p.avatar_hash.as_deref() == Some(hash)).count() == count { break; }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.unwrap();
    }
    wait_for(&host, &saved.hash, 2).await;
    host.storage.clear_avatar().unwrap();
    wait_for(&host, &saved.hash, 1).await;
    assert!(host.avatar(&saved.hash).await.is_some());
    let replacement = device.save_avatar("/9j/").unwrap();
    wait_for(&host, &replacement.hash, 1).await;
    assert!(host.avatar(&saved.hash).await.is_none());
    member.shutdown().await;
    wait_for(&host, &replacement.hash, 0).await;
    assert!(host.avatar(&replacement.hash).await.is_none());
    host.shutdown().await;
}

#[tokio::test]
async fn authenticated_chat_reaches_host_sender_and_other_member() {
    let apps = [mock_app(), mock_app(), mock_app()];
    let mut inboxes = Vec::new();
    for app in &apps {
        let (tx, rx) = mpsc::unbounded_channel();
        app.listen("room://chat", move |e| {
            tx.send(serde_json::from_str::<super::super::ChatMessageEvent>(e.payload()).unwrap()).unwrap();
        });
        inboxes.push(rx);
    }
    let host = host(apps[0].handle()).await;
    let join = |i: usize, name: &str| join_room_runtime(apps[i].handle().clone(), host.invite_code.clone(), name.into(), None);
    let (alice, _) = join(1, "Alice").await.unwrap();
    let (bob, _) = join(2, "Bob").await.unwrap();
    alice.send_envelope(SignalEnvelope::new("chat_msg", json!({"text":" hi ", "from_peer_id":"wrong",
        "from_nickname":"wrong","from_device_fp":"wrong","id":"wrong","ts":"wrong","host_instance_id":"wrong"}))).unwrap();
    let fp = host.snapshot().await.peers.into_iter().find(|p| p.peer_id == alice.local_peer_id()).unwrap().device_fp;
    for sender in ["Alice", "A"] {
        if sender == "A" { host.chat(Some(apps[0].handle()), &host.local_peer_id, "hi".into(), None).await.unwrap(); }
        let mut ids = Vec::new();
        for inbox in &mut inboxes {
            let event = tokio::time::timeout(Duration::from_secs(3), inbox.recv()).await.unwrap().unwrap();
            assert_eq!(event.text, "hi");
            assert_eq!(event.from_nickname, sender);
            assert_eq!(event.host_instance_id, host.host_instance_id);
            assert_eq!(event.from_peer_id, if sender == "Alice" {alice.local_peer_id()} else {host.local_peer_id.clone()});
            assert_eq!(event.from_device_fp, if sender == "Alice" {fp.clone()} else {Some(host.device_fp.clone())});
            assert!(uuid::Uuid::parse_str(&event.id).is_ok());
            assert!(chrono::DateTime::parse_from_rfc3339(&event.ts).is_ok());
            ids.push(event.id);
        }
        assert!(ids.windows(2).all(|pair| pair[0] == pair[1]));
    }
    for _ in 0..4 { alice.send_chat("hello".into()).await.unwrap(); }
    assert_eq!(alice.send_chat("sixth".into()).await.unwrap_err(), "chat_rate_limited");
    bob.send_chat("hello".into()).await.unwrap();
    alice.shutdown().await;
    bob.shutdown().await;
    host.shutdown().await;
}

#[tokio::test]
async fn stopping_during_promotion_discards_the_candidate_listener() {
    let (a, b) = (mock_app(), mock_app());
    let old = host(a.handle()).await;
    let original = manage_host(&old).await;
    let manager = RoomManager::new(super::super::test_store(b.handle()));
    let mut target_events = events(b.handle());
    let member = manager.join_room(b.handle().clone(), old.invite_code.clone(), "B".into(), None).await.unwrap();
    let id = original.request_handover(a.handle().clone(), member.local_peer_id, true).await.unwrap();
    next(&mut target_events, "incoming_request").await;
    // Withhold the old host's receipt to exercise cancellation of a prepared candidate.
    old.state.write().await.pending_handover = None;
    let reservation = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = reservation.local_addr().unwrap();
    drop(reservation);
    let promoting = manager.accept_handover(b.handle().clone(), id, "127.0.0.1".into(),
        addr.port(), CertMode::Ephemeral, old.mode, old.channel_id.clone(), 4, "B".into(), None, true);
    let cancel = async {
        while tokio::net::TcpStream::connect(addr).await.is_err() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        manager.stop_session(b.handle()).await.unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(promoting, cancel)
    }).await.expect("cancellation must not wait for the host receipt timeout");
    assert_eq!(result.unwrap_err(), "Room changed");
    assert!(matches!(manager.active_session().await, ActiveSession::Idle));
    assert!(tokio::net::TcpStream::connect(addr).await.is_err());
    assert!(!old.state.read().await.transferring);
    old.shutdown().await;
}
