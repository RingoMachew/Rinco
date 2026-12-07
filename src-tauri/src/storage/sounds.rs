use super::{fs, JsonFileStorage, OpenOptions, PathBuf, Uuid, Write};
use std::io::{ErrorKind, Read};

use super::MAX_SOUND_BYTES as MAX_BYTES;

pub(super) fn display_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 128
        || name.starts_with('.')
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("Choose a file with a plain display name.".into());
    }
    Ok(name.to_owned())
}

fn valid_wave(bytes: &[u8]) -> bool {
    if bytes.len() < 44
        || &bytes[..4] != b"RIFF"
        || &bytes[8..12] != b"WAVE"
    {
        return false;
    }
    let declared = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let actual = bytes.len() - 8;
    if declared.abs_diff(actual) > 1 { return false; }
    let mut chunks = &bytes[12..];
    let mut block_size = 0;
    let mut has_samples = false;
    while chunks.len() >= 8 {
        let size = u32::from_le_bytes(chunks[4..8].try_into().unwrap()) as usize;
        let body = &chunks[8..];
        if size > body.len() {
            return false;
        }
        match &chunks[..4] {
            b"fmt " if size >= 16 => {
                let field = |i| u16::from_le_bytes([body[i], body[i + 1]]);
                let channels = field(2);
                let rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
                let bits = field(14);
                if !(1..=8).contains(&channels)
                    || !(8000..=192000).contains(&rate)
                    || !matches!((field(0), bits), (1, 8 | 16 | 24 | 32) | (3, 32))
                {
                    return false;
                }
                block_size = usize::from(channels * (bits / 8));
                if field(12) as usize != block_size {
                    return false;
                }
            }
            b"data" => {
                if block_size == 0 || size == 0 || size % block_size != 0 {
                    return false;
                }
                has_samples = true;
            }
            _ => {}
        }
        // Encoders differ on whether the final odd chunk's pad is counted or written.
        let odd = size % 2 == 1;
        if size == body.len() || (odd && size + 1 == body.len()) {
            let logical_end = actual - (body.len() - size);
            return has_samples && (declared == logical_end || (odd && declared == logical_end + 1));
        }
        chunks = &body[size + size % 2..];
    }
    chunks == [0] && has_samples && declared == actual - 1
}

fn valid_mp3_tail(bytes: &[u8]) -> bool {
    // APEv2 size includes its footer and items, but excludes its optional header.
    fn padding_and_id3(mut tail: &[u8]) -> bool {
        let padding = tail.iter().take_while(|&&b| b == 0).count();
        if padding > 4096 { return false; }
        tail = &tail[padding..];
        if tail.starts_with(b"TAG") && tail.len() >= 128 { tail = &tail[128..]; }
        tail.len() <= 4096 - padding && tail.iter().all(|&b| b == 0)
    }
    if padding_and_id3(bytes) { return true; }
    if let Some(offset) = bytes.windows(8).position(|w| w == b"APETAGEX") {
        let header = bytes.starts_with(b"APETAGEX") && bytes.get(23).is_some_and(|v| v & 0x20 != 0);
        let start = if header { 32 } else { 0 };
        let footer = if header {
            if bytes.len() < 32 { return false; }
            let size = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
            size
        } else { offset };
        let Some(tag) = bytes.get(footer..).and_then(|rest| rest.get(..32)) else { return false; };
        if &tag[..8] != b"APETAGEX" || tag[20..24] != [0, 0, 0, if header { 0x80 } else { 0 }]
            || !matches!(u32::from_le_bytes(tag[8..12].try_into().unwrap()), 1000 | 2000)
            || footer < start || u32::from_le_bytes(tag[12..16].try_into().unwrap()) as usize != footer - start + 32 {
            return false;
        }
        let count = u32::from_le_bytes(tag[16..20].try_into().unwrap());
        let mut items = &bytes[start..footer];
        for _ in 0..count {
            if items.len() < 9 { return false; }
            let length = u32::from_le_bytes(items[..4].try_into().unwrap()) as usize;
            let Some(key_end) = items[8..].iter().position(|&b| b == 0) else { return false; };
            let Some(rest) = items[9 + key_end..].get(length..) else { return false; };
            items = rest;
        }
        if !items.is_empty() { return false; }
        return padding_and_id3(&bytes[footer + 32..]);
    }
    false
}

