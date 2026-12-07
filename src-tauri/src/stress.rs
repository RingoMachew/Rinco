use serde::Serialize;
use std::{collections::HashMap, fmt, path::PathBuf};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StressRuntimeConfig {
    #[serde(skip)]
    pub data_dir: Option<PathBuf>,
    pub synthetic_audio: bool,
    pub tone_hz: f32,
    pub auto_join_invite: Option<String>,
    pub nickname: Option<String>,
    pub auto_deafen: bool,
    #[serde(skip)]
    pub disable_tray: bool,
    password: Option<String>,
}

impl fmt::Debug for StressRuntimeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StressRuntimeConfig")
            .field("synthetic_audio", &self.synthetic_audio)
            .field("tone_hz", &self.tone_hz)
            .field("auto_deafen", &self.auto_deafen)
            .field("disable_tray", &self.disable_tray)
            .field("password", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl StressRuntimeConfig {
    pub fn from_env_map(vars: &HashMap<String, String>) -> Self {
        let value = |key: &str| vars.get(key).map(|s| s.trim()).filter(|s| !s.is_empty());
        let flag = |key| value(key).is_some_and(|s| s == "1" || s.eq_ignore_ascii_case("true"));
        let invite =
            value("RINCO_STRESS_INVITE").filter(|s| s.starts_with("lv2:") || s.starts_with("lv1:"));
        Self {
            data_dir: value("RINCO_DATA_DIR").map(PathBuf::from),
            synthetic_audio: flag("RINCO_STRESS_AUDIO"),
            tone_hz: value("RINCO_STRESS_TONE_HZ")
                .and_then(|s| s.parse::<f32>().ok())
                .filter(|hz| hz.is_finite())
                .unwrap_or(330.0)
                .clamp(110.0, 1760.0),
            auto_join_invite: invite.map(str::to_owned),
            nickname: value("RINCO_STRESS_NICKNAME")
                .map(|s| crate::room::sanitize_nickname(s, "", "")),
            auto_deafen: flag("RINCO_STRESS_DEAFEN"),
            disable_tray: flag("RINCO_STRESS_DISABLE_TRAY"),
            password: invite
                .and_then(|_| vars.get("RINCO_STRESS_PASSWORD"))
                .cloned(),
        }
    }

    pub fn from_process() -> Self {
        let mut vars = HashMap::new();
        for key in [
            "RINCO_DATA_DIR",
            "RINCO_STRESS_AUDIO",
            "RINCO_STRESS_TONE_HZ",
            "RINCO_STRESS_INVITE",
            "RINCO_STRESS_NICKNAME",
            "RINCO_STRESS_DEAFEN",
            "RINCO_STRESS_DISABLE_TRAY",
            "RINCO_STRESS_PASSWORD",
        ] {
            if let Ok(value) = std::env::var(key) {
                vars.insert(key.to_owned(), value);
            }
        }
        // Read before creating the WebView or spawning background workers.
        if vars.contains_key("RINCO_STRESS_PASSWORD") {
            std::env::remove_var("RINCO_STRESS_PASSWORD");
        }
        Self::from_env_map(&vars)
    }

    pub fn take_for_frontend(&mut self) -> Self {
        let password = self.password.take();
        Self {
            password,
            ..self.clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_environment_disables_stress() {
        let c = StressRuntimeConfig::from_env_map(&HashMap::new());
        assert!(!c.synthetic_audio && !c.disable_tray && !c.auto_deafen);
        assert!(
            c.data_dir.is_none()
                && c.nickname.is_none()
                && c.auto_join_invite.is_none()
                && c.password.is_none()
        );
        assert_eq!(c.tone_hz, 330.);
    }
    #[test]
    fn parses_instance_options_and_bounds_tone() {
        let mut vars: HashMap<String, String> = [
            ("RINCO_DATA_DIR", "bot/data"),
            ("RINCO_STRESS_AUDIO", "true"),
            ("RINCO_STRESS_DEAFEN", "1"),
            ("RINCO_STRESS_DISABLE_TRAY", "TRUE"),
            ("RINCO_STRESS_NICKNAME", "  abcdefghijklmnopqrstuvwxyz  "),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
        for (input, expected) in [
            ("5", 110.),
            ("2000", 1760.),
            ("bad", 330.),
            ("NaN", 330.),
            ("440", 440.),
        ] {
            vars.insert("RINCO_STRESS_TONE_HZ".into(), input.into());
            let c = StressRuntimeConfig::from_env_map(&vars);
            assert_eq!(c.data_dir, Some(PathBuf::from("bot/data")));
            assert!(c.synthetic_audio && c.disable_tray && c.auto_deafen);
            assert_eq!(c.nickname.as_deref(), Some("abcdefghijklmnopqrstuvwx"));
            assert_eq!(c.tone_hz, expected);
        }
    }
    #[test]
    fn password_is_redacted_and_delivered_only_once() {
        let mut c = StressRuntimeConfig::from_env_map(&HashMap::from([
            ("RINCO_STRESS_PASSWORD".into(), " private fixture ".into()),
            ("RINCO_STRESS_INVITE".into(), "lv2:test".into()),
        ]));
        let debug = format!("{c:?}");
        assert!(debug.contains("[REDACTED]") && !debug.contains("private fixture"));
        assert_eq!(
            c.take_for_frontend().password.as_deref(),
            Some(" private fixture ")
        );
        assert_eq!(c.take_for_frontend().password, None);
    }
}
