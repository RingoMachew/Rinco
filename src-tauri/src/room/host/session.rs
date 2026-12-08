use super::*;

pub(crate) async fn handle_host_ws_stream<S, R: tauri::Runtime>(
    verified_client_fp: Option<String>,
    stream: S,
    remote_addr: SocketAddr,
    runtime: Arc<HostRuntime>,
    app: Option<AppHandle<R>>,
    mut shutdown_rx: watch::Receiver<bool>,
    auth_timeout: Duration,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let auth_deadline = tokio::time::Instant::now() + auth_timeout;
    let upgrade = tokio_tungstenite::accept_async_with_config(stream, Some(ws_config()));
    let ws_stream = match tokio::time::timeout_at(auth_deadline, upgrade).await
    {
        Ok(Ok(ws)) => ws,
        Err(_) => return,
        Ok(Err(e)) => {
            log_host(
                app.as_ref(),
                "warn",
                "wss-server",
                format!("来自 {} 的 WebSocket 升级失败: {}", remote_addr, e),
            );
            return;
        }
    };

    // The successor already serves pinned TLS/WSS while the old room is active.
    // Publish membership and process room traffic only after the local role swap.
    let mut activation = runtime.activated.subscribe();
    tokio::select! {
        _ = shutdown_rx.changed() => return,
        _ = tokio::time::sleep_until(auth_deadline) => return,
        result = activation.wait_for(|active| *active) => if result.is_err() { return; }
    }

    let (ws_sink, mut ws_source) = ws_stream.split();
    let (out_tx, out_rx) = PeerOutbox::new();
    // Keep bulk replies bounded when the requester reads slowly.
    let (avatar_tx, avatar_rx) = mpsc::channel::<Arc<crate::storage::avatar::Avatar>>(MAX_ROOM_MEMBERS * 2);
    let (abort_tx, mut abort_rx) = tokio::sync::oneshot::channel::<()>();
    let last_seen = Arc::new(StdMutex::new(Instant::now()));

    let (file_tx, file_rx) = mpsc::channel(4);
    let (uploads, file_worker) = super::super::chat_files::file_worker(runtime.clone(), app.clone(), file_tx);
    let write_task = writer::spawn(ws_sink, out_rx, avatar_rx, file_rx, out_tx.attachment_notices.subscribe(), app.clone(), remote_addr);

    let mut registered_peer_id: Option<String> = None;
    let mut abort_tx_opt = Some(abort_tx);
    let remote_ip = remote_addr.ip();
    let mut avatar_updates = super::super::avatar::AvatarWindow::new(3, Duration::from_secs(10));
    let mut avatar_reads = super::super::avatar::AvatarWindow::new(MAX_ROOM_MEMBERS * 3, Duration::from_secs(5));

    loop {
        let msg_opt = if registered_peer_id.is_none() {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = &mut abort_rx => break,
                _ = tokio::time::sleep_until(auth_deadline) => {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("来自 {} 的连接握手认证超时", remote_addr),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": "auth_timeout", "message": "握手认证超时" }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }
                _ = out_tx.overflow.notified() => break,
                next = ws_source.next() => next,
            }
        } else {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = &mut abort_rx => break,
                _ = out_tx.overflow.notified() => break,
                next = ws_source.next() => next,
            }
        };

        let Some(msg_res) = msg_opt else {
            break;
        };

        if let Ok(mut guard) = last_seen.lock() {
            *guard = Instant::now();
        }

        let text = match msg_res {
            Ok(Message::Text(t)) => t,
            Ok(Message::Close(_)) => break,
            Ok(_) => continue,
            Err(e) => {
                log_host(
                    app.as_ref(),
                    "warn",
                    "wss-server",
                    format!("读取 {} 消息失败: {}", remote_addr, e),
                );
                break;
            }
        };

        let env: SignalEnvelope = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => {
                log_host(
                    app.as_ref(),
                    "warn",
                    "wss-server",
                    format!("来自 {} 的信令 JSON 格式无效", remote_addr),
                );
                continue;
            }
        };

        // Pre-auth guard: before authentication completes, ONLY allow `auth_hello` / `hello`.
        if registered_peer_id.is_none()
            && env.msg_type != "auth_hello"
            && env.msg_type != "hello"
        {
            log_host(
                app.as_ref(),
                "warn",
                "wss-server",
                format!(
                    "拒绝未认证连接 {} 发送 {}，已断开",
                    remote_addr, env.msg_type
                ),
            );
            let _ = out_tx.send(SignalEnvelope::new(
                "auth_err",
                json!({ "code": "auth_required", "message": "未完成握手认证" }),
            ));
            tokio::time::sleep(Duration::from_millis(80)).await;
            break;
        }

        match env.msg_type.as_str() {
            "auth_hello" | "hello" => {
                // B1: Reject duplicate hello on an already-authenticated connection
                if registered_peer_id.is_some() {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("拒绝已认证连接 {} 重复发送握手消息", remote_addr),
                    );
                    continue;
                }

                // 0. Source IP subnet admission check (earliest gate, before rate limiter/password/room_state)
                if let Some((host_v4, prefix_len)) = runtime.allowed_subnet {
                    let allowed = if remote_ip.is_loopback() {
                        true
                    } else {
                        match normalize_ipv4(remote_ip) {
                            Some(remote_v4) => is_same_ipv4_subnet(host_v4, prefix_len, remote_v4),
                            None => false,
                        }
                    };
                    if !allowed {
                        log_host(
                            app.as_ref(),
                            "warn",
                            "wss-server",
                            format!(
                                "拒绝非同子网来源 {} 加入（期望子网 {}/{}）",
                                remote_ip, host_v4, prefix_len
                            ),
                        );
                        let _ = out_tx.send(SignalEnvelope::new(
                            "auth_err",
                            json!({
                                "code": "subnet_denied",
                                "message": "来源 IP 与房主不在同一子网，请确认已加入同一个 Radmin VPN 网络",
                            }),
                        ));
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        break;
                    }
                }

                // 1. Check per-IP rate limiter
                if let Err(retry_after_secs) = runtime.rate_limiter.check(remote_ip) {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("{} 触发密码限流，冷却 {} 秒", remote_addr, retry_after_secs),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({
                            "code": "rate_limited",
                            "retry_after_secs": retry_after_secs,
                            "message": format!("密码尝试过于频繁，请 {} 秒后再试", retry_after_secs),
                        }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                // 2. Check channel_id
                let channel_id = env
                    .payload
                    .get("channel_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if channel_id != runtime.channel_id {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("{} channel_id 不匹配，拒绝握手", remote_addr),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": "channel_mismatch", "message": "房间 ID 不匹配" }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                let verify = super::handshake::authenticate(
                    &runtime, remote_ip, verified_client_fp.as_deref(), env.payload["password"].as_str(),
                );
                match tokio::time::timeout_at(auth_deadline, verify).await {
                    Ok(Ok(())) => {}
                    result => {
                        let error = result.ok().and_then(Result::err).unwrap_or_else(|| {
                            SignalEnvelope::new("auth_err", json!({"code": "auth_timeout", "message": "握手认证超时"}))
                        });
                        log_host(app.as_ref(), "warn", "wss-server", format!("拒绝 {} 的入房请求", remote_addr));
                        let _ = out_tx.send(error);
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        break;
                    }
                }

                // B1: Server-authoritative member_session_id (ignore client-claimed peer_id)
                let assigned_peer_id = format!("peer-{}", &Uuid::new_v4().to_string()[..8]);
                let (nickname, caps) = super::handshake::peer_profile(&env);

                if let Err(err_msg) = runtime
                    .try_register_peer(
                        assigned_peer_id.clone(),
                        verified_client_fp.clone(),
                        nickname,
                        caps.clone(),
                        out_tx.clone(),
                        last_seen.clone(),
                        abort_tx_opt.take(),
                    )
                    .await
                {
                    log_host(
                        app.as_ref(),
                        "warn",
                        "wss-server",
                        format!("拒绝 {} 加入: {}", remote_addr, err_msg),
                    );
                    let _ = out_tx.send(SignalEnvelope::new(
                        "auth_err",
                        json!({ "code": err_msg.code(), "message": err_msg.to_string() }),
                    ));
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    break;
                }

                log_host(
                    app.as_ref(),
                    "info",
                    "wss-server",
                    format!(
                        "对端 {} ({}) 握手成功, capabilities={:?}",
                        assigned_peer_id, remote_addr, caps
                    ),
                );

                // 5. Send auth_ok and broadcast room_state
                let _ = out_tx.send(super::handshake::auth_ok(&runtime, &assigned_peer_id));

                if let Some(peer) = runtime.state.write().await.peers.get_mut(&assigned_peer_id) {
                    peer.chat_ready = true;
                }
                registered_peer_id = Some(assigned_peer_id);
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "rtc_signal" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let _ = runtime
                    .route_rtc_signal(auth_peer_id, &env, app.as_ref())
                    .await;
            }
            "handover_ready" | "handover_reject" => {
                if let Some(id) = registered_peer_id.as_deref() {
                    runtime.handover_response(id, &env, app.as_ref()).await;
                }
            }
            "friend_req" | "friend_resp" => {
                if let (Some(sender), Some(app)) = (registered_peer_id.as_deref(), app.as_ref()) {
                    let _ = runtime.route_friend(app, sender, &env).await;
                }
            }
            "avatar_put" | "avatar_clear" => {
                if !avatar_updates.admit() { continue; }
                if let Some(id) = registered_peer_id.as_deref() {
                    let avatar = if env.msg_type == "avatar_put" {
                        let Some(image) = super::super::avatar::check_payload(env.payload, false).await else { continue };
                        Some(image)
                    } else { None };
                    runtime.set_avatar(app.as_ref(), id, avatar).await;
                }
            }
            "avatar_get" => {
                if !avatar_reads.admit() { continue; }
                if let Some(hash) = env.payload["hash"].as_str() {
                    if let Some(image) = runtime.avatar(hash).await {
                        match avatar_tx.try_send(image) {
                            Ok(()) => (),
                            Err(mpsc::error::TrySendError::Full(_)) => log_host(
                                app.as_ref(), "warn", "wss-server", "Avatar reply queue full.",
                            ),
                            Err(mpsc::error::TrySendError::Closed(_)) => break,
                        }
                    }
                }
            }
            "audio_share_start" | "audio_share_stop" => {
                if let Some(sender) = registered_peer_id.as_deref() {
                    let start = (env.msg_type == "audio_share_start").then_some(&env.payload);
                    if let Err(code) = runtime.share_request(app.as_ref(), sender, start).await {
                        let _ = out_tx.send(SignalEnvelope::new("audio_share_err", json!({"code":code, "message":super::super::audio_share::error_message(&code)})));
                    }
                }
            }
            "chat_attach_init" | "chat_attach_chunk" | "chat_attach_get" => {
                if let Some(id) = &registered_peer_id {
                    if let Err(error) = uploads.try_send((id.clone(), env)) {
                        let (_, request) = error.into_inner();
                        if request.id.len() <= 64 {
                            let reply = if request.msg_type == "chat_attach_get" { "chat_attach_chunk_data" } else { "chat_attach_ack" };
                            out_tx.send_attachment_notice(SignalEnvelope::new(reply,
                                json!({"request_id": request.id, "error": super::super::chat_files::BUSY})));
                        }
                    }
                }
            }
            "chat_msg" => {
                if let Some(sender) = registered_peer_id.as_deref() {
                    let result = match serde_json::from_value(env.payload) {
                        Ok(draft) => runtime.chat(app.as_ref(), sender, draft, None).await,
                        Err(_) => Err("chat_empty".into()),
                    };
                    let _ = out_tx.send(SignalEnvelope::new("chat_result", json!({
                        "request_id": env.id, "error": result.err()
                    })));
                }
            }
            "member_report" => {
                if let (Some(sender), Some(app)) = (registered_peer_id.as_deref(), app.as_ref()) {
                    super::super::report::receive(&runtime, app, sender, &env.payload, runtime.report_secret.as_ref()).await;
                }
            }
            "profile_update" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let nickname = env
                    .payload
                    .get("nickname")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                runtime.update_peer_nickname(auth_peer_id, nickname).await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "voice_state" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let is_mic_muted = env
                    .payload
                    .get("is_mic_muted")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let is_deafened = env
                    .payload
                    .get("is_deafened")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                runtime
                    .update_peer_voice_state(auth_peer_id, is_mic_muted, is_deafened)
                    .await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "mesh_health" => {
                let Some(ref auth_peer_id) = registered_peer_id else {
                    continue;
                };
                let unreachable: Vec<String> = env
                    .payload
                    .get("unreachable_peer_ids")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                runtime.set_mesh_report(auth_peer_id, unreachable).await;
                runtime.broadcast_room_state_opt(app.as_ref()).await;
            }
            "ping" => {
                let ts = env.payload.get("ts").cloned().unwrap_or(json!(0));
                let _ = out_tx.send(SignalEnvelope::new("pong", json!({ "ts": ts })));
            }
            "pong" => {
                if let (Some(sender), Some(id)) = (registered_peer_id.as_deref(), env.payload["activated_handover_id"].as_str()) {
                    runtime.finish_handover(sender, id, app.as_ref()).await;
                    continue;
                }
                if let Some(ts) = env.payload.get("ts").and_then(|v| v.as_u64()) {
                    let now = Utc::now().timestamp_millis() as u64;
                    let rtt = now.saturating_sub(ts);
                    runtime.state.write().await.last_rtt_ms = Some(rtt);
                    if let Some(ref app_handle) = app {
                        let snap = runtime.snapshot().await;
                        emit_state(app_handle, &snap);
                    }
                }
            }
            other => {
                log_host(
                    app.as_ref(),
                    "debug",
                    "wss-server",
                    format!("忽略未处理消息类型: {}", other),
                );
            }
        }
    }

    file_worker.abort();
    let _ = file_worker.await;
    drop(write_task);

    if let Some(peer_id) = registered_peer_id {
        if runtime.remove_peer(&peer_id).await {
            log_host(
                app.as_ref(),
                "info",
                "wss-server",
                format!("对端 {} 已断开连接", peer_id),
            );
            runtime.broadcast_room_state_opt(app.as_ref()).await;
        }
    }
}

mod writer;