// Validate complete MPEG Layer III frames, including common ID3v2/v1 wrappers.
fn valid_mp3(mut bytes: &[u8]) -> bool {
    if bytes.starts_with(b"ID3") {
        if bytes.len() < 10 || !matches!(bytes[3], 2..=4) || bytes[6..10].iter().any(|b| *b >= 128) {
            return false;
        }
        let size = bytes[6..10]
            .iter()
            .fold(0usize, |n, b| (n << 7) + *b as usize);
        let footer = if bytes[3] == 4 && bytes[5] & 0x10 != 0 {
            10
        } else {
            0
        };
        let Some(rest) = bytes.get(10 + size + footer..) else {
            return false;
        };
        bytes = rest;
    }
    let mut frames = 0;
    while bytes.len() >= 4 && bytes[0] == 0xff {
        let version = (bytes[1] >> 3) & 3;
        if bytes[0] != 255 || bytes[1] & 0xe6 != 0xe2 || version == 1 {
            return false;
        }
        let rates = if version == 3 {
            [
                0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
            ]
        } else {
            [
                0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
            ]
        };
        let bitrate = rates[(bytes[2] >> 4) as usize];
        let sample_rate = [44100, 48000, 32000, 0][((bytes[2] >> 2) & 3) as usize];
        if bitrate == 0 || sample_rate == 0 {
            return false;
        }
        let sample_rate = sample_rate
            >> (if version == 3 {
                0
            } else if version == 2 {
                1
            } else {
                2
            });
        let length = (if version == 3 { 144000 } else { 72000 }) * bitrate / sample_rate
            + ((bytes[2] >> 1) & 1) as usize;
        let Some(rest) = bytes.get(length..) else {
            return false;
        };
        bytes = rest;
        frames += 1;
    }
    frames > 0 && valid_mp3_tail(bytes)
}

