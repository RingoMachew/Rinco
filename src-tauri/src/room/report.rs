use super::protocol::*;
use std::hash::{BuildHasher, RandomState};
use tauri::{AppHandle, Emitter, Runtime};

// A process-keyed comparison detects the room secret inside a short note
// without retaining another plaintext password or invoking Argon2 for reports.
pub struct ReportSecret {
    key: RandomState,
    len: usize,
    tag: u64,
}
impl ReportSecret {
    pub(super) fn new(password: Option<&str>) -> Option<Self> {
        let bytes = password.filter(|s| !s.is_empty())?.as_bytes();
        let key = RandomState::new();
        Some(Self {
            len: bytes.len(),
            tag: key.hash_one(bytes),
            key,
        })
    }
    fn appears_in(&self, text: &str) -> bool {
        text.as_bytes()
            .windows(self.len)
            .any(|w| self.key.hash_one(w) == self.tag)
    }
}

fn contains_report_path(note: &str) -> bool {
    if note.contains('\\') { return true; }
    note.split(|c: char| !c.is_alphanumeric() && !matches!(c, '/' | ':' | '.' | '-' | '_' | '~'))
        .any(|token| {
            let Some((left, right)) = token.trim_end_matches('.').split_once('/') else { return false };
            let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            // Absolute paths have an empty left side. Relative paths can also
            // appear in prose; two numeric components are an ordinary fraction.
            !(digits(left) && digits(right))
        })
}

pub(super) fn clean_note(raw: &str, secret: Option<&ReportSecret>) -> Result<String, String> {
    let clean: String = raw.chars().filter(|c| !c.is_control()).collect();
    let text: String = clean.trim().chars().take(160).collect();
    let lower = clean.to_lowercase();
    if contains_report_path(&clean) || lower.contains("password") || lower.contains("passwd") ||
        lower.contains("pwd") || lower.contains("candidate:") || lower.contains("file:") ||
        lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '=' && c != ':')
            .any(|word| matches!(word.as_bytes(), [drive, b':', _, ..] | [drive, b'=', ..] if drive.is_ascii_alphabetic())) ||
        secret.is_some_and(|s| s.appears_in(&text)) {
        return Err("Remove credentials, session descriptions and file paths from the note.".into());
    }
    Ok(text)
}

impl MemberReportMetrics {
    pub(super) fn sanitized(mut self) -> Self {
        self.packet_loss_pct = self
            .packet_loss_pct
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(0., 100.));
        self.jitter_ms = self.jitter_ms.filter(|n| n.is_finite()).map(|n| n.max(0.));
        if !matches!(
            self.ice_state.as_str(),
            "idle"
                | "new"
                | "checking"
                | "connected"
                | "completed"
                | "disconnected"
                | "failed"
                | "closed"
        ) {
            self.ice_state = "unknown".into();
        }
        if !matches!(
            self.media_path_status.as_str(),
            "idle" | "connecting" | "verified_radmin" | "unverified" | "network_changed"
        ) {
            self.media_path_status = "unknown".into();
        }
        self
    }
}

pub(super) async fn receive<R: Runtime>(
    host: &super::host::HostRuntime,
    app: &AppHandle<R>,
    sender: &str,
    payload: &serde_json::Value,
    secret: Option<&ReportSecret>,
) {
    let Ok(metrics) = serde_json::from_value::<MemberReportMetrics>(payload["metrics"].clone())
    else {
        return;
    };
    let nickname = {
        let mut state = host.state.write().await;
        let Some(peer) = state.peers.get_mut(sender) else {
            return;
        };
        if peer
            .last_report
            .is_some_and(|time| time.elapsed() < std::time::Duration::from_secs(15))
        {
            drop(state);
            emit_log(
                app,
                "debug",
                "member-report",
                "Dropped report during member cooldown",
            );
            return;
        }
        peer.last_report = Some(std::time::Instant::now());
        peer.summary.nickname.clone()
    };
    let event = MemberReportEvent {
        id: uuid::Uuid::new_v4().to_string(),
        ts: chrono::Utc::now().to_rfc3339(),
        from_peer_id: sender.to_owned(),
        from_nickname: clean_note(&nickname, secret).unwrap_or_else(|_| sender.into()),
        note: clean_note(payload["note"].as_str().unwrap_or(""), secret).unwrap_or_default(),
        metrics: metrics.sanitized(),
        host_instance_id: host.host_instance_id.clone(),
    };
    let _ = app.emit("room://member-report", &event);
    emit_log(
        app,
        "info",
        "member-report",
        format!("Received issue report from {}", sender),
    );
}

