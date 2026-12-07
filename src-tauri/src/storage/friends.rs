use super::{default_output_volume, JsonFileStorage};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, io::ErrorKind};

pub fn valid_device_fp(fp: &str) -> bool {
    fp.len() == 64
        && fp
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn clean_label(s: &str, max: usize) -> String {
    s.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect::<String>()
        .trim()
        .to_owned()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FriendRecord {
    pub device_fp: String,
    pub nickname: String,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_output_volume")]
    pub preferred_volume: f32,
    pub added_at: String,
    #[serde(default)]
    pub last_seen_at: Option<String>,
}

fn volume(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 2.0)
    } else {
        default_output_volume()
    }
}

impl JsonFileStorage {
    pub(super) fn read_friends(&self) -> Result<Vec<FriendRecord>, String> {
        let bytes = match fs::read(self.base_dir.join("friends.json")) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.to_string()),
        };
        let entries: Vec<serde_json::Value> =
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let mut records: Vec<FriendRecord> = entries
            .into_iter()
            .filter_map(|entry| serde_json::from_value(entry).ok())
            .collect();
        let mut seen = HashSet::new();
        records.retain_mut(|r| {
            if !valid_device_fp(&r.device_fp)
                || DateTime::parse_from_rfc3339(&r.added_at).is_err()
                || !seen.insert(r.device_fp.clone())
            {
                return false;
            }
            r.nickname = clean_label(&r.nickname, 24);
            r.note = clean_label(&r.note, 32);
            r.preferred_volume = volume(r.preferred_volume);
            r.last_seen_at = r
                .last_seen_at
                .take()
                .filter(|s| DateTime::parse_from_rfc3339(s).is_ok());
            true
        });
        Ok(records)
    }

    pub(super) fn mutate_friends<T>(
        &self,
        change: impl FnOnce(&mut Vec<FriendRecord>) -> Result<T, String>,
    ) -> Result<T, String> {
        let _permit = self.reserve_writer()?;
        let mut rows = self.read_friends()?;
        let result = change(&mut rows)?;
        Self::write_json_atomic(&self.base_dir.join("friends.json"), &rows)?;
        Ok(result)
    }

    pub fn remember_seen_friend(&self, fp: &str, nickname: &str) -> Result<FriendRecord, String> {
        self.remember_friend(fp, nickname, true)
    }

    pub(super) fn remember_friend(
        &self,
        fp: &str,
        nickname: &str,
        seen: bool,
    ) -> Result<FriendRecord, String> {
        if !valid_device_fp(fp) {
            return Err("Invalid device fingerprint".into());
        }
        self.mutate_friends(|rows| {
            let now = Utc::now().to_rfc3339();
            if let Some(row) = rows.iter_mut().find(|r| r.device_fp == fp) {
                row.nickname = clean_label(nickname, 24);
                if seen {
                    row.last_seen_at = Some(now);
                }
                return Ok(row.clone());
            }
            let row = FriendRecord {
                device_fp: fp.into(),
                nickname: clean_label(nickname, 24),
                note: String::new(),
                preferred_volume: default_output_volume(),
                added_at: now.clone(),
                last_seen_at: seen.then_some(now),
            };
            rows.push(row.clone());
            Ok(row)
        })
    }

    pub(super) fn edit_friend(
        &self,
        fp: &str,
        note: Option<String>,
        preferred_volume: Option<f32>,
    ) -> Result<FriendRecord, String> {
        self.mutate_friends(|rows| {
            let row = rows
                .iter_mut()
                .find(|r| r.device_fp == fp)
                .ok_or("Friend not found")?;
            if let Some(v) = note {
                row.note = clean_label(&v, 32);
            }
            if let Some(v) = preferred_volume {
                row.preferred_volume = volume(v);
            }
            Ok(row.clone())
        })
    }

    pub fn device_identity(&self) -> Result<crate::security::DeviceIdentity, String> {
        let _permit = self.reserve_writer()?;
        crate::security::load_or_create_identity(
            crate::security::CertMode::PersistentDevice,
            &self.base_dir,
            &[],
        )
    }

    pub fn set_friends_bypass(&self, enabled: bool) -> Result<(), String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        state.settings.allow_friends_password_bypass = enabled;
        self.write_state_atomic_unlocked(&state)
    }
}