fn validate(name: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_BYTES {
        return Err("Choose a sound no larger than 2 MiB.".into());
    }
    let name = name.to_ascii_lowercase();
    if (name.ends_with(".wav") && valid_wave(bytes)) || (name.ends_with(".mp3") && valid_mp3(bytes))
    {
        Ok(())
    } else {
        Err("Choose a valid PCM WAV or MP3 file.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::super::StorageBackend;
    use super::*;

    #[test]
    fn accepts_encoded_mp3_with_extended_id3_ape_and_padding() {
        // Windows Media Foundation MP3 encoding of a generated 100 ms, 440 Hz tone.
        let encoded = include_bytes!("../../tests/fixtures/join-tone.mp3");
        assert!(valid_mp3(encoded));
        assert_eq!(&encoded[..4], b"ID3\x03");
        let mut tagged = encoded.to_vec();
        tagged[5] |= 0x40;
        tagged[9] += 10;
        tagged.splice(10..10, [0, 0, 0, 6, 0, 0, 0, 0, 0, 0]);
        tagged.extend_from_slice(b"APETAGEX");
        tagged.extend_from_slice(&2000u32.to_le_bytes());
        tagged.extend_from_slice(&32u32.to_le_bytes());
        tagged.extend_from_slice(&[0; 16]);
        tagged.extend_from_slice(b"TAG");
        tagged.extend_from_slice(&[0; 125]);
        tagged.extend_from_slice(&[0; 16]);
        assert!(valid_mp3(&tagged));
        tagged.push(1);
        assert!(!valid_mp3(&tagged));
    }

    #[test]
    fn accepts_wave_metadata_and_optional_final_pad() {
        let mut wave = hex::decode("524946460000000057415645666d74201000000001000100401f0000401f000001000800").unwrap();
        wave.extend_from_slice(b"LIST\x04\0\0\0INFOJUNK\x01\0\0\0x\0fact\x04\0\0\0\x01\0\0\0data\x01\0\0\0\x80");
        let size = (wave.len() - 8) as u32;
        wave[4..8].copy_from_slice(&(size + 1).to_le_bytes());
        assert!(valid_wave(&wave));
        wave.push(0);
        wave[4..8].copy_from_slice(&size.to_le_bytes());
        assert!(valid_wave(&wave));
        wave.truncate(wave.len() - 2);
        assert!(!valid_wave(&wave));
    }

    #[test]
    fn checks_complete_mp3_frames_and_inclusive_wave_size_limit() {
        let mut frame = vec![0; 417];
        frame[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]); // MPEG-1 Layer III, 128 kbps, 44.1 kHz.
        assert!(validate("Cue.MP3", &frame).is_ok());
        assert!(validate("Cue.mp3", &frame[..416]).is_err());
        let mut wave = hex::decode("524946460000000057415645666d74201000000001000100401f0000803e0000020010006461746100000000").unwrap();
        wave.resize(MAX_BYTES, 0);
        wave[4..8].copy_from_slice(&((MAX_BYTES - 8) as u32).to_le_bytes());
        wave[40..44].copy_from_slice(&((MAX_BYTES - 44) as u32).to_le_bytes());
        assert!(validate("Cue.wav", &wave).is_ok());
    }

    #[test]
    fn legacy_settings_and_atomic_sound_replacement() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = JsonFileStorage::new(&dir).unwrap();
        fs::write(&store.path, r#"{"settings":{"nickname":"Alice"}}"#).unwrap();
        let old = store.load_settings().unwrap();
        assert!(old.sound_effects_enabled && old.custom_join_sound_name.is_none());
        let wave = hex::decode("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000").unwrap();
        store.save_custom_sound(" First.wav ", &wave).unwrap();
        assert_eq!(store.load_custom_sound().unwrap().unwrap(), wave);
        for (name, data) in [
            ("../x.wav", wave.as_slice()),
            ("x.mp3", &wave),
            ("x.wav", &wave[..12]),
            ("x.wav", &vec![0; MAX_BYTES + 1]),
        ] {
            assert!(store.save_custom_sound(name, data).is_err());
        }
        let mut next = wave.clone();
        *next.last_mut().unwrap() = 1;
        store.save_custom_sound("Second.wav", &next).unwrap();
        store.save_settings(&old).unwrap();
        assert_eq!(
            store
                .load_settings()
                .unwrap()
                .custom_join_sound_name
                .as_deref(),
            Some("Second.wav")
        );
        assert_eq!(store.load_custom_sound().unwrap().unwrap(), next);
        assert_eq!(fs::read_dir(dir.join("sounds")).unwrap().count(), 1);
        store.clear_custom_sound().unwrap();
        assert!(store
            .load_settings()
            .unwrap()
            .custom_join_sound_name
            .is_none());
        assert!(store.load_custom_sound().unwrap().is_none());
        assert_eq!(fs::read_dir(dir.join("sounds")).unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();
    }
}

impl JsonFileStorage {
    fn sound_path(&self, slot_b: bool) -> Result<PathBuf, String> {
        let root = self.base_dir.canonicalize().map_err(|e| e.to_string())?;
        let dir = root.join("sounds");
        if dir.try_exists().map_err(|e| e.to_string())?
            && dir.canonicalize().map_err(|e| e.to_string())? != dir
        {
            return Err("Invalid sound directory.".into());
        }
        Ok(dir.join(if slot_b {
            "custom_join_b.bin"
        } else {
            "custom_join_a.bin"
        }))
    }

    pub fn save_custom_sound(&self, name: &str, bytes: &[u8]) -> Result<String, String> {
        let name = display_name(name)?;
        validate(&name, bytes)?;
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        let next = self.sound_path(!state.sound_slot_b)?;
        let old = self.sound_path(state.sound_slot_b)?;
        fs::create_dir_all(next.parent().expect("fixed sound directory"))
            .map_err(|e| e.to_string())?;
        let temp = next.with_file_name(format!("{}.tmp", Uuid::new_v4()));
        let write = || -> std::io::Result<()> {
            let mut f = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp)?;
            f.write_all(bytes)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&temp, &next)
        };
        if let Err(e) = write() {
            let _ = fs::remove_file(temp);
            return Err(e.to_string());
        }
        state.settings.custom_join_sound_name = Some(name.clone());
        state.sound_slot_b = !state.sound_slot_b;
        if let Err(e) = self.write_state_atomic_unlocked(&state) {
            let _ = fs::remove_file(next);
            return Err(e);
        }
        let _ = fs::remove_file(old);
        Ok(name)
    }

    pub fn load_custom_sound(&self) -> Result<Option<Vec<u8>>, String> {
        // A concurrent replacement can retire the slot between reading settings and opening it.
        for _ in 0..3 {
            let state = self.read_state_unlocked()?;
            let Some(name) = state.settings.custom_join_sound_name else {
                return Ok(None);
            };
            let path = self.sound_path(state.sound_slot_b)?;
            if path.is_symlink() {
                return Err("Invalid sound file.".into());
            }
            let file = match fs::File::open(path) {
                Ok(f) => f,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(e.to_string()),
            };
            let mut bytes = Vec::new();
            file.take(MAX_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            validate(&name, &bytes)?;
            return Ok(Some(bytes));
        }
        Err("The saved sound is unavailable.".into())
    }

    pub fn clear_custom_sound(&self) -> Result<(), String> {
        let _permit = self.reserve_writer()?;
        let mut state = self.read_state_unlocked()?;
        let active = self.sound_path(state.sound_slot_b)?;
        let spare = self.sound_path(!state.sound_slot_b)?;
        state.settings.custom_join_sound_name = None;
        self.write_state_atomic_unlocked(&state)?;
        for path in [active, spare] {
            if let Err(e) = fs::remove_file(path) {
                if e.kind() != ErrorKind::NotFound {
                    return Err(e.to_string());
                }
            }
        }
        Ok(())
    }
}
