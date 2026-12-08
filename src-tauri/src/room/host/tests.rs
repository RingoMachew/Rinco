use super::*;

fn make_test_host() -> Arc<HostRuntime> {
    let (shutdown_tx, _) = watch::channel(false);
    Arc::new(HostRuntime {
        channel_name: None,
        storage: Arc::new(JsonFileStorage::new(Path::new(".")).unwrap()),
        device_fp: "00".repeat(32),
        report_secret: None,
        activated: watch::channel(true).0,
        channel_id: "ch_0123456789abcdef".to_string(),
        host_instance_id: "inst-test".to_string(),
        local_peer_id: "host-0001".to_string(),
        mode: ChannelMode::Ephemeral,
        invite_code: "lv2:test".to_string(),
        fingerprint: "a".repeat(64),
        listen_addr: "127.0.0.1:40000".to_string(),
        allowed_subnet: None,
        auth: Arc::new(RoomAuthenticator::passwordless()),
        rate_limiter: Arc::new(IpRateLimiter::new()),
        state: RwLock::new(HostState {
            audio_share: Default::default(),
            show_member_count: true,
            avatars: Default::default(),
            files: Default::default(),
            host_chat_window: Default::default(),
            friend_requests: Default::default(),
            pending_handover: None,
            transferring: false,
            max_members: 10,
            local_profile: ("房主-0001".to_string(), false, false),
            mesh_reports: HashMap::new(),
            generation: 1,
            peers: HashMap::new(),
            last_rtt_ms: None,
        }),
        shutdown_tx,
        tasks: Mutex::new(Vec::new()),
    })
}

#[tokio::test]
async fn host_enforces_10_member_limit_and_deterministic_sorting() {
    let host = make_test_host();
    for i in (1..=9).rev() {
        let (tx, _rx) = PeerOutbox::new();
        let res = host
            .try_register_peer(
                format!("peer-{:02}", i),
                None,
                format!("玩家{}", i),
                vec!["voice_mesh_v1".to_string()],
                tx,
                Arc::new(StdMutex::new(Instant::now())),
                None,
            )
            .await;
        assert!(res.is_ok(), "peer {} should succeed", i);
    }

    let (tx10, _rx10) = PeerOutbox::new();
    let rejected = host
        .try_register_peer(
            "peer-10".to_string(),
            None,
            "玩家10".to_string(),
            vec!["voice_mesh_v1".to_string()],
            tx10,
            Arc::new(StdMutex::new(Instant::now())),
            None,
        )
        .await;
    assert!(rejected.is_err());
    assert!(rejected.unwrap_err().to_string().contains("10/10"));

    let snap = host.snapshot().await;
    assert_eq!(snap.peers.len(), 10);
    assert_eq!(snap.peers[0].peer_id, "host-0001");
    for i in 1..=9 {
        assert_eq!(snap.peers[i].peer_id, format!("peer-{:02}", i));
    }
}

#[tokio::test]
async fn host_set_max_members_rejects_below_online_count() {
    let host = make_test_host();
    for i in 1..=3 {
        let (tx, _rx) = PeerOutbox::new();
        host.try_register_peer(
            format!("peer-{:02}", i),
            None,
            "".to_string(),
            vec!["voice_mesh_v1".to_string()],
            tx,
            Arc::new(StdMutex::new(Instant::now())),
            None,
        )
        .await
        .unwrap();
    }
    let err = host.set_max_members(3).await.expect_err("must reject below 4");
    assert!(err.contains("4"));

    let ok = host.set_max_members(4).await.expect("4 should succeed");
    assert_eq!(ok, 4);
}

#[tokio::test]
async fn concurrent_register_and_set_max_members_preserve_limit_invariant() {
    let host = make_test_host();
    host.set_max_members(4).await.unwrap();

    let mut handles = Vec::new();
    for i in 0..8 {
        let h = host.clone();
        handles.push(tokio::spawn(async move {
            let (tx, _rx) = PeerOutbox::new();
            h.try_register_peer(
                format!("peer-{:02}", i),
                None,
                format!("P{}", i),
                vec!["voice_mesh_v1".to_string()],
                tx,
                Arc::new(StdMutex::new(Instant::now())),
                None,
            )
            .await
        }));
    }

    let mut ok_count = 0;
    for handle in handles {
        if handle.await.unwrap().is_ok() {
            ok_count += 1;
        }
    }
    // max_members = 4 (1 host + 3 remote peers)
    assert_eq!(ok_count, 3);
    let snap = host.snapshot().await;
    assert_eq!(snap.peers.len(), 4);
}

