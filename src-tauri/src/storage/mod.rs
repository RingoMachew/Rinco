use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use uuid::Uuid;
pub mod avatar;
mod sounds;
pub mod friends;
pub use friends::FriendRecord;
pub const MAX_SOUND_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelMode {
    Ephemeral,
    Persistent,
}

impl Default for ChannelMode {
    fn default() -> Self {
        Self::Ephemeral
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CertModeSetting {
    Ephemeral,
    PersistentDevice,
}

impl Default for CertModeSetting {
    fn default() -> Self {
        Self::PersistentDevice
    }
}

fn default_input_gain() -> f32 {
    1.0
}

fn default_output_volume() -> f32 {
    1.0
}

fn default_language() -> String {
    "en".to_owned()
}

fn default_true() -> bool {
    true
}

fn default_max_room_members() -> usize {
    10
}

fn default_playout_delay_ms() -> u32 {
    20
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    #[serde(default)]
    pub allow_friends_password_bypass: bool,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default = "default_true")]
    pub sound_effects_enabled: bool,
    #[serde(default = "Option::default")]
    pub custom_join_sound_name: Option<String>,
    pub preferred_interface_ip: Option<String>,
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub mute_shortcut: String,
    pub cert_mode: CertModeSetting,
    #[serde(default = "default_input_gain")]
    pub input_gain: f32,
    #[serde(default = "default_output_volume")]
    pub output_volume: f32,
    #[serde(default = "default_true")]
    pub default_unmuted_on_join: bool,
    #[serde(default = "default_true")]
    pub minimize_to_tray_on_close: bool,
    #[serde(default = "default_true")]
    pub auto_mute_on_lock: bool,
    #[serde(default = "default_max_room_members")]
    pub max_room_members: usize,
    #[serde(default)]
    pub nickname: String,
    #[serde(default = "default_true")]
    pub strict_subnet_only: bool,
    #[serde(default = "default_true")]
    pub echo_cancellation: bool,
    #[serde(default = "default_true")]
    pub noise_suppression: bool,
    #[serde(default = "default_true")]
    pub auto_gain_control: bool,
    #[serde(default = "default_true")]
    pub opus_low_latency: bool,
    #[serde(default = "default_playout_delay_ms")]
    pub playout_delay_ms: u32,
}

