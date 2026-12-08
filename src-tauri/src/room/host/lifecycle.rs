use super::*;

pub async fn start_host_runtime<R: tauri::Runtime>(
    app: AppHandle<R>,
    storage: Arc<JsonFileStorage>,
    bind_ip: String,
    port: u16,
    cert_mode: CertMode,
    channel_mode: ChannelMode,
    max_members: usize,
    nickname: String,
    password: Option<String>,
    strict_subnet_only: bool,
    channel: HostChannel,
) -> Result<(Arc<HostRuntime>, RoomStateSnapshot), String> {
    let promoting = channel.promoting;
    let (host, snapshot) = prepare_host_runtime(app.clone(), storage, bind_ip, port, cert_mode,
        channel_mode, max_members, nickname, password, strict_subnet_only, channel).await?;
    if !promoting {
        emit_state(&app, &snapshot);
        host.activated.send_replace(true);
    }
    Ok((host, snapshot))
}

pub(crate) async fn prepare_host_runtime<R: tauri::Runtime>(
    app: AppHandle<R>,
    storage: Arc<JsonFileStorage>,
    bind_ip: String,
    port: u16,
    cert_mode: CertMode,
    channel_mode: ChannelMode,
    max_members: usize,
    nickname: String,
    password: Option<String>,
    strict_subnet_only: bool,
    channel: HostChannel,
) -> Result<(Arc<HostRuntime>, RoomStateSnapshot), String> {
    let promoting = channel.promoting;
    if promoting && !bind_ip.parse::<Ipv4Addr>().is_ok_and(|ip| !ip.is_unspecified() && !ip.is_multicast() && !ip.is_broadcast()) {
        return Err("Select a local IPv4 adapter for the new host".into());
    }
    let channel_id = match channel.id {
        Some(id) if id.len() == 19 && id.starts_with("ch_") && id.as_bytes()[3..].iter().all(u8::is_ascii_hexdigit) => id.to_ascii_lowercase(),
        Some(_) => return Err("Invalid channel ID".into()),
        None => format!("ch_{}", hex::encode(&Uuid::new_v4().as_bytes()[..8])),
    };
    let report_secret = super::super::report::ReportSecret::new(password.as_deref());
    let auth = Arc::new(RoomAuthenticator::new(password).await?);
    let rate_limiter = Arc::new(IpRateLimiter::new());

    let allowed_subnet = if strict_subnet_only {
        if let Ok(host_v4) = bind_ip.parse::<Ipv4Addr>() {
            if host_v4.is_loopback() {
                None
            } else {
                let bind_ip_clone = bind_ip.clone();
                let prefix_len = tokio::task::spawn_blocking(list_ipv4_adapters)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .and_then(|adapters| {
                        adapters
                            .into_iter()
                            .find(|a| a.is_up && a.ip == bind_ip_clone)
                            .and_then(|a| a.prefix_len)
                    })
                    .ok_or("Cannot determine the selected adapter subnet. Refresh adapters and select an active IPv4 address.")?;
                Some((host_v4, prefix_len))
            }
        } else {
            return Err("Select an IPv4 adapter for strict subnet admission".into());
        }
    } else {
        None
    };

    let mut avatar_updates = storage.subscribe_avatar_changes();
    let identity_store = storage.clone();
    let san = bind_ip.clone();
    let image_id = channel_id.clone();
    let (device_fp, identity, avatar, channel_avatar) = tokio::task::spawn_blocking(move || {
        let device = identity_store.device_identity()?;
        let device_fp = device.fingerprint_sha256.clone();
        let identity = match cert_mode {
            CertMode::PersistentDevice => device,
            CertMode::Ephemeral => load_or_create_identity(cert_mode, Path::new("."), &[san])?,
        };
        Ok::<_,String>((device_fp, identity, identity_store.load_avatar().ok().flatten(),
            if channel_mode == ChannelMode::Persistent { identity_store.load_channel_avatar(&image_id)? } else { None } ))
    }).await.map_err(|e| e.to_string())??;
    let server_cfg = build_tls_server_config(&identity)?;
    let acceptor = TlsAcceptor::from(server_cfg);

    let bind_addr: SocketAddr = format!("{}:{}", bind_ip, port)
        .parse()
        .map_err(|e| format!("无效监听地址 {}:{}: {}", bind_ip, port, e))?;
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("绑定 WSS 监听端口失败 ({}): {}", bind_addr, e))?;
    let actual_addr = listener
        .local_addr()
        .map_err(|e| format!("获取本地监听地址失败: {}", e))?;

    let host_instance_id = Uuid::new_v4().to_string();
    let local_peer_id = format!("host-{}", &host_instance_id[..8]);
    let host_nickname = sanitize_nickname(&nickname, "房主", &local_peer_id);
    let clamped_max = max_members.clamp(2, MAX_ROOM_MEMBERS);

    let invite_payload = InvitePayload {
        v: 2,
        mode: channel_mode,
        host: bind_ip.clone(),
        port: actual_addr.port(),
        channel_id: channel_id.clone(),
        fp: identity.fingerprint_sha256.clone(),
    };
    let invite_code = encode_invite(&invite_payload)?;
    let (shutdown_tx, _) = watch::channel(false);

    let runtime = Arc::new(HostRuntime {
        channel_name: channel.name.map(|s| crate::storage::friends::clean_label(&s, 256)).filter(|s| !s.is_empty()),
        device_fp,
        report_secret,
        storage,
        activated: watch::channel(false).0,
        channel_id,
        host_instance_id,
        local_peer_id,
        mode: channel_mode,
        invite_code,
        fingerprint: identity.fingerprint_sha256,
        listen_addr: actual_addr.to_string(),
        allowed_subnet,
        auth,
        rate_limiter,
        state: RwLock::new(HostState {
            audio_share: channel.audio_share.policy_only(clamped_max),
            show_member_count: channel.show_member_count.unwrap_or(true),
            avatars: super::super::avatar::HostAvatars::new(avatar, channel_avatar),
            files: Default::default(),
            host_chat_window: Default::default(),
            friend_requests: Default::default(),
            pending_handover: None,
            transferring: false,
            max_members: clamped_max,
            local_profile: (host_nickname, false, false),
            mesh_reports: HashMap::new(),
            generation: 1,
            peers: HashMap::new(),
            last_rtt_ms: None,
        }),
        shutdown_tx: shutdown_tx.clone(),
        tasks: Mutex::new(Vec::new()),
    });

    // All cancellable preparation finishes before any worker is spawned.
    let snap = runtime.snapshot().await;
    let mut tasks = runtime.tasks.lock().await;
    // Accept loop
    let rt_accept = runtime.clone();
    let app_accept = app.clone();
    let mut rx_accept = shutdown_tx.subscribe();
    let accept_handle = tokio::spawn(async move {
        let subnet_desc = match rt_accept.allowed_subnet {
            Some((ip, plen)) => format!("开启 ({}/{})", ip, plen),
            None if strict_subnet_only => "本机回环免校验".to_string(),
            None => "已关闭".to_string(),
        };
        emit_log(
            &app_accept,
            "info",
            "wss-server",
            format!(
                "TLS 1.3 WSS 服务已启动: wss://{} (max_members={}, 子网准入校验: {}, fp={}...)",
                actual_addr,
                clamped_max,
                subnet_desc,
                &rt_accept.fingerprint[..12]
            ),
        );

        let slots = Arc::new(tokio::sync::Semaphore::new(MAX_ROOM_MEMBERS + 16));
        loop {
            tokio::select! {
                _ = rx_accept.changed() => break,
                res = listener.accept() => {
                    match res {
                        Ok((tcp_stream, remote_addr)) => {
                            let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
                            let deadline = tokio::time::Instant::now() + AUTH_TIMEOUT;
                            let acc = acceptor.clone();
                            let rt = rt_accept.clone();
                            let app_conn = app_accept.clone();
                            let conn_shutdown = rt_accept.shutdown_tx.subscribe();
                            let conn_task = tokio::spawn(async move {
                                let _slot = slot;
                                handle_host_client(
                                    tcp_stream,
                                    remote_addr,
                                    acc,
                                    rt,
                                    app_conn,
                                    conn_shutdown,
                                    deadline,
                                )
                                .await;
                            });
                            // Prune finished JoinHandles to prevent unbounded growth (B4)
                            let mut tasks = rt_accept.tasks.lock().await;
                            tasks.retain(|h| !h.is_finished());
                            tasks.push(conn_task);
                        }
                        Err(e) => {
                            emit_log(&app_accept, "error", "wss-server", format!("accept 异常: {}", e));
                            break;
                        }
                    }
                }
            }
        }
    });

    // 5s ping + 15s timeout sweeper
    let rt_ping = runtime.clone();
    let app_ping = app.clone();
    let mut rx_ping = shutdown_tx.subscribe();
    let host_ping_handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_ping.changed() => break,
                _ = interval.tick() => {
                    let ts = Utc::now().timestamp_millis() as u64;
                    let env = SignalEnvelope::new("ping", json!({ "ts": ts }));
                    let mut timed_out_peers: Vec<String> = Vec::new();
                    {
                        let mut st = rt_ping.state.write().await;
                        st.files.expire();
                        for (pid, peer) in &st.peers {
                            let elapsed = peer
                                .last_seen
                                .lock()
                                .map(|t| t.elapsed())
                                .unwrap_or(Duration::ZERO);
                            if elapsed > HEARTBEAT_TIMEOUT {
                                timed_out_peers.push(pid.clone());
                            } else {
                                let _ = peer.tx.send(env.clone());
                            }
                        }
                    }

                    if !timed_out_peers.is_empty() {
                        let removed: Vec<_> = {
                            let mut st = rt_ping.state.write().await;
                            timed_out_peers.into_iter().filter_map(|pid| {
                                st.remove_peer_locked(&pid).map(|peer| (pid, peer))
                            }).collect()
                        };
                        for (pid, peer) in removed {
                            if let Some(abort) = peer.abort_tx { let _ = abort.send(()); }
                            emit_log(&app_ping, "warn", "wss-server",
                                format!("成员 {} 心跳超时 (>15s)，已判定离线并移除", pid));
                        }
                        rt_ping.broadcast_room_state(&app_ping).await;
                    }
                }
            }
        }
    });

    // 3s bound adapter online monitor using spawn_blocking (W3)
    let app_net = app.clone();
    let watched_ip = bind_ip;
    let mut rx_net = shutdown_tx.subscribe();
    let mut activation = runtime.activated.subscribe();
    let net_watch_handle = tokio::spawn(async move {
        if activation.wait_for(|ready| *ready).await.is_err() { return; }
        emit_network_status(&app_net, true, "ok", "");
        let mut prev_ok = true;
        let mut interval = tokio::time::interval(ADAPTER_CHECK_INTERVAL);
        loop {
            tokio::select! {
                _ = rx_net.changed() => break,
                _ = interval.tick() => {
                    if let Ok(Ok(adapters)) = tokio::task::spawn_blocking(list_ipv4_adapters).await {
                        let is_up = adapters.iter().any(|a| a.ip == watched_ip && a.is_up);
                        if !is_up && prev_ok {
                            prev_ok = false;
                            let reason = format!(
                                "本机监听网卡 {} 已下线或被禁用，请检查 Radmin VPN 或网络连接",
                                watched_ip
                            );
                            emit_log(&app_net, "error", "network", &reason);
                            emit_network_status(&app_net, false, "adapter_down", reason);
                        } else if is_up && !prev_ok {
                            prev_ok = true;
                            emit_log(
                                &app_net,
                                "info",
                                "network",
                                format!("监听网卡 {} 已恢复在线", watched_ip),
                            );
                            emit_network_status(&app_net, true, "ok", "");
                        }
                    }
                }
            }
        }
    });

    {
        let avatar_host = runtime.clone();
        let avatar_app = app.clone();
        tasks.push(tokio::spawn(async move {
            while avatar_updates.changed().await.is_ok() {
                if let Ok(image) = super::super::avatar::read_local(avatar_host.storage.clone()).await {
                    let active = *avatar_host.activated.borrow();
                    avatar_host.set_avatar(active.then_some(&avatar_app), &avatar_host.local_peer_id, image).await;
                }
                if avatar_host.mode == ChannelMode::Persistent {
                    let store = avatar_host.storage.clone();
                    let id = avatar_host.channel_id.clone();
                    if let Ok(Ok(image)) = tokio::task::spawn_blocking(move || store.load_channel_avatar(&id)).await {
                        let active = *avatar_host.activated.borrow();
                        avatar_host.set_channel_avatar(active.then_some(&avatar_app), image).await;
                    }
                }
            }
        }));
        tasks.push(accept_handle);
        tasks.push(host_ping_handle);
        tasks.push(net_watch_handle);
    }

    drop(tasks);
    Ok((runtime, snap))
}
