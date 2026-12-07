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

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseActionSetting {
    #[default]
    Ask,
    Quit,
    Minimize,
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
    #[serde(default)]
    pub close_action: CloseActionSetting,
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
            close_action: CloseActionSetting::Ask,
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

    pub fn set_close_action(&self, action: CloseActionSetting) -> Result<(), String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        state.settings.close_action = action;
        self.write_state_atomic_unlocked(&state)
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
mod tests;
