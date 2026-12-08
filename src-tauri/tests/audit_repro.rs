use rinco_lib::network::{decode_invite, encode_invite, InvitePayload};
use rinco_lib::room::auth::RoomAuthenticator;
use rinco_lib::room::host::{HostRuntime, HostState};
use rinco_lib::storage::{AppSettings, ChannelMode};
use std::sync::Arc;
use tokio::sync::{watch, Mutex, RwLock};
// Crate-relative imports used by the unmodified room module in the lock probe.
use rinco_lib::{network, security, storage};

#[tokio::test]
async fn shutdown_releases_tasks_mutex_before_waiting_on_state() {
    let host = HostRuntime {
        channel_name: None,
        report_secret: None, device_fp: "00".repeat(32),
        storage: Arc::new(crate::storage::JsonFileStorage::new(::std::path::Path::new(".")).unwrap()),
        activated: watch::channel(true).0,
        channel_id: "audit".into(),
        host_instance_id: "host-instance".into(),
        local_peer_id: "host".into(),
        mode: ChannelMode::Ephemeral,
        invite_code: String::new(),
        fingerprint: String::new(),
        listen_addr: String::new(),
        allowed_subnet: None,
        auth: Arc::new(RoomAuthenticator::passwordless()),
        rate_limiter: Default::default(),
        state: RwLock::new(HostState {
            audio_share: Default::default(),
            show_member_count: true,
            avatars: Default::default(),
            files: Default::default(),
            host_chat_window: Default::default(),
            friend_requests: Default::default(), pending_handover: None, transferring: false,
            max_members: 2,
            local_profile: ("host".into(), true, false),
            mesh_reports: Default::default(),
            peers: Default::default(),
            generation: 1,
            last_rtt_ms: None,
        }),
        shutdown_tx: watch::channel(false).0,
        tasks: Mutex::new(Vec::new()),
    };
    let reader = host.state.read().await;
    let mut shutdown = Box::pin(host.shutdown());
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    let tasks_available = host.tasks.try_lock().is_ok();
    drop(reader);
    shutdown.await;
    assert!(tasks_available, "tasks mutex held while state.write() is pending");
}

#[test]
#[allow(dead_code, unnameable_test_items)]
fn settings_read_performs_disk_io_without_storage_mutex() {
    // Compile the original storage module with one forwarding filesystem probe.
    // try_lock observes the real mutex synchronously during the real file read.
    mod observed {
        include!("../src/storage/mod.rs");
        thread_local! {
            static STORAGE: ::std::cell::RefCell<Option<::std::rc::Rc<JsonFileStorage>>> =
                Default::default();
            static LOCKED: ::std::cell::Cell<Option<bool>> = const { ::std::cell::Cell::new(None) };
        }
        mod std {
            pub use ::std::{env, io, path, sync};
            pub mod fs {
                pub use ::std::fs::*;
                pub fn read_to_string(path: &::std::path::Path) -> ::std::io::Result<String> {
                    let content = ::std::fs::read_to_string(path)?;
                    super::super::STORAGE.with_borrow(|slot| {
                        let busy = slot.as_ref().unwrap().lock.try_lock().is_err();
                        super::super::LOCKED.set(Some(busy));
                    });
                    Ok(content)
                }
            }
        }
        pub fn run(path: &::std::path::Path) -> Option<bool> {
            let storage = ::std::rc::Rc::new(JsonFileStorage::new(path).unwrap());
            ::std::fs::write(path.join("stage0_state.json"), "{}").unwrap();
            STORAGE.set(Some(storage.clone()));
            storage.load_settings().unwrap();
            STORAGE.set(None);
            LOCKED.take()
        }
    }
    let dir = std::env::temp_dir().join(format!("rinco-audit-{}", uuid::Uuid::new_v4()));
    let observed = observed::run(&dir);
    std::fs::remove_file(dir.join("stage0_state.json")).unwrap();
    std::fs::remove_dir(dir).unwrap();
    assert_eq!(observed, Some(false), "storage mutex occupied inside read_to_string");
}

