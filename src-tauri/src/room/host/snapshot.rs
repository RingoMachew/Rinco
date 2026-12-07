use super::*;

impl HostRuntime {
    fn compute_mesh_warnings(st: &HostState, peers_list: &[PeerSummary]) -> Vec<MeshIsolationWarning> {
        let name_map: HashMap<&str, &str> = peers_list
            .iter()
            .map(|p| {
                let display = if p.nickname.is_empty() {
                    p.peer_id.as_str()
                } else {
                    p.nickname.as_str()
                };
                (p.peer_id.as_str(), display)
            })
            .collect();

        let mut pairs: BTreeSet<(String, String)> = BTreeSet::new();
        for (reporter, targets) in &st.mesh_reports {
            if !name_map.contains_key(reporter.as_str()) {
                continue;
            }
            for target in targets {
                if target == reporter || !name_map.contains_key(target.as_str()) {
                    continue;
                }
                if reporter < target {
                    pairs.insert((reporter.clone(), target.clone()));
                } else {
                    pairs.insert((target.clone(), reporter.clone()));
                }
            }
        }

        pairs
            .into_iter()
            .map(|(a, b)| MeshIsolationWarning {
                peer_a_name: name_map.get(a.as_str()).copied().unwrap_or(&a).to_string(),
                peer_b_name: name_map.get(b.as_str()).copied().unwrap_or(&b).to_string(),
                peer_a_id: a,
                peer_b_id: b,
            })
            .collect()
    }

    pub async fn snapshot(&self) -> RoomStateSnapshot {
        let st = self.state.read().await;
        self.snapshot_locked(&st)
    }

    fn snapshot_locked(&self, st: &HostState) -> RoomStateSnapshot {
        let (host_name, host_muted, host_deafened) = st.local_profile.clone();
        let mut peers = vec![PeerSummary {
            avatar_hash: st.avatars.local_hash.clone(),
            device_fp: Some(self.device_fp.clone()),
            peer_id: self.local_peer_id.clone(),
            role: "host".to_string(),
            capabilities: CAPABILITIES.iter().map(|s| s.to_string()).collect(),
            nickname: host_name,
            is_mic_muted: host_muted,
            is_deafened: host_deafened,
        }];
        let mut remote_peers: Vec<PeerSummary> =
            st.peers.values().map(|p| p.summary.clone()).collect();
        remote_peers.sort_by(|a, b| a.peer_id.cmp(&b.peer_id));
        peers.extend(remote_peers);

        let mesh_warnings = Self::compute_mesh_warnings(st, &peers);

        RoomStateSnapshot {
            audio_share: st.audio_share.snapshot(),
            channel_name: self.channel_name.clone(),
            channel_avatar_hash: st.avatars.channel_hash.clone(),
            show_member_count: st.show_member_count,
            active: true,
            signaling_reconnecting: false,
            role: "host".to_string(),
            channel_id: self.channel_id.clone(),
            host_instance_id: self.host_instance_id.clone(),
            local_peer_id: self.local_peer_id.clone(),
            mode: self.mode,
            generation: st.generation,
            max_members: st.max_members,
            password_protected: self.auth.is_password_protected(),
            invite_code: Some(self.invite_code.clone()),
            fingerprint: Some(self.fingerprint.clone()),
            listen_addr: Some(self.listen_addr.clone()),
            peers,
            mesh_warnings,
            last_rtt_ms: st.last_rtt_ms,
        }
    }

    pub async fn broadcast_room_state<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        self.broadcast_room_state_opt(Some(app)).await;
    }

    pub async fn broadcast_room_state_opt<R: tauri::Runtime>(&self, app: Option<&AppHandle<R>>) {
        let state = self.state.read().await;
        let snap = self.snapshot_locked(&state);
        let env = SignalEnvelope::new(
            "room_state",
            json!({
                "channel_id": snap.channel_id,
                "audio_share": snap.audio_share,
                "channel_name": snap.channel_name,
                "channel_avatar_hash": snap.channel_avatar_hash,
                "show_member_count": snap.show_member_count,
                "host_instance_id": snap.host_instance_id,
                "mode": snap.mode,
                "generation": snap.generation,
                "max_members": snap.max_members,
                "password_protected": snap.password_protected,
                "peers": snap.peers,
                "mesh_warnings": snap.mesh_warnings,
            }),
        );
        // Queue this exact snapshot before a later policy mutation can enqueue its revocations.
        for peer in state.peers.values().filter(|p| p.chat_ready) {
            let _ = peer.tx.send(env.clone());
        }
        drop(state);
        if let Some(app_handle) = app {
            emit_state(app_handle, &snap);
        }
    }

}
