use super::JsonFileStorage;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read},
    path::Path,
};

pub const MAX_BYTES: usize = 48 * 1024;
const INVALID: &str = "Invalid avatar.";
const STORAGE_ERROR: &str = "Avatar storage unavailable.";

#[derive(Clone, Serialize, Deserialize)]
pub struct Avatar {
    pub hash: String,
    pub mime: String,
    pub data_base64: String,
}

pub fn valid_channel_id(id: &str) -> bool {
    id.strip_prefix("ch_").is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decode(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(INVALID.into());
    }
    STANDARD.decode(encoded).map_err(|_| INVALID.into())
}

impl Avatar {
    fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        if bytes.is_empty() || bytes.len() > MAX_BYTES {
            return Err(INVALID.into());
        }
        let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if bytes.starts_with(b"\xff\xd8\xff") {
            "image/jpeg"
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            "image/webp"
        } else {
            return Err(INVALID.into());
        };
        Ok(Self {
            hash: format!("{:x}", Sha256::digest(bytes)),
            mime: mime.into(),
            data_base64: STANDARD.encode(bytes),
        })
    }

    pub fn checked(encoded: &str, mime: &str, hash: Option<&str>) -> Result<Self, String> {
        let avatar = Self::from_bytes(&decode(encoded)?)?;
        if avatar.mime != mime || hash.is_some_and(|h| h != avatar.hash) {
            return Err(INVALID.into());
        }
        Ok(avatar)
    }
}

#[derive(Serialize, Deserialize)]
struct Current {
    slot: bool,
    hash: String,
}

fn reject_link(path: &Path) -> Result<(), String> {
    if path.is_symlink() {
        return Err(STORAGE_ERROR.into());
    }
    Ok(())
}

fn current(dir: &Path) -> Result<Option<Current>, String> {
    let path = dir.join("current.json");
    reject_link(&path)?;
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| INVALID.into()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(STORAGE_ERROR.into()),
    }
}

fn slot_name(slot: bool) -> &'static str {
    if slot {
        "b.img"
    } else {
        "a.img"
    }
}