#[tokio::test]
async fn host_overrides_spoofed_from_on_rtc_signal() {
    let host = make_test_host();
    let (tx_a, _rx_a) = PeerOutbox::new();
    let (tx_b, mut rx_b) = PeerOutbox::new();

    host.try_register_peer(
        "peer-a".to_string(),
        None,
        "Alice".to_string(),
        vec!["voice_mesh_v1".to_string()],
        tx_a,
        Arc::new(StdMutex::new(Instant::now())),
        None,
    )
    .await
    .unwrap();
    host.try_register_peer(
        "peer-b".to_string(),
        None,
        "Bob".to_string(),
        vec!["voice_mesh_v1".to_string()],
        tx_b,
        Arc::new(StdMutex::new(Instant::now())),
        None,
    )
    .await
    .unwrap();

    let spoofed_env = SignalEnvelope::new(
        "rtc_signal",
        json!({
            "kind": "offer",
            "from": "host-0001",
            "to": "peer-b",
            "generation": 3,
            "data": { "sdp": "fake" }
        }),
    );
    host.route_rtc_signal::<tauri::Wry>("peer-a", &spoofed_env, None)
        .await
        .unwrap();

    let delivered = rx_b.try_recv().expect("peer-b should receive signal");
    assert_eq!(delivered.payload["from"], "peer-a");
    assert_eq!(delivered.payload["to"], "peer-b");
}

async fn make_protected_test_host(password: Option<&str>) -> Arc<HostRuntime> {
    let (shutdown_tx, _) = watch::channel(false);
    let auth = Arc::new(
        RoomAuthenticator::new(password.map(|s| s.to_string()))
            .await
            .unwrap(),
    );
    Arc::new(HostRuntime {
        channel_name: None,
        storage: Arc::new(JsonFileStorage::new(Path::new(".")).unwrap()),
        device_fp: "00".repeat(32),
        report_secret: None,
        activated: watch::channel(true).0,
        channel_id: "ch_0123456789abcdef".to_string(),
        host_instance_id: "inst-test".to_string(),
        local_peer_id: "host-0001".to_string(),
        mode: ChannelMode::Ephemeral,
        invite_code: "lv2:test".to_string(),
        fingerprint: "a".repeat(64),
        listen_addr: "127.0.0.1:40000".to_string(),
        allowed_subnet: None,
        auth,
        rate_limiter: Arc::new(IpRateLimiter::new()),
        state: RwLock::new(HostState {
            audio_share: Default::default(),
            show_member_count: true,
            avatars: Default::default(),
            files: Default::default(),
            host_chat_window: Default::default(),
            friend_requests: Default::default(),
            pending_handover: None,
            transferring: false,
            max_members: 10,
            local_profile: ("房主-0001".to_string(), false, false),
            mesh_reports: HashMap::new(),
            generation: 1,
            peers: HashMap::new(),
            last_rtt_ms: None,
        }),
        shutdown_tx,
        tasks: Mutex::new(Vec::new()),
    })
}

