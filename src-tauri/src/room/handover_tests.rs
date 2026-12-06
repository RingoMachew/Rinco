use super::super::{client::join_room_runtime, host::start_host_runtime};
use super::*;
use crate::network::encode_invite;
use serde_json::Value;
use std::path::Path;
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
        Path::new("."),
        "127.0.0.1".into(),
        0,
        CertMode::Ephemeral,
        ChannelMode::Persistent,
        4,
        "A".into(),
        None,
        true,
        None,
    )
    .await
    .unwrap()
    .0
}

#[tokio::test]
async fn three_members_migrate_over_pinned_tls() {
    let a = mock_app();
    let b = mock_app();
    let c = mock_app();
    let mut a_events = events(a.handle());
    let mut b_events = events(b.handle());
    let mut c_events = events(c.handle());
    let old = host(a.handle()).await;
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
    let id = old
        .request_handover(a.handle().clone(), target.local_peer_id(), true)
        .await
        .unwrap();
    assert_eq!(
        next(&mut b_events, "incoming_request").await["handover_id"],
        id
    );
    let manager = RoomManager::new(".".into());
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
    observer.shutdown().await;
    let (migrated, snap) = join_room_runtime(c.handle().clone(), code.into(), "C".into(), None)
        .await
        .unwrap();
    assert_eq!(snap.host_instance_id, migration["new_host_instance_id"]);
    assert_eq!(next(&mut a_events, "migrating").await["stay_as_peer"], true);
    assert!(*old.shutdown_tx.borrow());
    migrated.shutdown().await;
    let ActiveSession::Host(promoted) = manager.active_session().await else {
        panic!("promotion missing")
    };
    promoted.shutdown().await;
}

#[tokio::test]
async fn invalid_responses_decline_and_bind_failure_preserve_original_room() {
    let a = mock_app();
    let b = mock_app();
    let c = mock_app();
    let mut host_events = events(a.handle());
    let mut target_events = events(b.handle());
    let old = host(a.handle()).await;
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
    let manager = RoomManager::new(".".into());
    *manager.session.lock().await = ActiveSession::Peer(target.clone());
    let id = old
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
    let id = old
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
    let (target, _) = join_room_runtime(
        b.handle().clone(),
        old.invite_code.clone(),
        "B".into(),
        None,
    )
    .await
    .unwrap();
    let id = old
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
    for kind in ["handover_req", "handover_ready", "member_report"] {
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
            serde_json::to_string(&SignalEnvelope::new(kind, json!({})))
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
    old.shutdown().await;
}
