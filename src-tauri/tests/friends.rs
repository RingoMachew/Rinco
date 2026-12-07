use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use rinco_lib::{
    room::{
        client::join_room_with_store,
        friends::{add_card, decode_card, encode_card},
        host::{start_host_runtime, HostRuntime},
        SignalEnvelope,
    },
    security::{build_tls_client_config_with_identity, CertMode, DeviceIdentity},
    storage::{ChannelMode, JsonFileStorage, StorageBackend},
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{
    test::{mock_app, MockRuntime},
    AppHandle, Listener,
};
use tokio::{net::TcpStream, sync::mpsc};
use tokio_tungstenite::tungstenite::Message;

struct Device {
    dir: PathBuf,
    store: Arc<JsonFileStorage>,
}
impl Device {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("rinco-friends-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(JsonFileStorage::new(&dir).unwrap());
        Self { dir, store }
    }
}
impl Drop for Device {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn signed_cards_bind_version_nickname_and_device_and_reject_self() {
    let a = Device::new();
    let b = Device::new();
    let id = a.store.device_identity().unwrap();
    let code = encode_card(&id, " Alice ").unwrap();
    assert_eq!(
        decode_card(&code).unwrap(),
        (id.fingerprint_sha256.clone(), "Alice".into())
    );
    assert!(add_card(&a.store, &code).is_err());
    assert_eq!(
        add_card(&b.store, &code).unwrap().device_fp,
        id.fingerprint_sha256
    );
    let data: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(&code[5..]).unwrap()).unwrap();
    for (field, value) in [
        ("v", json!(2)),
        ("fp", json!("01".repeat(32))),
        ("nick", json!("Eve")),
        ("cert", json!("")),
        ("signature", json!("AA")),
    ] {
        let mut edited = data.clone();
        edited[field] = value;
        let altered = format!(
            "rncf:{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&edited).unwrap())
        );
        assert!(decode_card(&altered).is_err(), "{field}");
    }
    assert!(decode_card(&"x".repeat(8193)).is_err());
    assert!(decode_card("rncf:!").is_err());
}

#[test]
fn directory_atomic_updates_filter_invalid_records_and_preserve_preferences() {
    let d = Device::new();
    std::fs::write(d.dir.join("stage0_state.json"),r#"{"settings":{"preferred_interface_ip":null,"input_device_id":null,"output_device_id":null,"mute_shortcut":"M","cert_mode":"persistent_device"}}"#).unwrap();
    assert!(
        !d.store
            .load_settings()
            .unwrap()
            .allow_friends_password_bypass
    );
    let fp = "ab".repeat(32);
    d.store.upsert_friend(&fp, "Alice").unwrap();
    let file = d.dir.join("friends.json");
    let row: Value = serde_json::from_slice::<Vec<Value>>(&std::fs::read(&file).unwrap())
        .unwrap()
        .remove(0);
    let mut bad = row.clone();
    bad["device_fp"] = json!("fake");
    std::fs::write(&file, serde_json::to_vec(&json!([bad, row, row])).unwrap()).unwrap();
    assert_eq!(d.store.load_friends().unwrap().len(), 1);
    let edited = d
        .store
        .update_friend(&fp, Some("友".repeat(40)), Some(3.0))
        .unwrap();
    assert_eq!(edited.preferred_volume, 2.0);
    assert_eq!(edited.note.chars().count(), 32);
    assert_eq!(d.store.upsert_friend(&fp, "Al").unwrap().note, edited.note);
    std::thread::scope(|scope| {
        for i in 0..12 {
            let store = &d.store;
            scope.spawn(move || {
                store.upsert_friend(&format!("{i:064x}"), "member").unwrap();
            });
            scope.spawn(|| {
                d.store.load_friends().unwrap();
            });
        }
    });
    assert_eq!(
        JsonFileStorage::new(&d.dir)
            .unwrap()
            .load_friends()
            .unwrap()
            .len(),
        13
    );
    d.store.remove_friend(&fp).unwrap();
    assert!(!d
        .store
        .load_friends()
        .unwrap()
        .iter()
        .any(|r| r.device_fp == fp));
}

async fn host(
    app: &AppHandle<MockRuntime>,
    device: &Device,
    password: Option<&str>,
) -> Arc<HostRuntime> {
    start_host_runtime(
        app.clone(),
        device.store.clone(),
        "127.0.0.1".into(),
        0,
        CertMode::Ephemeral,
        ChannelMode::Ephemeral,
        5,
        "Host".into(),
        password.map(str::to_owned),
        true,
        Default::default(),
    )
    .await
    .unwrap()
    .0
}

async fn admission(
    h: &HostRuntime,
    identity: Option<&DeviceIdentity>,
    password: Option<&str>,
) -> SignalEnvelope {
    let cfg = build_tls_client_config_with_identity(&h.fingerprint, identity).unwrap();
    let tcp = TcpStream::connect(&h.listen_addr).await.unwrap();
    let tls = tokio_rustls::TlsConnector::from(cfg)
        .connect("localhost".try_into().unwrap(), tcp)
        .await
        .unwrap();
    assert_eq!(
        tls.get_ref().1.protocol_version(),
        Some(rustls::ProtocolVersion::TLSv1_3)
    );
    let (mut socket, _) = tokio_tungstenite::client_async("wss://localhost/ws", tls)
        .await
        .unwrap();
    let hello = SignalEnvelope::new(
        "auth_hello",
        json!({"channel_id":h.channel_id,"nickname":"Tester","password":password}),
    );
    socket
        .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
        .await
        .unwrap();
    let frame = socket.next().await.unwrap().unwrap();
    let env: SignalEnvelope = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    if env.msg_type == "auth_ok" {
        let id = env.payload["member_session_id"].as_str().unwrap();
        let snap = h.snapshot().await;
        let peer = snap.peers.iter().find(|p| p.peer_id == id).unwrap();
        assert_eq!(
            peer.device_fp.as_deref(),
            identity.map(|i| i.fingerprint_sha256.as_str())
        );
    } else {
        assert_eq!(env.msg_type, "auth_err");
        assert_eq!(env.payload["code"], "invalid_password");
        assert!(env.payload.get("peers").is_none() && env.payload.get("room_state").is_none());
    }
    socket.close(None).await.unwrap();
    env
}

#[tokio::test]
async fn tls13_optional_identity_and_live_password_exemption() {
    let a = Device::new();
    let b = Device::new();
    let c = Device::new();
    let app = mock_app();
    let h = host(app.handle(), &a, Some("room-secret")).await;
    let friend = b.store.device_identity().unwrap();
    let outsider = c.store.device_identity().unwrap();
    assert_ne!(h.device_fp, h.fingerprint);
    assert_eq!(
        h.snapshot().await.peers[0].device_fp.as_ref(),
        Some(&h.device_fp)
    );
    a.store
        .upsert_friend(&friend.fingerprint_sha256, "B")
        .unwrap();
    a.store.set_friends_bypass(true).unwrap();
    assert_eq!(
        admission(&h, Some(&outsider), None).await.msg_type,
        "auth_err"
    );
    assert_eq!(admission(&h, None, None).await.msg_type, "auth_err");
    assert_eq!(
        admission(&h, None, Some("room-secret")).await.msg_type,
        "auth_ok"
    );
    assert_eq!(admission(&h, Some(&friend), None).await.msg_type, "auth_ok");
    a.store.set_friends_bypass(false).unwrap();
    assert_eq!(
        admission(&h, Some(&friend), None).await.msg_type,
        "auth_err"
    );
    a.store.set_friends_bypass(true).unwrap();
    assert_eq!(admission(&h, Some(&friend), None).await.msg_type, "auth_ok");
    a.store.remove_friend(&friend.fingerprint_sha256).unwrap();
    assert_eq!(
        admission(&h, Some(&friend), None).await.msg_type,
        "auth_err"
    );
    a.store.upsert_friend(&friend.fingerprint_sha256, "B").unwrap();
    assert_eq!(admission(&h, Some(&friend), None).await.msg_type, "auth_ok");
    h.shutdown().await;
}

fn events(app: &AppHandle<MockRuntime>) -> mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = mpsc::unbounded_channel();
    for name in ["room://friend-request", "room://friend-response"] {
        let tx = tx.clone();
        app.listen(name, move |e| {
            let _ = tx.send(serde_json::from_str(e.payload()).unwrap());
        });
    }
    rx
}
async fn next(rx: &mut mpsc::UnboundedReceiver<Value>) -> Value {
    tokio::time::timeout(Duration::from_secs(4), rx.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn requests_and_consent_use_authoritative_identities_and_persist_at_both_endpoints() {
    let a = Device::new();
    let b = Device::new();
    let c = Device::new();
    let (ha, ba, ca) = (mock_app(), mock_app(), mock_app());
    let (mut ah, mut bh, mut ch) = (
        events(ha.handle()),
        events(ba.handle()),
        events(ca.handle()),
    );
    let h = host(ha.handle(), &a, None).await;
    let (p, _) = join_room_with_store(
        ba.handle().clone(),
        Some(b.store.clone()),
        h.invite_code.clone(),
        "Bee".into(),
        None,
    )
    .await
    .unwrap();
    let (q, _) = join_room_with_store(
        ca.handle().clone(),
        Some(c.store.clone()),
        h.invite_code.clone(),
        "Cee".into(),
        None,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while p.state.read().await.peers.len() != 3 || q.state.read().await.peers.len() != 3 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let request = SignalEnvelope::new(
        "friend_req",
        json!({"to":q.local_peer_id(),"from":"ignored","from_device_fp":"ignored","from_nickname":"ignored"}),
    );
    let id = request.id.clone();
    p.send_friend(request).await.unwrap();
    let req = next(&mut ch).await;
    assert_eq!(req["from"], p.local_peer_id());
    assert_eq!(req["from_nickname"], "Bee");
    assert_eq!(
        req["from_device_fp"],
        b.store.device_identity().unwrap().fingerprint_sha256
    );
    assert!(b.store.load_friends().unwrap().is_empty());
    q.send_friend(SignalEnvelope::new(
        "friend_resp",
        json!({"request_id":id,"to":p.local_peer_id(),"accepted":true,"from_device_fp":"ignored"}),
    ))
    .await
    .unwrap();
    assert_eq!(
        next(&mut bh).await["from_device_fp"],
        c.store.device_identity().unwrap().fingerprint_sha256
    );
    assert_eq!(next(&mut ch).await["accepted"], true);
    assert_eq!(b.store.load_friends().unwrap()[0].nickname, "Cee");
    assert_eq!(c.store.load_friends().unwrap()[0].nickname, "Bee");

    let req = SignalEnvelope::new("friend_req", json!({"to":h.local_peer_id}));
    q.send_friend(req).await.unwrap();
    let arrived = next(&mut ah).await;
    let response = SignalEnvelope::new(
        "friend_resp",
        json!({"to":q.local_peer_id(),"request_id":arrived["request_id"],"accepted":true}),
    );
    h.route_friend(ha.handle(), &h.local_peer_id, &response)
        .await
        .unwrap();
    assert_eq!(next(&mut ch).await["from_device_fp"], h.device_fp);
    assert_eq!(next(&mut ah).await["from_nickname"], "Cee");
    assert_eq!(a.store.load_friends().unwrap().len(), 1);
    assert_eq!(c.store.load_friends().unwrap().len(), 2);
    p.shutdown().await;
    q.shutdown().await;
    h.shutdown().await;
}
