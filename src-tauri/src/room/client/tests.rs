use super::*;
use tokio::net::TcpListener;

async fn serve_handshake(
    listener: &TcpListener,
    tls: &tokio_rustls::TlsAcceptor,
    reply: SignalEnvelope,
) -> tokio_tungstenite::WebSocketStream<tokio_rustls::server::TlsStream<TcpStream>> {
    let (tcp, _) = listener.accept().await.unwrap();
    let mut ws = tokio_tungstenite::accept_async(tls.accept(tcp).await.unwrap())
        .await
        .unwrap();
    let hello = ws.next().await.unwrap().unwrap();
    let hello: SignalEnvelope = serde_json::from_str(hello.to_text().unwrap()).unwrap();
    assert_eq!(hello.payload["channel_id"], "ch_0123456789abcdef");
    assert!(hello.payload["password"] == "fixture");
    ws.send(Message::Text(serde_json::to_string(&reply).unwrap().into()))
        .await
        .unwrap();
    ws
}

async fn run_restart_case(reject: bool) {
    use crate::network::encode_invite;
    use crate::security::{build_tls_server_config, load_or_create_identity, CertMode};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let identity =
        load_or_create_identity(CertMode::Ephemeral, std::path::Path::new("."), &[]).unwrap();
    let tls = tokio_rustls::TlsAcceptor::from(build_tls_server_config(&identity).unwrap());
    let invite = encode_invite(&InvitePayload {
        v: 2,
        mode: crate::storage::ChannelMode::Persistent,
        host: addr.ip().to_string(),
        port: addr.port(),
        channel_id: "ch_0123456789abcdef".into(),
        fp: identity.fingerprint_sha256,
    })
    .unwrap();
    let app = tauri::test::mock_app();
    let join = join_room_runtime(
        app.handle().clone(),
        invite,
        "Alice".into(),
        Some("fixture".into()),
    );
    let accepted = |peer| {
        SignalEnvelope::new(
            "auth_ok",
            json!({"member_session_id":peer, "host_instance_id":peer}),
        )
    };
    let (result, socket) =
        tokio::join!(join, serve_handshake(&listener, &tls, accepted("first")));
    let (runtime, _) = result.unwrap();
    drop(listener);
    drop(socket);
    loop {
        let snap = runtime.state.read().await.clone();
        assert!(snap.active);
        if snap.signaling_reconnecting {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let voice = SignalEnvelope::new(
        "voice_state",
        json!({"is_mic_muted":true,"is_deafened":false}),
    );
    assert!(runtime.send_envelope(voice).is_err());
    let listener = TcpListener::bind(addr).await.unwrap();
    let response = if reject {
        SignalEnvelope::new(
            "auth_err",
            json!({"code":"invalid_password","message":"Rejected"}),
        )
    } else {
        accepted("second")
    };
    if reject {
        runtime.trigger_reconnect();
    }
    let mut socket = serve_handshake(&listener, &tls, response).await;
    loop {
        let snap = runtime.state.read().await.clone();
        if !snap.signaling_reconnecting {
            assert_eq!(snap.active, !reject);
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    if reject {
        runtime.trigger_reconnect();
        assert!(
            tokio::time::timeout(Duration::from_millis(2200), listener.accept())
                .await
                .is_err()
        );
    } else {
        assert_eq!(runtime.local_peer_id(), "second");
        let profile = socket.next().await.unwrap().unwrap();
        let voice = socket.next().await.unwrap().unwrap();
        assert!(profile.to_text().unwrap().contains("Alice"));
        assert!(voice.to_text().unwrap().contains("voice_state"));
    }
    runtime.shutdown().await;
}

#[tokio::test]
async fn reconnects_to_restarted_pinned_host() {
    tokio::time::timeout(Duration::from_secs(12), run_restart_case(false))
        .await
        .unwrap();
}

#[tokio::test]
async fn fatal_reconnect_rejection_ends_session() {
    tokio::time::timeout(Duration::from_secs(12), run_restart_case(true))
        .await
        .unwrap();
}

#[tokio::test]
async fn handshake_returns_err_on_auth_err_and_ok_with_authoritative_id() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        // Connection 1: reject with auth_err (room full)
        if let Ok((stream, _)) = listener.accept().await {
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = ws.next().await;
            let err_env = SignalEnvelope::new(
                "auth_err",
                json!({ "code": "room_full", "message": "房间人数已达上限 (2/2)" }),
            );
            ws.send(Message::Text(
                serde_json::to_string(&err_env).unwrap().into(),
            ))
            .await
            .unwrap();
        }

        // Connection 2: accept with authoritative member_session_id
        if let Ok((stream, _)) = listener.accept().await {
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = ws.next().await;
            let ok_env = SignalEnvelope::new(
                "hello",
                json!({
                    "member_session_id": "peer-auth9999",
                    "host_instance_id": "inst-123",
                }),
            );
            ws.send(Message::Text(
                serde_json::to_string(&ok_env).unwrap().into(),
            ))
            .await
            .unwrap();
        }
    });

    let tcp1 = TcpStream::connect(addr).await.unwrap();
    let (ws1, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp1)
        .await
        .unwrap();
    let (mut sink1, mut src1) = ws1.split();
    let err = perform_client_handshake(&mut sink1, &mut src1, "ch_123", "Bob", None)
        .await
        .err()
        .expect("auth_err must return Err");
    assert!(err.contains("上限"));

    let tcp2 = TcpStream::connect(addr).await.unwrap();
    let (ws2, _) = tokio_tungstenite::client_async("ws://127.0.0.1/ws", tcp2)
        .await
        .unwrap();
    let (mut sink2, mut src2) = ws2.split();
    let ok = perform_client_handshake(&mut sink2, &mut src2, "ch_123", "Alice", None)
        .await
        .expect("hello should succeed");
    assert_eq!(ok.assigned_peer_id, "peer-auth9999");
    assert_eq!(ok.host_instance_id, "inst-123");

    server.await.unwrap();
}

#[test]
fn only_local_auth_messages_reach_diagnostics() {
    let message = super::handshake::auth_error(&json!({
        "code":"rate_limited", "message":"remote content", "retry_after_secs":4
    }));
    assert!(message.contains("[rate_limited]") && message.contains('4'));
    assert!(!message.contains("remote content"));
    let unknown = super::handshake::auth_error(&json!({"code":"remote content", "message":"remote content"}));
    assert!(!unknown.contains("remote content"));
}

#[tokio::test]
async fn malformed_rosters_never_replace_the_authenticated_room_state() {
    let app = tauri::test::mock_app();
    let (host, _) = super::super::host::start_host_runtime(app.handle().clone(),
        super::super::test_store(app.handle()), "127.0.0.1".into(), 0, crate::security::CertMode::Ephemeral,
        crate::storage::ChannelMode::Ephemeral, 4, "A".into(), None, true, Default::default()).await.unwrap();
    let (peer, _) = join_room_runtime(app.handle().clone(), host.invite_code.clone(), "B".into(), None).await.unwrap();
    let local = json!({"peer_id":peer.local_peer_id(),"role":"peer","capabilities":[]});
    let invalid = json!({"peer_id":"not a valid id","role":"peer","capabilities":[]});
    let other = json!({"peer_id":"other","role":"host","capabilities":[]});
    // Stop the transport so only the individual frames below can update this snapshot.
    peer.shutdown().await;
    let send = |limit, rows| {
        let env = SignalEnvelope::new("room_state", json!({"generation":100, "max_members":limit, "peers":rows}));
        serde_json::to_string(&env).unwrap()
    };
    for (limit, rows) in [(1, json!([local])), (11, json!([local])), (4, json!([local, invalid])),
        (4, json!([local, local])), (4, json!([other]))] {
        session::handle_peer_incoming(&peer, app.handle(), &send(limit, rows)).await;
        assert_ne!(peer.state.read().await.generation, 100);
    }
    session::handle_peer_incoming(&peer, app.handle(), &send(4, json!([local, other]))).await;
    assert_eq!(peer.state.read().await.generation, 100);
    host.shutdown().await;
}