impl AppSettings {
    pub fn sanitized(mut self) -> Self {
        let lang = self.language.trim();
        self.language = if lang.eq_ignore_ascii_case("zh") || lang.eq_ignore_ascii_case("zh-CN") {
            "zh-CN".to_owned()
        } else {
            default_language()
        };
        self.input_gain = if self.input_gain.is_finite() {
            self.input_gain.clamp(0.0, 2.0)
        } else {
            1.0
        };
        self.output_volume = if self.output_volume.is_finite() {
            self.output_volume.clamp(0.0, 2.0)
        } else {
            1.0
        };
        self.max_room_members = self.max_room_members.clamp(2, 10);
        self.nickname = self.nickname.trim().chars().take(24).collect();
        self.custom_join_sound_name = self.custom_join_sound_name.and_then(|s| sounds::display_name(&s).ok());
        self.playout_delay_ms = self.playout_delay_ms.clamp(0, 200);
        self
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            preferred_interface_ip: None,
            input_device_id: None,
            output_device_id: None,
            mute_shortcut: "Ctrl+Shift+M".to_string(),
            cert_mode: CertModeSetting::PersistentDevice,
            input_gain: 1.0,
            output_volume: 1.0,
            default_unmuted_on_join: true,
            minimize_to_tray_on_close: true,
            auto_mute_on_lock: true,
            max_room_members: 10,
            nickname: String::new(),
            allow_friends_password_bypass: false,
            language: default_language(),
            sound_effects_enabled: true,
            custom_join_sound_name: None,
            strict_subnet_only: true,
            echo_cancellation: true,
            noise_suppression: true,
            auto_gain_control: true,
            opus_low_latency: true,
            playout_delay_ms: 20,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentRoom {
    pub invite_code: String,
    pub channel_id: String,
    pub host: String,
    pub port: u16,
    pub mode: ChannelMode,
    pub last_used_at: String,
    #[serde(default)]
    pub trusted_fingerprints: Vec<String>,
}

fn normalized_fingerprints(entries: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut trusted = Vec::new();
    for fp in entries {
        if fp.len() == 64 && fp.bytes().all(|b| b.is_ascii_hexdigit()) {
            let fp = fp.to_ascii_lowercase();
            if !trusted.contains(&fp) {
                trusted.push(fp);
                if trusted.len() == 8 { break; }
            }
        }
    }
    trusted
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct PersistedState {
    // Publish the new fixed sound slot and display name in one atomic settings update.
    sound_slot_b: bool,
    settings: AppSettings,
    recent_rooms: Vec<RecentRoom>,
}

pub trait StorageBackend: Send + Sync {
    fn load_friends(&self) -> Result<Vec<FriendRecord>, String> {
        Ok(Vec::new())
    }
    fn upsert_friend(&self, _fp: &str, _nickname: &str) -> Result<FriendRecord, String> {
        Err("Friends unavailable".into())
    }
    fn update_friend(
        &self,
        _fp: &str,
        _note: Option<String>,
        _volume: Option<f32>,
    ) -> Result<FriendRecord, String> {
        Err("Friends unavailable".into())
    }
    fn remove_friend(&self, _fp: &str) -> Result<(), String> {
        Err("Friends unavailable".into())
    }
    fn load_settings(&self) -> Result<AppSettings, String>;
    fn save_settings(&self, settings: &AppSettings) -> Result<(), String>;
    fn load_recent_rooms(&self) -> Result<Vec<RecentRoom>, String>;
    fn record_recent_room(&self, room: RecentRoom) -> Result<Vec<RecentRoom>, String>;
    fn remove_recent_room(&self, channel_id: &str) -> Result<Vec<RecentRoom>, String>;
}

pub struct JsonFileStorage {
    avatar_updates: tokio::sync::watch::Sender<()>,
    base_dir: PathBuf,
    path: PathBuf,
    lock: Mutex<bool>,
    writer_available: Condvar,
}

// Reserve one complete read-modify-rename transaction; the mutex itself is
// released before any filesystem operation. Readers see either atomic snapshot.
struct WritePermit<'a>(&'a JsonFileStorage);
impl Drop for WritePermit<'_> {
    fn drop(&mut self) {
        *self.0.lock.lock().unwrap() = false;
        self.0.writer_available.notify_one();
    }
}

impl JsonFileStorage {
    fn reserve_writer(&self) -> Result<WritePermit<'_>, String> {
        let busy = self.lock.lock().map_err(|_| "Storage lock unavailable")?;
        let mut busy = self.writer_available.wait_while(busy, |busy| *busy)
            .map_err(|_| "Storage lock unavailable")?;
        *busy = true;
        Ok(WritePermit(self))
    }

    pub fn new(base_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(base_dir)
            .map_err(|e| format!("创建存储目录失败 ({}): {}", base_dir.display(), e))?;
        Ok(Self {
            avatar_updates: tokio::sync::watch::channel(()).0,
            base_dir: base_dir.to_path_buf(),
            path: base_dir.join("stage0_state.json"),
            lock: Mutex::new(false),
            writer_available: Condvar::new(),
        })
    }

    pub fn monitors_dir(&self) -> PathBuf {
        self.base_dir.join("monitors")
    }

    pub fn append_monitor_line(&self, session_id: &str, json_line: &str) -> Result<String, String> {
        let _permit = self.reserve_writer()?;
        let dir = self.monitors_dir();
        fs::create_dir_all(&dir)
            .map_err(|e| format!("创建监视器日志目录失败 ({}): {}", dir.display(), e))?;

        let safe_id: String = session_id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let file_name = if safe_id.is_empty() {
            "call_monitor_default.jsonl".to_string()
        } else {
            format!("call_monitor_{}.jsonl", safe_id)
        };
        let target = dir.join(file_name);

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target)
            .map_err(|e| format!("打开监视器日志文件失败 ({}): {}", target.display(), e))?;
        writeln!(file, "{}", json_line.trim_end())
            .map_err(|e| format!("写入监视器日志失败: {}", e))?;

