#[test]
fn language_is_backward_compatible_and_normalized() {
    let mut legacy = serde_json::to_value(AppSettings::default()).unwrap();
    legacy.as_object_mut().unwrap().remove("language");
    let settings: AppSettings = serde_json::from_value(legacy).unwrap();
    assert_eq!(settings.language, "en");
    for (raw, expected) in [("ZH", "zh-CN"), (" zh-cn ", "zh-CN"), ("zh-CN", "zh-CN"), ("en", "en"), ("fr", "en")] {
        assert_eq!(AppSettings { language: raw.into(), ..settings.clone() }.sanitized().language, expected);
    }
}
use super::*;

#[test]
fn legacy_close_preferences_ask_and_remember_updates_only_the_close_action() {
    for minimize in [false, true] {
        let settings: AppSettings = serde_json::from_value(
            serde_json::json!({"minimize_to_tray_on_close": minimize})
        ).unwrap();
        assert_eq!(settings.close_action, CloseActionSetting::Ask);
        assert_eq!(settings.minimize_to_tray_on_close, minimize);
    }
    let path = std::env::temp_dir().join(format!("rinco-close-{}", Uuid::new_v4()));
    let store = JsonFileStorage::new(&path).unwrap();
    store.save_settings(&AppSettings { nickname: "Alice".into(), ..Default::default() }).unwrap();
    for action in [CloseActionSetting::Minimize, CloseActionSetting::Quit] {
        store.set_close_action(action).unwrap();
        let saved = store.load_settings().unwrap();
        assert_eq!(saved.close_action, action);
        assert_eq!(saved.nickname, "Alice");
    }
    fs::remove_dir_all(path).unwrap();
}

