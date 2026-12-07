pub mod audio_capture;
pub mod power;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod tray;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop_impl {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    const DEBOUNCE_WINDOW: Duration = Duration::from_millis(220);

    pub struct ShortcutManager {
        active_shortcut: Mutex<Option<String>>,
        guard: Arc<Mutex<ShortcutDebounceState>>,
    }

    struct ShortcutDebounceState {
        is_pressed: bool,
        last_trigger: Option<Instant>,
    }

    impl Default for ShortcutManager {
        fn default() -> Self {
            Self {
                active_shortcut: Mutex::new(None),
                guard: Arc::new(Mutex::new(ShortcutDebounceState {
                    is_pressed: false,
                    last_trigger: None,
                })),
            }
        }
    }

    impl ShortcutManager {
        pub fn current_shortcut(&self) -> Option<String> {
            self.active_shortcut
                .lock()
                .ok()
                .and_then(|g| g.clone())
        }

        pub fn register_mute_shortcut(
            &self,
            app: &AppHandle,
            shortcut_str: &str,
        ) -> Result<String, String> {
            let (normalized, parsed) = parse_shortcut_str(shortcut_str)?;
            let prev_shortcut = self.current_shortcut();

            let gs = app.global_shortcut();
            // Clear previous bindings before installing the new one
            let _ = gs.unregister_all();

            if let Err(err) = bind_shortcut(&gs, parsed, &normalized, &self.guard) {
                if let Some(prev) = prev_shortcut {
                    if let Ok((prev_norm, prev_parsed)) = parse_shortcut_str(&prev) {
                        let _ = bind_shortcut(&gs, prev_parsed, &prev_norm, &self.guard);
                    }
                    return Err(format!(
                        "注册全局快捷键 {} 失败（可能被其他程序占用: {}），已恢复原快捷键 {}",
                        normalized, err, prev
                    ));
                }
                return Err(format!("注册全局快捷键 {} 失败: {}", normalized, err));
            }

            if let Ok(mut active) = self.active_shortcut.lock() {
                *active = Some(normalized.clone());
            }

            Ok(normalized)
        }
    }

    pub fn parse_shortcut_str(shortcut_str: &str) -> Result<(String, Shortcut), String> {
        let trimmed = shortcut_str.trim();
        if trimmed.is_empty() {
            return Err("快捷键不能为空".to_string());
        }
        let parsed: Shortcut = trimmed
            .parse()
            .map_err(|e| format!("无效快捷键格式 ({}): {:?}", trimmed, e))?;
        Ok((trimmed.to_string(), parsed))
    }

    fn bind_shortcut(
        gs: &tauri_plugin_global_shortcut::GlobalShortcut<tauri::Wry>,
        parsed: Shortcut,
        normalized: &str,
        guard: &Arc<Mutex<ShortcutDebounceState>>,
    ) -> Result<(), String> {
        if let Ok(mut st) = guard.lock() {
            st.is_pressed = false;
        }
        let guard_clone = guard.clone();
        let label = normalized.to_string();
        gs.on_shortcut(parsed, move |app_handle, _shortcut, event| {
            let mut st = match guard_clone.lock() {
                Ok(g) => g,
                Err(_) => return,
            };

            match event.state {
                ShortcutState::Pressed => {
                    if st.is_pressed {
                        return;
                    }
                    let now = Instant::now();
                    if let Some(prev) = st.last_trigger {
                        if now.duration_since(prev) < DEBOUNCE_WINDOW {
                            return;
                        }
                    }
                    st.is_pressed = true;
                    st.last_trigger = Some(now);
                    drop(st);
                    let _ = app_handle.emit("desktop://mute-toggle", &label);
                }
                ShortcutState::Released => {
                    st.is_pressed = false;
                }
            }
        })
        .map_err(|e| e.to_string())
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
mod desktop_impl {
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct ShortcutManager;

    impl ShortcutManager {
        pub fn current_shortcut(&self) -> Option<String> {
            None
        }

        pub fn register_mute_shortcut(
            &self,
            _app: &AppHandle,
            shortcut_str: &str,
        ) -> Result<String, String> {
            Ok(shortcut_str.trim().to_string())
        }
    }
}

pub use desktop_impl::ShortcutManager;

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::desktop_impl::parse_shortcut_str;
    use super::ShortcutManager;

    #[test]
    fn invalid_shortcut_format_is_rejected_without_clearing_state() {
        let mgr = ShortcutManager::default();
        assert!(parse_shortcut_str("").is_err());
        assert!(parse_shortcut_str("   ").is_err());
        assert!(parse_shortcut_str("NotAKey+InvalidKey").is_err());
        assert!(parse_shortcut_str("Ctrl+Shift+M").is_ok());
        assert_eq!(mgr.current_shortcut(), None);
    }
}
