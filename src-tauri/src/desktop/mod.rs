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
            let trimmed = shortcut_str.trim();
            if trimmed.is_empty() {
                return Err("快捷键不能为空".to_string());
            }

            let parsed: Shortcut = trimmed
                .parse()
                .map_err(|e| format!("无效快捷键格式 ({}): {:?}", trimmed, e))?;

            let gs = app.global_shortcut();
            // Clear previous bindings before installing the new one
            let _ = gs.unregister_all();

            let guard = self.guard.clone();
            {
                if let Ok(mut st) = guard.lock() {
                    st.is_pressed = false;
                }
            }

            let normalized = trimmed.to_string();
            let label = normalized.clone();
            gs.on_shortcut(parsed, move |app_handle, _shortcut, event| {
                let mut st = match guard.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };

                match event.state {
                    ShortcutState::Pressed => {
                        // Ignore OS key auto-repeat while held down + enforce minimum debounce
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
                        let _ = app_handle.emit("desktop://mute-toggle", &label);
                    }
                    ShortcutState::Released => {
                        st.is_pressed = false;
                    }
                }
            })
            .map_err(|e| format!("注册全局快捷键 {} 失败: {}", normalized, e))?;

            if let Ok(mut active) = self.active_shortcut.lock() {
                *active = Some(normalized.clone());
            }

            Ok(normalized)
        }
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