        Ok(target.to_string_lossy().to_string())
    }

    fn read_state_unlocked(&self) -> Result<PersistedState, String> {
        if !self.path.exists() {
            return Ok(PersistedState::default());
        }
        let raw = fs::read_to_string(&self.path)
            .map_err(|e| format!("读取配置文件失败 ({}): {}", self.path.display(), e))?;
        if raw.trim().is_empty() {
            return Ok(PersistedState::default());
        }
        let mut state = serde_json::from_str::<PersistedState>(&raw)
            .map_err(|e| format!("解析配置文件失败 ({}): {}", self.path.display(), e))?;
        for room in &mut state.recent_rooms {
            let entries = core::mem::take(&mut room.trusted_fingerprints);
            room.trusted_fingerprints = normalized_fingerprints(entries);
        }
        Ok(state)
    }

    fn write_state_atomic_unlocked(&self, state: &PersistedState) -> Result<(), String> {
        Self::write_json_atomic(&self.path, state)
    }

    fn write_json_atomic(path: &Path, state: &impl Serialize) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建父目录失败 ({}): {}", parent.display(), e))?;
        }
        let serialized = serde_json::to_string_pretty(state)
            .map_err(|e| format!("序列化配置失败: {}", e))?;

        let tmp_name = format!(
            "{}.tmp.{}",
            path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("state.json"),
            Uuid::new_v4()
        );
        let tmp_path = path.with_file_name(tmp_name);

        {
            let mut file = fs::File::create(&tmp_path)
                .map_err(|e| format!("创建临时文件失败 ({}): {}", tmp_path.display(), e))?;
            file.write_all(serialized.as_bytes())
                .map_err(|e| format!("写入临时文件失败: {}", e))?;
            file.sync_all()
                .map_err(|e| format!("刷新临时文件到磁盘失败: {}", e))?;
        }

        fs::rename(&tmp_path, path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!(
                "原子替换配置文件失败 ({} -> {}): {}",
                tmp_path.display(),
                path.display(),
                e
            )
        })
    }
}

impl StorageBackend for JsonFileStorage {
    fn load_friends(&self) -> Result<Vec<FriendRecord>, String> {
        self.read_friends()
    }
    fn upsert_friend(&self, fp: &str, nickname: &str) -> Result<FriendRecord, String> {
        self.remember_friend(fp, nickname, false)
    }
    fn update_friend(&self, fp: &str, note: Option<String>, volume: Option<f32>) -> Result<FriendRecord, String> {
        self.edit_friend(fp, note, volume)
    }
    fn remove_friend(&self, fp: &str) -> Result<(), String> {
        self.mutate_friends(|rows| {
            rows.retain(|r| r.device_fp != fp);
            Ok(())
        })
    }
    fn load_settings(&self) -> Result<AppSettings, String> {
        Ok(self.read_state_unlocked()?.settings.sanitized())
    }

    fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        let name = state.settings.custom_join_sound_name.take().and_then(|s| sounds::display_name(&s).ok());
        state.settings = settings.clone().sanitized();
        state.settings.custom_join_sound_name = name;
        self.write_state_atomic_unlocked(&state)
    }

    fn load_recent_rooms(&self) -> Result<Vec<RecentRoom>, String> {
        Ok(self.read_state_unlocked()?.recent_rooms)
    }

    fn record_recent_room(&self, mut room: RecentRoom) -> Result<Vec<RecentRoom>, String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        let current = crate::network::decode_invite(&room.invite_code).ok()
            .filter(|invite| invite.channel_id == room.channel_id).map(|invite| invite.fp);
        let previous = state.recent_rooms.iter().filter(|r| r.channel_id == room.channel_id)
            .flat_map(|r| r.trusted_fingerprints.iter().cloned());
        room.trusted_fingerprints = normalized_fingerprints(current.into_iter().chain(previous));
        state
            .recent_rooms
            .retain(|existing| existing.channel_id != room.channel_id);
        state.recent_rooms.insert(0, room);
        state.recent_rooms.truncate(10);
        self.write_state_atomic_unlocked(&state)?;
        Ok(state.recent_rooms)
    }

    fn remove_recent_room(&self, channel_id: &str) -> Result<Vec<RecentRoom>, String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        state.recent_rooms.retain(|room| room.channel_id != channel_id);
        self.write_state_atomic_unlocked(&state)?;
        Ok(state.recent_rooms)
    }
}

#[cfg(test)]
mod tests {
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
}
