use super::*;

async fn make_subnet_test_host(allowed_subnet: Option<(Ipv4Addr, u8)>) -> Arc<HostRuntime> {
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
        listen_addr: "26.10.0.1:40000".to_string(),
        allowed_subnet,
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
async fn strict_subnet_rejects_foreign_ip_and_allows_same_subnet_and_loopback() {
    let host = make_subnet_test_host(Some((Ipv4Addr::new(26, 10, 0, 1), 8))).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        // 1. Foreign IP 192.168.1.99 -> must be rejected with subnet_denied
        let (tcp1, _) = listener.accept().await.unwrap();
        let rx1 = h.shutdown_tx.subscribe();
        let foreign_addr: SocketAddr = "192.168.1.99:50001".parse().unwrap();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp1, foreign_addr, h.clone(), None, rx1, AUTH_TIMEOUT).await;

        // 2. Same /8 IP 26.55.1.2 -> allowed
        let (tcp2, _) = listener.accept().await.unwrap();
        let rx2 = h.shutdown_tx.subscribe();
        let same_addr: SocketAddr = "26.55.1.2:50002".parse().unwrap();
        tokio::spawn(handle_host_ws_stream::<_, tauri::Wry>(
            None,
            tcp2,
            same_addr,
            h.clone(),
            None,
            rx2,
            AUTH_TIMEOUT,
        ));

        // 3. Loopback 127.0.0.1 -> allowed
        let (tcp3, _) = listener.accept().await.unwrap();
        let rx3 = h.shutdown_tx.subscribe();
        let loopback_addr: SocketAddr = "127.0.0.1:50003".parse().unwrap();
        tokio::spawn(handle_host_ws_stream::<_, tauri::Wry>(
            None,
            tcp3,
            loopback_addr,
            h,
            None,
            rx3,
            AUTH_TIMEOUT,
        ));
    });

    // Client 1: foreign IP
    let tcp1 = TcpStream::connect(addr).await.unwrap();
    let (ws1, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp1)
        .await
        .unwrap();
    let (mut sink1, mut src1) = ws1.split();
    let hello = SignalEnvelope::new(
        "auth_hello",
        json!({
            "capabilities": CAPABILITIES,
            "role": "peer",
            "nickname": "Foreign",
            "channel_id": "ch_0123456789abcdef",
        }),
    );
    sink1
        .send(Message::Text(serde_json::to_string(&hello).unwrap().into()))
        .await
        .unwrap();

    let mut saw_subnet_denied = false;
    let mut saw_room_state = false;
    while let Some(Ok(msg)) = src1.next().await {
        if let Message::Text(txt) = msg {
            let resp: SignalEnvelope = serde_json::from_str(&txt).unwrap();
            if resp.msg_type == "auth_err" && resp.payload["code"] == "subnet_denied" {
                saw_subnet_denied = true;
            }
            if resp.msg_type == "room_state" {
                saw_room_state = true;
            }
        }
    }
    assert!(saw_subnet_denied);
    assert!(!saw_room_state);

    // Client 2: same /8 IP
    let tcp2 = TcpStream::connect(addr).await.unwrap();
    let (ws2, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp2)
        .await
        .unwrap();
    let (mut sink2, mut src2) = ws2.split();
    let ok2 = super::super::client::perform_client_handshake(
        &mut sink2,
        &mut src2,
        "ch_0123456789abcdef",
        "RadminPeer",
        None,
    )
    .await;
    assert!(ok2.is_ok());

    // Client 3: loopback IP
    let tcp3 = TcpStream::connect(addr).await.unwrap();
    let (ws3, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp3)
        .await
        .unwrap();
    let (mut sink3, mut src3) = ws3.split();
    let ok3 = super::super::client::perform_client_handshake(
        &mut sink3,
        &mut src3,
        "ch_0123456789abcdef",
        "LoopbackPeer",
        None,
    )
    .await;
    assert!(ok3.is_ok());

    let _ = host.shutdown_tx.send(true);
    server_task.await.unwrap();
}

#[tokio::test]
async fn disabled_strict_subnet_allows_foreign_ip() {
    let host = make_subnet_test_host(None).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let h = host.clone();
    let server_task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let rx = h.shutdown_tx.subscribe();
        let foreign_addr: SocketAddr = "192.168.1.99:50004".parse().unwrap();
        handle_host_ws_stream::<_, tauri::Wry>(None, tcp, foreign_addr, h, None, rx, AUTH_TIMEOUT).await;
    });

    let tcp = TcpStream::connect(addr).await.unwrap();
    let (ws, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp)
        .await
        .unwrap();
    let (mut sink, mut src) = ws.split();
    let ok = super::super::client::perform_client_handshake(
        &mut sink,
        &mut src,
        "ch_0123456789abcdef",
        "ForeignAllowed",
        None,
    )
    .await;
    assert!(ok.is_ok());

    let _ = host.shutdown_tx.send(true);
    server_task.await.unwrap();
}

#[tokio::test]
async fn strict_host_rejects_unknown_adapter_before_binding() {
    let app = tauri::test::mock_app();
    let result = start_host_runtime(app.handle().clone(), super::super::test_store(app.handle()),
        "0.0.0.0".into(), 0, CertMode::Ephemeral, ChannelMode::Ephemeral, 4,
        "Host".into(), None, true, HostChannel::default()).await;
    assert!(matches!(result, Err(reason) if reason.contains("Cannot determine the selected adapter subnet")));
}
