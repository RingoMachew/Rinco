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

fn tray_labels(muted: bool, in_room: bool) -> (&'static str, &'static str) {
    let action = if muted {
        "Unmute Microphone"
    } else {
        "Mute Microphone"
    };
    let tooltip = match (in_room, muted) {
        (false, _) => "Rinco",
        (true, true) => "Rinco — In Room (Muted)",
        (true, false) => "Rinco — In Room (Live)",
    };
    (action, tooltip)
}

pub struct TrayState {
    icon: TrayIcon,
    toggle: MenuItem<Wry>,
    quitting: AtomicBool,
    minimize_to_tray: AtomicBool,
}

impl TrayState {
    pub fn sync(&self, muted: bool, in_room: bool) -> tauri::Result<()> {
        let (action, tooltip) = tray_labels(muted, in_room);
        self.toggle.set_text(action)?;
        self.icon.set_tooltip(Some(tooltip))
    }

    pub fn set_close_preference(&self, enabled: bool) {
        self.minimize_to_tray.store(enabled, Ordering::Relaxed);
    }
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn install(app: &AppHandle, minimize_to_tray: bool) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Rinco", true, None::<&str>)?;
    let toggle = MenuItem::with_id(
        app,
        "toggle_mute",
        tray_labels(true, false).0,
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit Rinco", true, None::<&str>)?;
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
                app.state::<TrayState>()
                    .quitting
                    .store(true, Ordering::Relaxed);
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
        toggle,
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
        assert_eq!(
            tray_labels(true, true),
            ("Unmute Microphone", "Rinco — In Room (Muted)")
        );
        assert_eq!(
            tray_labels(false, true),
            ("Mute Microphone", "Rinco — In Room (Live)")
        );
        assert_eq!(tray_labels(true, false).1, "Rinco");
        assert_eq!(tray_labels(false, false).1, "Rinco");
    }
}
