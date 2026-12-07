use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Window, WindowEvent, Wry,
};

#[derive(Debug, PartialEq, Eq)]
enum CloseAction {
    HideToTray,
    Quit,
}

fn decide_close_action(quitting: bool, minimize_to_tray: bool) -> CloseAction {
    if !quitting && minimize_to_tray {
        CloseAction::HideToTray
    } else {
        CloseAction::Quit
    }
}

#[derive(Debug, PartialEq)]
struct Labels {
    show: &'static str,
    toggle: &'static str,
    quit: &'static str,
    tooltip: &'static str,
}

fn tray_labels(chinese: bool, muted: bool, in_room: bool) -> Labels {
    Labels {
        show: if chinese {
            "显示 Rinco"
        } else {
            "Show Rinco"
        },
        quit: if chinese {
            "退出 Rinco"
        } else {
            "Quit Rinco"
        },
        toggle: match (chinese, muted) {
            (true, true) => "取消静音",
            (true, false) => "静音麦克风",
            (false, true) => "Unmute Microphone",
            (false, false) => "Mute Microphone",
        },
        tooltip: match (in_room, chinese, muted) {
            (false, _, _) => "Rinco",
            (true, true, true) => "Rinco — 通话中（已静音）",
            (true, true, false) => "Rinco — 通话中（开麦）",
            (true, false, true) => "Rinco — In Room (Muted)",
            (true, false, false) => "Rinco — In Room (Live)",
        },
    }
}

pub struct TrayState {
    icon: TrayIcon,
    show: MenuItem<Wry>,
    quit: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    chinese: AtomicBool,
    muted: AtomicBool,
    in_room: AtomicBool,
    quitting: AtomicBool,
    minimize_to_tray: AtomicBool,
}

impl TrayState {
    pub fn sync(&self, muted: bool, in_room: bool) -> tauri::Result<()> {
        self.muted.store(muted, Ordering::Relaxed);
        self.in_room.store(in_room, Ordering::Relaxed);
        let labels = tray_labels(self.chinese.load(Ordering::Relaxed), muted, in_room);
        self.toggle.set_text(labels.toggle)?;
        self.icon.set_tooltip(Some(labels.tooltip))
    }

    pub fn set_preferences(&self, enabled: bool, language: &str) -> tauri::Result<()> {
        self.minimize_to_tray.store(enabled, Ordering::Relaxed);
        let chinese = language == "zh-CN";
        if self.chinese.load(Ordering::Relaxed) != chinese {
            let labels = tray_labels(
                chinese,
                self.muted.load(Ordering::Relaxed),
                self.in_room.load(Ordering::Relaxed),
            );
            self.show.set_text(labels.show)?;
            self.quit.set_text(labels.quit)?;
            self.toggle.set_text(labels.toggle)?;
            self.icon.set_tooltip(Some(labels.tooltip))?;
            self.chinese.store(chinese, Ordering::Relaxed);
        }
        Ok(())
    }
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn install(app: &AppHandle, minimize_to_tray: bool, language: &str) -> tauri::Result<()> {
    let chinese = language == "zh-CN";
    let labels = tray_labels(chinese, true, false);
    let show = MenuItem::with_id(app, "show", labels.show, true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle_mute", labels.toggle, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &toggle, &quit])?;
    let icon = app
        .default_window_icon()
        .ok_or(std::io::Error::other("Missing Rinco tray icon"))?;
    let icon = TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip("Rinco")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "toggle_mute" => {
                let _ = app.emit("desktop://mute-toggle", "tray");
            }
            "quit" => {
                if let Some(state) = app.try_state::<TrayState>() {
                    state.quitting.store(true, Ordering::Relaxed);
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    app.manage(TrayState {
        icon,
        show,
        quit,
        toggle,
        chinese: AtomicBool::new(chinese),
        muted: AtomicBool::new(true),
        in_room: AtomicBool::new(false),
        quitting: AtomicBool::new(false),
        minimize_to_tray: AtomicBool::new(minimize_to_tray),
    });
    Ok(())
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() != "main" {
            return;
        }
        if let Some(state) = window.try_state::<TrayState>() {
            if decide_close_action(
                state.quitting.load(Ordering::Relaxed),
                state.minimize_to_tray.load(Ordering::Relaxed),
            ) == CloseAction::HideToTray
                && window.hide().is_ok()
            {
                api.prevent_close();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_quit_and_close_preference_determine_whether_to_hide() {
        assert_eq!(decide_close_action(false, true), CloseAction::HideToTray);
        for (quit, tray) in [(true, true), (true, false), (false, false)] {
            assert_eq!(decide_close_action(quit, tray), CloseAction::Quit);
        }
    }
    #[test]
    fn tray_text_matches_room_and_microphone_state() {
        for (zh, show, quit, mute, unmute, live, muted) in [
            (
                false,
                "Show Rinco",
                "Quit Rinco",
                "Mute Microphone",
                "Unmute Microphone",
                "Rinco — In Room (Live)",
                "Rinco — In Room (Muted)",
            ),
            (
                true,
                "显示 Rinco",
                "退出 Rinco",
                "静音麦克风",
                "取消静音",
                "Rinco — 通话中（开麦）",
                "Rinco — 通话中（已静音）",
            ),
        ] {
            assert_eq!(
                tray_labels(zh, false, true),
                Labels {
                    show,
                    quit,
                    toggle: mute,
                    tooltip: live
                }
            );
            assert_eq!(
                tray_labels(zh, true, true),
                Labels {
                    show,
                    quit,
                    toggle: unmute,
                    tooltip: muted
                }
            );
            assert_eq!(tray_labels(zh, true, false).tooltip, "Rinco");
        }
    }
}
