use super::*;

pub(super) async fn drive_socket<R: tauri::Runtime>(
    runtime: &Arc<PeerRuntime>,
    app: &AppHandle<R>,
    socket: Socket,
    mut rx: mpsc::UnboundedReceiver<SignalEnvelope>,
) {
    let (mut sink, mut source) = socket.split();
    let writer = async {
        while let Some(env) = rx.recv().await {
            let text = serde_json::to_string(&env).expect("JSON signal envelope");
            let frame = Message::Text(text.into());
            if let Some(id) = env.payload["activated_handover_id"].as_str().filter(|_| env.msg_type == "pong") {
                let pending = runtime.activation_epoch.lock().unwrap().take();
                let Some((expected, mut epoch)) = pending else { continue };
                if expected != id { continue; }
                tokio::select! {
                    biased;
                    _ = epoch.changed() => break,
                    result = sink.send(frame) => if result.is_err() { break; }
                }
                runtime.activation_flushed.send_replace(id.to_owned());
            } else if sink.send(frame).await.is_err() {
                break;
            }
        }
    };
    let reader = async {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(HEARTBEAT_TIMEOUT, source.next()).await
        {
            match frame {
                Message::Text(text) => handle_peer_incoming(runtime, app, &text).await,
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    let heartbeat = async {
        let mut ticks = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            ticks.tick().await;
            if runtime
                .send_envelope(SignalEnvelope::new(
                    "ping",
                    json!({"ts": Utc::now().timestamp_millis()}),
                ))
                .is_err()
            {
                break;
            }
        }
    };
    let avatars = async {
        if runtime.supports_avatars() {
            if let Some(store) = &runtime.store {
                let mut changes = store.subscribe_avatar_changes();
                let mut last_hash = None;
                let mut burst = 0;
                loop {
                    if let Ok(image) = super::super::avatar::read_local(store.clone()).await {
                        let hash = image.as_ref().map(|a| a.hash.clone());
                        if hash != last_hash {
                            runtime.send_envelope(super::super::avatar::update_envelope(image.as_ref()))?;
                            last_hash = hash;
                            burst += 1;
                            if burst == 3 {
                                // Coalesce subsequent edits in the watch channel until the host window resets.
                                tokio::time::sleep(Duration::from_secs(11)).await;
                                burst = 0;
                            }
                        }
                    }
                    if changes.changed().await.is_err() { break; }
                }
            }
        }
        std::future::pending::<Result<(), String>>().await
    };
    tokio::select! { _ = writer => {}, _ = reader => {}, _ = heartbeat => {}, _ = avatars => {} }
}

pub(super) async fn handle_peer_incoming<R: tauri::Runtime>(
    runtime: &Arc<PeerRuntime>,
    app: &AppHandle<R>,
    text: &str,
) {
    let env: SignalEnvelope = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => {
            emit_log(app, "warn", "wss-client", "解析房主信令 JSON 格式无效");
            return;
        }
    };

    match env.msg_type.as_str() {
        "auth_err" => {
            let msg = super::handshake::auth_error(&env.payload);
            emit_log(app, "error", "wss-client", &msg);
            emit_network_alert(app, "auth_err", &msg, None);
        }
        "hello" => {
            let host_instance_id = env
                .payload
                .get("host_instance_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut snap = runtime.state.write().await;
            snap.host_instance_id = host_instance_id;
            emit_state(app, &snap);
        }
        "avatar_data" => {
            if let Some(image) = super::super::avatar::check_payload(env.payload, true).await {
                let _ = tauri::Emitter::emit(app, "room://avatar", &image);
                if runtime.state.read().await.channel_avatar_hash.as_ref() == Some(&image.hash) {
                    runtime.channel_image.send_replace(Some(Arc::new(image)));
                }
            }
        }
        "audio_share_revoked" | "audio_share_err" => {
            let (name, key) = if env.msg_type == "audio_share_err" { ("room://audio-share-error", "code") }
                else { ("room://audio-share-revoked", "reason") };
            let (host, peer) = { let snap = runtime.state.read().await; (snap.host_instance_id.clone(), snap.local_peer_id.clone()) };
            let _ = tauri::Emitter::emit(app, name, json!({ (key):env.payload[key], "host_instance_id":host, "peer_id":peer }));
        }
        "chat_msg" => {
            if let Ok(event) = serde_json::from_value::<super::super::ChatMessageEvent>(env.payload) {
                if event.host_instance_id == runtime.state.read().await.host_instance_id {
                    super::super::emit_chat_message(app, &event);
                }
            }
        }
        "chat_attach_ack" | "chat_attach_chunk_data" => runtime.files.receive(env),
        "chat_result" => runtime.finish_chat(&env.payload),
        "friend_req" | "friend_resp" => {
            let _ = runtime.receive_friend(app, &env).await;
        }
        "handover_req" => {
            if let Ok(req) = serde_json::from_value::<Request>(env.payload) {
                let snap = runtime.state.read().await;
                if req.channel_id != snap.channel_id || req.mode != snap.mode { return; }
                drop(snap);
                *runtime.incoming.lock().unwrap() = Some((req.clone(), tokio::time::Instant::now() + Duration::from_secs(15)));
                HandoverEvent::IncomingRequest(req).emit(app);
            }
        }
        "handover_invite" => {
            if let Ok(invite) = serde_json::from_value::<Migration>(env.payload) {
                let Ok(parsed) = decode_invite(&invite.invite_code) else { return };
                let snap = runtime.state.read().await;
                if !invite.invite_code.starts_with("lv2:") || parsed.channel_id != snap.channel_id ||
                    invite.channel_id != snap.channel_id || parsed.mode != snap.mode ||
                    invite.new_host_instance_id == snap.host_instance_id || Some(&parsed.fp) == snap.fingerprint.as_ref() { return; }
                let from_host_instance_id = snap.host_instance_id.clone();
                drop(snap);
                // This authenticated connection has handed off to a different pinned host.
                runtime.shutdown_tx.send_replace(true);
                HandoverEvent::Migrating { invite, stay_as_peer: true, from_host_instance_id }.emit(app);
            }
        }
        "room_state" => {
            let host_instance_id = env
                .payload
                .get("host_instance_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let generation = env
                .payload
                .get("generation")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let max_members = match env.payload.get("max_members") {
                None => super::super::protocol::MAX_ROOM_MEMBERS,
                Some(value) => match value.as_u64().and_then(|n| usize::try_from(n).ok()) {
                    Some(n) => n,
                    None => return,
                },
            };
            let password_protected = env
                .payload
                .get("password_protected")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let limit = super::super::protocol::MAX_ROOM_MEMBERS;
            let Some(rows) = env.payload["peers"].as_array() else { return };
            if !(2..=limit).contains(&max_members) || rows.is_empty() || rows.len() > max_members {
                return;
            }
            let Ok(peers) = serde_json::from_value::<Vec<PeerSummary>>(env.payload["peers"].clone()) else { return };
            let mut ids = std::collections::HashSet::new();
            if peers.iter().any(|p| p.peer_id.is_empty() || p.peer_id.len() > 64 ||
                !p.peer_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') ||
                !ids.insert(&p.peer_id)) || !ids.contains(&runtime.local_peer_id()) {
                return;
            }
            let mesh_warnings: Vec<MeshIsolationWarning> = env
                .payload
                .get("mesh_warnings")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();

            let mut snap = runtime.state.write().await;
            if !host_instance_id.is_empty() {
                snap.host_instance_id = host_instance_id;
            }
            snap.channel_avatar_hash = env.payload["channel_avatar_hash"].as_str()
                .filter(|h| crate::storage::avatar::valid_hash(h)).map(str::to_owned);
            snap.show_member_count = env.payload["show_member_count"].as_bool().unwrap_or(true);
            snap.channel_name = env.payload["channel_name"].as_str()
                .map(|s| crate::storage::friends::clean_label(s, 256)).filter(|s| !s.is_empty());
            snap.generation = generation;
            snap.audio_share = serde_json::from_value(env.payload["audio_share"].clone()).unwrap_or_default();
            snap.max_members = max_members;
            snap.password_protected = password_protected;
            snap.peers = peers;
            snap.mesh_warnings = mesh_warnings;
            emit_state(app, &snap);
        }
        "rtc_signal" => {
            let kind = env
                .payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let from = env
                .payload
                .get("from")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let to = env
                .payload
                .get("to")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let generation = env
                .payload
                .get("generation")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let data = env.payload.get("data").cloned().unwrap_or(Value::Null);

            emit_rtc_signal(
                app,
                RoomSignalEvent {
                    kind,
                    from,
                    to,
                    generation,
                    data,
                },
            );
        }
        "ping" => {
            let ts = env.payload.get("ts").cloned().unwrap_or(json!(0));
            let _ = runtime.send_envelope(SignalEnvelope::new("pong", json!({ "ts": ts })));
        }
        "pong" => {
            if let Some(id) = env.payload["committed_handover_id"].as_str() {
                let policy = serde_json::from_value(env.payload["audio_share_policy"].clone()).ok();
                runtime.committed.send_replace((id.to_string(), policy));
            }
            if let Some(ts) = env.payload.get("ts").and_then(|v| v.as_u64()) {
                let now = Utc::now().timestamp_millis() as u64;
                let rtt = now.saturating_sub(ts);
                let mut snap = runtime.state.write().await;
                snap.last_rtt_ms = Some(rtt);
                emit_state(app, &snap);
            }
        }
        other => {
            emit_log(
                app,
                "debug",
                "wss-client",
                format!("忽略未处理消息类型: {}", other),
            );
        }
    }
}