#[cfg(test)]
mod tests {
    use super::super::{client::join_room_runtime, host::start_host_runtime};
    use super::*;
    use crate::{security::CertMode, storage::ChannelMode};
    use serde_json::json;
    use tauri::{test::mock_app, Listener};
    use tokio::time::{timeout, Duration};

    #[test]
    fn private_material_is_excluded_from_notes() {
        let secret = ReportSecret::new(Some("sample-secret"));
        for note in [
            "sample-secret dropped",
            "pwd=anything",
            "/home/device/log",
            r"C:\\audio\\log",
            "C:/audio/log",
            r"\\server\share",
            "file:log.txt",
            "v=0\r\nm=audio 9 RTP/AVP",
            "candidate:123",
            "a=ice-ufrag:private",
        ] {
            assert!(clean_note(note, secret.as_ref()).is_err());
        }
        assert_eq!(
            clean_note("  Audio cutting out  ", secret.as_ref()).unwrap(),
            "Audio cutting out"
        );
        assert_eq!(
            clean_note("Audio: choppy", secret.as_ref()).unwrap(),
            "Audio: choppy"
        );
        for note in ["Audio drops 1/2 the time", "Audio is 50/50."] {
            assert_eq!(clean_note(note, secret.as_ref()).unwrap(), note);
        }
    }

    #[tokio::test]
    async fn host_emits_only_sanitized_authenticated_reports_with_per_member_cooldown() {
        let app = mock_app();
        let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
        app.listen("room://member-report", move |e| {
            let _ = tx.send(serde_json::from_str::<MemberReportEvent>(e.payload()).unwrap());
        });
        let (host, _) = start_host_runtime(
            app.handle().clone(),
            super::super::test_store(app.handle()),
            "127.0.0.1".into(),
            0,
            CertMode::Ephemeral,
            ChannelMode::Ephemeral,
            4,
            "Host".into(),
            None,
            true,
            Default::default(),
        )
        .await
        .unwrap();
        let join = |nick: &str| {
            join_room_runtime(
                app.handle().clone(),
                host.invite_code.clone(),
                nick.into(),
                None,
            )
        };
        let (a, _) = join("Alice").await.unwrap();
        let (b, _) = join("Bob").await.unwrap();
        let report = SignalEnvelope::new(
            "member_report",
            json!({
                "from_peer_id":"ignored","from_nickname":"ignored","note": format!("  ok\n{}","音".repeat(200)),
                "metrics":{"rtt_ms":40,"packet_loss_pct":130,"jitter_ms":-2,"ice_state":"random sensitive text","media_path_status":"unverified"}
            }),
        );
        a.send_envelope(report.clone()).unwrap();
        let first = timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.from_peer_id, a.local_peer_id());
        assert_eq!(first.from_nickname, "Alice");
        assert_eq!(first.note, format!("ok{}", "音".repeat(158)));
        assert_eq!(first.metrics.packet_loss_pct, Some(100.0));
        assert_eq!(first.metrics.jitter_ms, Some(0.0));
        assert_eq!(first.metrics.ice_state, "unknown");
        a.send_envelope(report.clone()).unwrap();
        b.send_envelope(report).unwrap();
        let second = timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second.from_peer_id, b.local_peer_id());
        assert!(timeout(Duration::from_millis(200), events.recv())
            .await
            .is_err());
        a.shutdown().await;
        b.shutdown().await;
        host.shutdown().await;
    }
}