#[tokio::test]
async fn wrong_password_returns_auth_err_and_never_sends_room_state() {
    let host = make_protected_test_host(Some("Correct#123")).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        let (tcp, peer_addr) = listener.accept().await.unwrap();
        let rx = h.shutdown_tx.subscribe();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
    });

    let tcp = TcpStream::connect(addr).await.unwrap();
    let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
        .await
        .unwrap();
    let (mut sink, mut src) = ws.split();

    let env = SignalEnvelope::new(
        "auth_hello",
        json!({
            "capabilities": CAPABILITIES,
            "role": "peer",
            "nickname": "Eve",
            "channel_id": "ch_0123456789abcdef",
            "password": "WrongPassword",
        }),
    );
    sink.send(Message::Text(serde_json::to_string(&env).unwrap().into()))
        .await
        .unwrap();

    let mut saw_invalid_password = false;
    let mut saw_room_state = false;
    while let Some(Ok(msg)) = src.next().await {
        match msg {
            Message::Text(txt) => {
                let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
                if resp.msg_type == "auth_err"
                    && resp.payload["code"] == "invalid_password"
                {
                    saw_invalid_password = true;
                }
                if resp.msg_type == "room_state" {
                    saw_room_state = true;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    assert!(saw_invalid_password);
    assert!(!saw_room_state);
    assert_eq!(host.snapshot().await.peers.len(), 1);
    server_task.await.unwrap();
}

#[tokio::test]
async fn unauthenticated_ping_and_pong_are_rejected_without_updating_rtt() {
    let host = make_protected_test_host(None).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        let (tcp, peer_addr) = listener.accept().await.unwrap();
        let rx = h.shutdown_tx.subscribe();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
    });

    let tcp = TcpStream::connect(addr).await.unwrap();
    let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
        .await
        .unwrap();
    let (mut sink, mut src) = ws.split();

    let spoof_pong = SignalEnvelope::new("pong", json!({ "ts": 1000u64 }));
    sink.send(Message::Text(serde_json::to_string(&spoof_pong).unwrap().into()))
        .await
        .unwrap();

    let mut saw_auth_required = false;
    while let Some(Ok(msg)) = src.next().await {
        if let Message::Text(txt) = msg {
            let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
            if resp.msg_type == "auth_err" && resp.payload["code"] == "auth_required" {
                saw_auth_required = true;
            }
        }
    }
    assert!(saw_auth_required);
    assert_eq!(host.snapshot().await.last_rtt_ms, None);
    server_task.await.unwrap();
}

#[tokio::test]
async fn unauthenticated_connection_times_out_with_auth_timeout() {
    let host = make_protected_test_host(None).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        let (tcp, peer_addr) = listener.accept().await.unwrap();
        let rx = h.shutdown_tx.subscribe();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, Duration::from_millis(150)).await;
    });

    let tcp = TcpStream::connect(addr).await.unwrap();
    let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
        .await
        .unwrap();
    let (_sink, mut src) = ws.split();

    let mut saw_timeout = false;
    while let Some(Ok(msg)) = src.next().await {
        if let Message::Text(txt) = msg {
            let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
            if resp.msg_type == "auth_err" && resp.payload["code"] == "auth_timeout" {
                saw_timeout = true;
            }
        }
    }
    assert!(saw_timeout);
    server_task.await.unwrap();
}

#[tokio::test]
async fn oversized_ws_message_over_128kib_is_rejected() {
    let host = make_protected_test_host(None).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        let (tcp, peer_addr) = listener.accept().await.unwrap();
        let rx = h.shutdown_tx.subscribe();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp, peer_addr, h, None, rx, AUTH_TIMEOUT).await;
    });

    let tcp = TcpStream::connect(addr).await.unwrap();
    let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
        .await
        .unwrap();
    let (mut sink, mut src) = ws.split();

    let big_payload = "x".repeat(140 * 1024);
    let _ = sink.send(Message::Text(big_payload.into())).await;

    // Server must close/reject the oversized frame
    let next = tokio::time::timeout(Duration::from_secs(2), src.next())
        .await
        .expect("server should close promptly");
    assert!(matches!(next, None | Some(Ok(Message::Close(_))) | Some(Err(_))));
    assert_eq!(host.snapshot().await.peers.len(), 1);
    server_task.await.unwrap();
}

#[tokio::test]
async fn full_outbox_signals_only_its_own_connection() {
    let (queue, _receiver) = PeerOutbox::new();
    let (other, _other_receiver) = PeerOutbox::new();
    let envelope = SignalEnvelope::new("ping", json!({}));
    for _ in 0..256 { queue.send(envelope.clone()).unwrap(); }
    assert!(queue.send(envelope.clone()).is_err());
    tokio::time::timeout(Duration::from_millis(100), queue.overflow.notified()).await.unwrap();
    assert!(other.send(envelope).is_ok());
}

#[test]
fn negotiation_retains_each_supported_capability_once() {
    let hello = SignalEnvelope::new("hello", json!({"capabilities": ["friends_v1", "future", "friends_v1"]}));
    assert_eq!(super::handshake::peer_profile(&hello).1, ["friends_v1"]);
}

#[tokio::test]
async fn transfer_admission_returns_retryable_busy() {
    let host = make_test_host();
    host.state.write().await.transferring = true;
    let (tx, _rx) = PeerOutbox::new();
    let error = host.try_register_peer("member".into(), None, "name".into(), vec![], tx,
        Arc::new(StdMutex::new(Instant::now())), None).await.unwrap_err();
    assert_eq!(error.code(), "server_busy");
}