impl JsonFileStorage {
    pub fn subscribe_avatar_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.avatar_updates.subscribe()
    }

    fn channel_avatar_dir(&self, id: &str) -> Result<std::path::PathBuf, String> {
        if !valid_channel_id(id) { return Err("Invalid channel ID".into()); }
        let root = self.base_dir.join("channel_avatars");
        reject_link(&root)?;
        Ok(root.join(id.to_ascii_lowercase()))
    }

    pub fn load_channel_avatar(&self, id: &str) -> Result<Option<Avatar>, String> {
        Self::load_image(&self.channel_avatar_dir(id)?)
    }

    pub fn save_channel_avatar(&self, id: &str, encoded: &str) -> Result<Avatar, String> {
        let image = self.save_image(&self.channel_avatar_dir(id)?, encoded)?;
        self.avatar_updates.send_replace(());
        Ok(image)
    }

    pub fn clear_channel_avatar(&self, id: &str) -> Result<(), String> {
        let dir = self.channel_avatar_dir(id)?;
        let _permit = self.reserve_writer()?;
        reject_link(&dir)?;
        match fs::remove_dir_all(dir) {
            Ok(()) => { self.avatar_updates.send_replace(()); Ok(()) },
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(STORAGE_ERROR.into()),
        }
    }

    pub fn save_avatar(&self, encoded: &str) -> Result<Avatar, String> {
        let avatar = self.save_image(&self.base_dir.join("avatars"), encoded)?;
        self.avatar_updates.send_replace(());
        Ok(avatar)
    }

    fn save_image(&self, dir: &Path, encoded: &str) -> Result<Avatar, String> {
        let bytes = decode(encoded)?;
        let avatar = Avatar::from_bytes(&bytes)?;
        let _permit = self.reserve_writer()?;
        reject_link(dir)?;
        fs::create_dir_all(dir).map_err(|_| STORAGE_ERROR)?;
        let slot = match current(dir) {
            Ok(c) => c.is_some_and(|c| !c.slot),
            Err(e) if e == INVALID => false,
            Err(e) => return Err(e),
        };
        let path = dir.join(slot_name(slot));
        reject_link(&path)?;
        let temp = dir.join(format!("upload.{}.tmp", uuid::Uuid::new_v4()));
        let mut file = fs::File::create_new(&temp).map_err(|_| STORAGE_ERROR)?;
        let written = std::io::Write::write_all(&mut file, &bytes).and_then(|_| file.sync_all());
        drop(file);
        if written.and_then(|_| fs::rename(&temp, path)).is_err() {
            let _ = fs::remove_file(temp);
            return Err(STORAGE_ERROR.into());
        }
        Self::write_json_atomic(
            &dir.join("current.json"),
            &Current {
                slot,
                hash: avatar.hash.clone(),
            },
        )?;
        Ok(avatar)
    }

    pub fn load_avatar(&self) -> Result<Option<Avatar>, String> {
        Self::load_image(&self.base_dir.join("avatars"))
    }

    fn load_image(dir: &Path) -> Result<Option<Avatar>, String> {
        reject_link(dir)?;
        for _ in 0..3 {
            let Some(pointer) = current(dir)? else {
                return Ok(None);
            };
            let path = dir.join(slot_name(pointer.slot));
            reject_link(&path)?;
            let file = match fs::File::open(path) {
                Ok(file) => file,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(_) => return Err(STORAGE_ERROR.into()),
            };
            let mut bytes = Vec::new();
            file.take(MAX_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| STORAGE_ERROR)?;
            let avatar = Avatar::from_bytes(&bytes)?;
            if avatar.hash == pointer.hash {
                return Ok(Some(avatar));
            }
        }
        Err(INVALID.into())
    }

    pub fn clear_avatar(&self) -> Result<(), String> {
        let _permit = self.reserve_writer()?;
        let dir = self.base_dir.join("avatars");
        reject_link(&dir)?;
        match fs::remove_file(dir.join("current.json")) {
            Ok(()) => self.avatar_updates.send_replace(()),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(_) => return Err(STORAGE_ERROR.into()),
        }
        for file in ["a.img", "b.img", "upload.tmp"] {
            match fs::remove_file(dir.join(file)) {
                Ok(()) => (),
                Err(e) if e.kind() == ErrorKind::NotFound => (),
                Err(_) => return Err(STORAGE_ERROR.into()),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_slots_are_isolated_and_ids_are_validated_before_io() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = JsonFileStorage::new(&dir).unwrap();
        let id = "ch_0123456789abcdef";
        let data = STANDARD.encode(b"RIFF1234WEBP");
        for bad in ["", "../avatars", "ch_0123456789abcde/", "ch_0123456789abcdeg", "C:/avatars"] {
            assert!(store.save_channel_avatar(bad, &data).is_err());
            assert!(store.clear_channel_avatar(bad).is_err());
            assert!(store.load_channel_avatar(bad).is_err());
        }
        let other = "ch_ffffffffffffffff";
        let original = store.save_channel_avatar(other, &data).unwrap();
        store.save_channel_avatar(id, &data).unwrap();
        let replaced = store.save_channel_avatar(id, "iVBORw0KGgo=").unwrap();
        assert_ne!(original.hash, replaced.hash);
        assert_eq!(store.load_channel_avatar(id).unwrap().unwrap().hash, replaced.hash);
        assert!(store.save_channel_avatar(id, "AAAA").is_err());
        assert_eq!(store.load_channel_avatar(id).unwrap().unwrap().hash, replaced.hash);
        store.clear_channel_avatar(id).unwrap();
        assert!(!dir.join("channel_avatars").join(id).exists());
        assert_eq!(store.load_channel_avatar(other).unwrap().unwrap().hash, original.hash);
        assert!(store.load_avatar().unwrap().is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn corrupt_pointer_allows_replace_and_reset() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = JsonFileStorage::new(&dir).unwrap();
        let data = STANDARD.encode(b"\xff\xd8\xff");
        let avatar = store.save_avatar(&data).unwrap();
        let pointer = dir.join("avatars/current.json");
        fs::write(&pointer, b"{").unwrap();
        assert!(store.load_avatar().is_err());
        store.save_avatar(&data).unwrap();
        assert_eq!(store.load_avatar().unwrap().unwrap().hash, avatar.hash);
        fs::write(&pointer, b"{").unwrap();
        store.clear_avatar().unwrap();
        assert!(store.load_avatar().unwrap().is_none());
        fs::create_dir(&pointer).unwrap();
        assert!(store.save_avatar(&data).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn slots_validate_switch_and_clear() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = JsonFileStorage::new(&dir).unwrap();
        assert!(store.load_avatar().unwrap().is_none());
        for (bytes, mime) in [
            (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
            (b"\xff\xd8\xff", "image/jpeg"),
            (b"RIFF1234WEBP", "image/webp"),
        ] {
            let img = store.save_avatar(&STANDARD.encode(bytes)).unwrap();
            assert!(valid_hash(&img.hash));
            assert_eq!(img.mime, mime);
            assert_eq!(img.hash, store.load_avatar().unwrap().unwrap().hash);
            assert!(Avatar::checked(&img.data_base64, mime, Some(&"0".repeat(64))).is_err());
            assert!(Avatar::checked(&img.data_base64, "text/plain", None).is_err());
        }
        let mut large = vec![0xff; MAX_BYTES];
        large[1] = 0xd8;
        let last = store.save_avatar(&STANDARD.encode(&large)).unwrap();
        large.push(0xff);
        for invalid in [large.as_slice(), b"fake.png", b"", b"RIFF1234WAVE"] {
            assert!(store.save_avatar(&STANDARD.encode(invalid)).is_err());
        }
        assert_eq!(store.load_avatar().unwrap().unwrap().hash, last.hash);
        store.clear_avatar().unwrap();
        assert!(store.load_avatar().unwrap().is_none());
        assert_eq!(dir.join("avatars").read_dir().unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();
    }
}