#[test]
fn bounded_invite_edits_are_rejected_and_settings_extremes_are_sanitized() {
    let payload = InvitePayload {
        v: 1,
        mode: ChannelMode::Ephemeral,
        host: "127.0.0.1".into(),
        port: 1234,
        channel_id: "ch_0123456789abcdef".into(),
        fp: "ab".repeat(32),
    };
    let code = encode_invite(&payload).unwrap();
    assert_eq!(decode_invite(&code).unwrap().fp, payload.fp);
    for end in 0..code.len() {
        assert!(decode_invite(&code[..end]).is_err());
    }
    for invalid in ["lv2:☃", "lv1:_w", "lv1:!", "lv2:=", "lv1:e30"] {
        assert!(decode_invite(invalid).is_err());
    }
    let settings = AppSettings {
        input_gain: f32::NAN,
        output_volume: f32::INFINITY,
        nickname: "猫".repeat(256),
        ..Default::default()
    }.sanitized();
    assert_eq!((settings.input_gain, settings.output_volume), (1.0, 1.0));
    assert_eq!(settings.nickname.chars().count(), 24);
}

#[test]
fn corrupt_settings_return_errors_and_preserve_the_original_file() {
    use storage::{JsonFileStorage, StorageBackend};
    let dir = std::env::temp_dir().join(format!("rinco-audit-{}", uuid::Uuid::new_v4()));
    let storage = JsonFileStorage::new(&dir).unwrap();
    let path = dir.join("stage0_state.json");
    std::fs::write(&path, "{").unwrap();
    let read = storage.load_settings();
    let save = storage.save_settings(&AppSettings::default());
    let preserved = std::fs::read_to_string(&path).unwrap();
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(dir).unwrap();
    assert!(read.unwrap_err().contains("解析配置文件失败"));
    assert!(save.unwrap_err().contains("解析配置文件失败"));
    assert_eq!(preserved, "{");
}

#[tokio::test]
#[allow(dead_code, unnameable_test_items)]
async fn room_manager_releases_session_mutex_before_pending_host_read() {
    // Compile the unchanged module in this scope to observe its private mutex.
    mod observed {
        include!("../src/room/mod.rs");
        pub async fn run() -> bool {
            let host = Arc::new(HostRuntime {
                channel_name: None,
                report_secret: None,
                device_fp: "00".repeat(32),
                storage: Arc::new(crate::storage::JsonFileStorage::new(::std::path::Path::new(".")).unwrap()),
                activated: tokio::sync::watch::channel(true).0,
                channel_id: "audit".into(), host_instance_id: "instance".into(),
                local_peer_id: "host".into(), mode: ChannelMode::Ephemeral,
                invite_code: String::new(), fingerprint: String::new(),
                listen_addr: String::new(), allowed_subnet: None,
                auth: Arc::new(auth::RoomAuthenticator::passwordless()),
                rate_limiter: Default::default(),
                state: tokio::sync::RwLock::new(host::HostState {
                    audio_share: Default::default(),
                    show_member_count: true,
                    avatars: Default::default(),
                    files: Default::default(),
                    host_chat_window: Default::default(),
                    friend_requests: Default::default(), pending_handover: None, transferring: false,
                    max_members: 2, local_profile: ("host".into(), true, false),
                    mesh_reports: Default::default(), peers: Default::default(),
                    generation: 1, last_rtt_ms: None,
                }),
                tasks: Mutex::new(Vec::new()),
                shutdown_tx: tokio::sync::watch::channel(false).0,
            });
            let manager = RoomManager::new(host.storage.clone());
            *manager.session.lock().await = ActiveSession::Host(host.clone());
            let state_writer = host.state.write().await;
            let mut send = Box::pin(manager.send_rtc_signal(
                "ice".into(), "offline-peer".into(), 1, Value::Null,
            ));
            assert!(futures_util::poll!(&mut send).is_pending());
            let session_available = manager.session.try_lock().is_ok();
            drop(state_writer);
            assert!(send.await.unwrap_err().contains("不在线"));
            session_available
        }
    }
    assert!(observed::run().await, "session mutex held while host.state.read() is pending");
}

#[test]
#[allow(dead_code, unnameable_test_items)]
fn an_expired_failure_history_does_not_penalize_a_returning_user() {
    mod observed {
        include!("../src/room/auth.rs");
        pub fn retry_after_idle() -> Option<u64> {
            let limiter = IpRateLimiter::new();
            let ip = IpAddr::from([127, 0, 0, 1]);
            assert_eq!(limiter.record_failure(ip), None);
            assert_eq!(limiter.record_failure(ip), None);
            let last = limiter.entries.lock().unwrap().get(&ip).unwrap().last_attempt;
            assert_eq!(limiter.check_at(ip, last + Duration::from_secs(301)), Ok(()));
            limiter.record_failure(ip)
        }
    }
    assert_eq!(observed::retry_after_idle(), None, "first failure after 301s idle");
}