#[test]
fn json_file_storage_atomic_roundtrip_and_recent_rooms() {
    let temp_dir = std::env::temp_dir().join(format!("lan_voice_test_{}", Uuid::new_v4()));
    let storage = JsonFileStorage::new(&temp_dir).expect("create storage");

    let default_settings = storage.load_settings().expect("load default settings");
    assert_eq!(default_settings.mute_shortcut, "Ctrl+Shift+M");
    assert_eq!(default_settings.cert_mode, CertModeSetting::PersistentDevice);

    let updated = AppSettings {
        preferred_interface_ip: Some("26.10.1.2".to_string()),
        input_device_id: Some("mic-1".to_string()),
        output_device_id: Some("spk-1".to_string()),
        mute_shortcut: "Alt+M".to_string(),
        cert_mode: CertModeSetting::Ephemeral,
        input_gain: 1.5,
        output_volume: 1.75,
        default_unmuted_on_join: false,
        minimize_to_tray_on_close: false,
        auto_mute_on_lock: false,
        max_room_members: 6,
        nickname: "  测试昵称  ".to_string(),
        strict_subnet_only: false,
        echo_cancellation: false,
        noise_suppression: false,
        auto_gain_control: false,
        opus_low_latency: false,
        playout_delay_ms: 999,
        ..Default::default()
    };
    storage.save_settings(&updated).expect("save settings");

    let reloaded = storage.load_settings().expect("reload settings");
    assert_eq!(reloaded.playout_delay_ms, 200);
    assert!(!reloaded.echo_cancellation);
    assert_eq!(reloaded.preferred_interface_ip.as_deref(), Some("26.10.1.2"));
    assert_eq!(reloaded.mute_shortcut, "Alt+M");
    assert_eq!(reloaded.cert_mode, CertModeSetting::Ephemeral);
    assert!((reloaded.input_gain - 1.5).abs() < f32::EPSILON);
    assert!((reloaded.output_volume - 1.75).abs() < f32::EPSILON);
    assert!(!reloaded.default_unmuted_on_join);
    assert!(!reloaded.minimize_to_tray_on_close);
    assert!(!reloaded.auto_mute_on_lock);
    assert_eq!(reloaded.max_room_members, 6);
    assert_eq!(reloaded.nickname, "测试昵称");

    // Verify clamp bounds (0.0..=2.0 for volumes, 2..=10 for max_room_members)
    let out_of_bounds = AppSettings {
        input_gain: 5.0,
        output_volume: 3.5,
        max_room_members: 99,
        ..updated
    };
    storage.save_settings(&out_of_bounds).expect("save out of bounds");
    let clamped = storage.load_settings().expect("reload clamped");
    assert!((clamped.input_gain - 2.0).abs() < f32::EPSILON);
    assert!((clamped.output_volume - 2.0).abs() < f32::EPSILON);
    assert_eq!(clamped.max_room_members, 10);

    let negative_bounds = AppSettings {
        input_gain: -1.0,
        output_volume: -0.5,
        max_room_members: 1,
        ..out_of_bounds
    };
    storage.save_settings(&negative_bounds).expect("save negative");
    let clamped_neg = storage.load_settings().expect("reload negative");
    assert!((clamped_neg.input_gain - 0.0).abs() < f32::EPSILON);
    assert!((clamped_neg.output_volume - 0.0).abs() < f32::EPSILON);
    assert_eq!(clamped_neg.max_room_members, 2);

    for idx in 0..12 {
        storage
            .record_recent_room(RecentRoom {
                trusted_fingerprints: Vec::new(),
                invite_code: format!("lv1:code{}", idx),
                channel_id: format!("ch-{}", idx),
                host: "26.1.1.1".to_string(),
                port: 40000 + idx as u16,
                mode: ChannelMode::Ephemeral,
                last_used_at: "2026-12-05T12:00:00Z".to_string(),
            })
            .expect("record recent room");
    }
    let rooms = storage.load_recent_rooms().expect("load recent rooms");
    assert_eq!(rooms.len(), 10);
    assert_eq!(rooms[0].channel_id, "ch-11");

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn trusted_room_history_is_merged_bounded_and_removable() {
    use crate::network::{encode_invite, InvitePayload};
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let storage = JsonFileStorage::new(&dir).unwrap();
    let legacy = serde_json::json!({
        "channel_id":"ch_0123456789abcdef","host":"127.0.0.1","port":4000,
        "mode":"persistent","invite_code":"legacy","last_used_at":"now"
    });
    fs::write(&storage.path, serde_json::json!({"recent_rooms":[legacy]}).to_string()).unwrap();
    let mut room = storage.load_recent_rooms().unwrap().pop().unwrap();
    assert!(room.trusted_fingerprints.is_empty());
    for value in (0..10).chain([5]) {
        let fp = format!("{value:064x}");
        room.invite_code = encode_invite(&InvitePayload { v:2, mode:crate::storage::ChannelMode::Persistent,
            host:room.host.clone(), port:room.port, channel_id:room.channel_id.clone(), fp }).unwrap();
        storage.record_recent_room(room.clone()).unwrap();
    }
    let rooms = storage.load_recent_rooms().unwrap();
    let expected: Vec<_> = [5,9,8,7,6,4,3,2].iter().map(|n| format!("{n:064x}")).collect();
    assert_eq!(rooms[0].trusted_fingerprints, expected);
    assert_eq!(storage.remove_recent_room("unrelated").unwrap().len(), 1);
    storage.remove_recent_room(&room.channel_id).unwrap();
    assert!(storage.load_recent_rooms().unwrap().is_empty());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn legacy_settings_json_without_volume_fields_defaults_safely() {
    let temp_dir = std::env::temp_dir().join(format!("lan_voice_legacy_{}", Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).expect("mkdir");
    let legacy_json = r#"{
      "settings": {
        "preferred_interface_ip": "26.1.1.1",
        "input_device_id": null,
        "output_device_id": null,
        "mute_shortcut": "Ctrl+Shift+M",
        "cert_mode": "persistent_device"
      },
      "recent_rooms": []
    }"#;
    fs::write(temp_dir.join("stage0_state.json"), legacy_json).expect("write legacy");

    let storage = JsonFileStorage::new(&temp_dir).expect("open storage");
    let loaded = storage.load_settings().expect("load legacy");
    assert!((loaded.input_gain - 1.0).abs() < f32::EPSILON);
    assert!((loaded.output_volume - 1.0).abs() < f32::EPSILON);
    assert!(loaded.default_unmuted_on_join);
    assert!(loaded.minimize_to_tray_on_close);
    assert_eq!(loaded.close_action, CloseActionSetting::Ask);
    assert!(loaded.auto_mute_on_lock);
    assert_eq!(loaded.max_room_members, 10);
    assert_eq!(loaded.nickname, "");
    assert!(loaded.strict_subnet_only);
    assert!(loaded.echo_cancellation);
    assert!(loaded.noise_suppression);
    assert!(loaded.auto_gain_control);
    assert!(loaded.opus_low_latency);
    assert_eq!(loaded.playout_delay_ms, 20);

    let _ = fs::remove_dir_all(&temp_dir);
}
