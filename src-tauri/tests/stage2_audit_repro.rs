use rinco_lib::room::{client::join_room_runtime, host::start_host_runtime};
use rinco_lib::security::CertMode;
use rinco_lib::storage::{AppSettings, ChannelMode, JsonFileStorage, StorageBackend};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::time::timeout;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("rinco-stage2-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_blank_history_entry_is_not_exposed_as_a_trusted_fingerprint() {
    let dir = Fixture::new();
    let store = JsonFileStorage::new(&dir.0).unwrap();
    let room = serde_json::json!({
        "channel_id":"ch_0123456789abcdef", "mode":"persistent",
        "invite_code":"legacy", "host":"127.0.0.1", "port":12000,
        "last_used_at":"2026-01-01", "trusted_fingerprints":[""]
    });
    fs::write(dir.0.join("stage0_state.json"), serde_json::json!({"recent_rooms":[room]}).to_string()).unwrap();
    let rooms = store.load_recent_rooms().unwrap();
    assert_eq!(rooms.len(), 1);
    assert!(rooms[0].trusted_fingerprints.is_empty(), "loaded trust history: {:?}", rooms[0].trusted_fingerprints);
    let mut room = room;
    let valid: Vec<String> = (10..20).map(|n| format!("{n:064x}")).collect();
    let mut history = vec![valid[0].to_uppercase(), String::new(), "z".repeat(64)];
    history.extend(valid.iter().cloned());
    room["trusted_fingerprints"] = serde_json::json!(history);
    fs::write(dir.0.join("stage0_state.json"), serde_json::json!({"recent_rooms":[room]}).to_string()).unwrap();
    assert_eq!(store.load_recent_rooms().unwrap()[0].trusted_fingerprints, valid[..8]);
}

#[test]
fn failed_write_releases_permit_and_parallel_appends_complete() {
    let dir = Fixture::new();
    let store = Arc::new(JsonFileStorage::new(&dir.0).unwrap());
    let path = dir.0.join("stage0_state.json");
    fs::write(&path, "{").unwrap();
    assert!(store.save_settings(&AppSettings::default()).is_err());
    fs::write(&path, "{}").unwrap();
    let gate = Arc::new(Barrier::new(4));
    let (tx, rx) = std::sync::mpsc::channel();
    for i in 0..4 {
        let (store, gate, tx) = (store.clone(), gate.clone(), tx.clone());
        std::thread::spawn(move || {
            gate.wait();
            let result = store.append_monitor_line("audit", &i.to_string());
            let _ = tx.send(result);
        });
    }
    drop(tx);
    for _ in 0..4 {
        rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    }
    let content = fs::read_to_string(store.monitors_dir().join("call_monitor_audit.jsonl")).unwrap();
    let mut records: Vec<_> = content.lines().collect();
    records.sort_unstable();
    assert_eq!(records, ["0", "1", "2", "3"]);
}

#[tokio::test]
async fn shutdown_closes_the_inflight_reconnect_socket() {
    timeout(Duration::from_secs(10), async {
        let dir = Fixture::new();
        let app = tauri::test::mock_app();
        let (host, _) = start_host_runtime(app.handle().clone(), Arc::new(JsonFileStorage::new(&dir.0).unwrap()), "127.0.0.1".into(),
            0, CertMode::Ephemeral, ChannelMode::Ephemeral, 3, "Host".into(), None, true, Default::default())
            .await.unwrap();
        let (peer, _) = join_room_runtime(app.handle().clone(), host.invite_code.clone(),
            "Alice".into(), None).await.unwrap();
        host.shutdown().await;
        while !peer.state.read().await.signaling_reconnecting {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let listener = TcpListener::bind(&host.listen_addr).await.unwrap();
        peer.trigger_reconnect();
        let (mut pending, _) = listener.accept().await.unwrap();
        // A ClientHello is on the wire; the normal client is now waiting for TLS.
        let mut first = [0u8; 1];
        pending.read_exact(&mut first).await.unwrap();
        assert_eq!(first[0], 22);
        peer.shutdown().await;
        let mut rest = Vec::new();
        timeout(Duration::from_secs(1), pending.read_to_end(&mut rest)).await.unwrap().unwrap();
        assert!(timeout(Duration::from_millis(2300), listener.accept()).await.is_err());
    }).await.expect("bounded reconnect/shutdown observation");
}
