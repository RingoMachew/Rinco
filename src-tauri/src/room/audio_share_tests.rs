use super::super::{
    client::{join_room_runtime, PeerRuntime},
    host::start_host_runtime,
    test_store,
};
use super::*;
use crate::{security::CertMode, storage::ChannelMode};
use std::{sync::Arc, time::Duration};
use tauri::{
    test::{mock_app, MockRuntime},
    Listener,
};
use tokio::sync::mpsc;

fn notices(app: &AppHandle<MockRuntime>) -> mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = mpsc::unbounded_channel();
    for name in ["room://audio-share-error", "room://audio-share-revoked"] {
        let tx = tx.clone();
        app.listen(name, move |e| {
            tx.send(serde_json::from_str(e.payload()).unwrap()).unwrap();
        });
    }
    rx
}

async fn wait_count(peer: &Arc<PeerRuntime>, expected: usize) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if peer.state.read().await.audio_share.active_sharers.len() == expected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

async fn expect_notice(
    rx: &mut mpsc::UnboundedReceiver<Value>,
    key: &str,
    value: &str,
    peer: &PeerRuntime,
) {
    let notice = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(notice[key], value);
    assert_eq!(notice["peer_id"], peer.local_peer_id());
}

#[tokio::test]
async fn authenticated_share_slots_revocations_and_disconnect_over_pinned_tls() {
    let apps = [mock_app(), mock_app(), mock_app()];
    let app = apps[0].handle();
    let (host, _) = start_host_runtime(
        app.clone(),
        test_store(app),
        "127.0.0.1".into(),
        0,
        CertMode::Ephemeral,
        ChannelMode::Persistent,
        4,
        "Host".into(),
        None,
        true,
        Default::default(),
    )
    .await
    .unwrap();
    let (a, _) = join_room_runtime(
        apps[1].handle().clone(),
        host.invite_code.clone(),
        "A".into(),
        None,
    )
    .await
    .unwrap();
    let (b, _) = join_room_runtime(
        apps[2].handle().clone(),
        host.invite_code.clone(),
        "B".into(),
        None,
    )
    .await
    .unwrap();
    let mut a_notices = notices(apps[1].handle());
    let mut b_notices = notices(apps[2].handle());
    let start = |peer: &PeerRuntime| {
        peer.send_envelope(SignalEnvelope::new(
            "audio_share_start",
            json!({"peer_id":"spoof", "source":"app", "title":format!("\n{}", "🎮".repeat(55))}),
        ))
        .unwrap()
    };
    let generation = host.snapshot().await.generation;
    start(&a);
    wait_count(&b, 1).await;
    let sharer = b.state.read().await.audio_share.active_sharers[0].clone();
    assert_eq!(sharer.peer_id, a.local_peer_id());
    assert_eq!(sharer.title, "🎮".repeat(48));
    start(&b);
    expect_notice(&mut b_notices, "code", "share_limit_reached", &b).await;
    host.manage_share(app, Management::Policy(true, 2))
        .await
        .unwrap();
    start(&b);
    wait_count(&a, 2).await;
    host.manage_share(app, Management::Policy(true, 1))
        .await
        .unwrap();
    expect_notice(&mut b_notices, "reason", "limit_reduced", &b).await;
    host.manage_share(app, Management::Policy(false, 10))
        .await
        .unwrap();
    expect_notice(&mut a_notices, "reason", "host_only", &a).await;
    start(&a);
    expect_notice(&mut a_notices, "code", "share_host_only", &a).await;
    host.manage_share(app, Management::Policy(true, 10))
        .await
        .unwrap();
    start(&a);
    wait_count(&b, 1).await;
    host.manage_share(app, Management::Block(a.local_peer_id(), true))
        .await
        .unwrap();
    expect_notice(&mut a_notices, "reason", "blocked", &a).await;
    start(&a);
    expect_notice(&mut a_notices, "code", "share_blocked", &a).await;
    start(&b);
    wait_count(&b, 1).await;
    host.manage_share(app, Management::Stop(b.local_peer_id()))
        .await
        .unwrap();
    expect_notice(&mut b_notices, "reason", "host_stopped", &b).await;
    host.manage_share(app, Management::Block(host.local_peer_id.clone(), true))
        .await
        .unwrap_err();
    assert_eq!(host.snapshot().await.generation, generation);
    start(&b);
    wait_count(&a, 1).await;
    a.shutdown().await;
    b.shutdown().await;
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let state = host.snapshot().await;
            if state.peers.len() == 1 {
                assert!(
                    state.audio_share.active_sharers.is_empty()
                        && state.audio_share.blocked_peer_ids.is_empty()
                );
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    host.shutdown().await;
}

#[test]
fn admission_order_survives_updates_and_host_has_priority() {
    let mut share = AudioShareState {
        max_concurrent: 3,
        ..Default::default()
    };
    for id in ["z", "a", "host", "z"] {
        share.start(id, "host", &json!({"source":"file"})).unwrap();
    }
    assert_eq!(share.snapshot().active_sharers[0].peer_id, "a");
    assert_eq!(
        share.set_policy("host", true, 2),
        vec![("a".into(), "limit_reduced")]
    );
    assert_eq!(
        share.set_policy("host", true, 1),
        vec![("z".into(), "limit_reduced")]
    );
    assert_eq!(
        share.start("a", "host", &json!({"source":"other"})),
        Err("invalid_share_request")
    );
}
