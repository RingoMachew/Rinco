#[cfg(any(target_os = "windows", test))]
fn classify_windows_power_event(msg: u32, wparam: usize) -> Option<&'static str> {
    match (msg, wparam) {
        (0x02B1, 0x7) => Some("session_lock"), // WM_WTSSESSION_CHANGE / WTS_SESSION_LOCK
        (0x0218, 0x4) => Some("system_suspend"), // WM_POWERBROADCAST / PBT_APMSUSPEND
        _ => None,
    }
}

#[cfg(any(target_os = "windows", test))]
fn classify_windows_power_release(msg: u32, wparam: usize) -> Option<&'static str> {
    match (msg, wparam) {
        (0x02B1, 8) => Some("session_lock"),
        (0x0218, 7 | 18) => Some("system_suspend"),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{classify_windows_power_event, classify_windows_power_release};
    use std::{cell::OnceCell, io, ptr, sync::mpsc, thread};
    use tauri::{AppHandle, Emitter, Manager};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::{
            LibraryLoader::GetModuleHandleW,
            Power::{RegisterSuspendResumeNotification, UnregisterSuspendResumeNotification},
            RemoteDesktop::{
                WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
                NOTIFY_FOR_THIS_SESSION,
            },
        },
        UI::WindowsAndMessaging::*,
    };

    thread_local! { static APP: OnceCell<AppHandle> = const { OnceCell::new() }; }

    // Windows are thread-affine. Only PostMessageW uses this handle off-thread.
    struct MonitorWindow(isize);

    unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if let Some(reason) = classify_windows_power_event(msg, wp) {
            APP.with(|slot| {
                if let Some(app) = slot.get() {
                    let _ = app.emit(
                        "desktop://force-mute",
                        serde_json::json!({ "reason": reason }),
                    );
                }
            });
            return 1;
        }
        if let Some(reason) = classify_windows_power_release(msg, wp) {
            APP.with(|slot| {
                if let Some(app) = slot.get() {
                    let _ = app.emit("desktop://mute-guard-released", serde_json::json!({ "reason": reason }));
                }
            });
        }
        if msg == WM_CLOSE {
            PostQuitMessage(0);
            return 0;
        }
        DefWindowProcW(hwnd, msg, wp, lp)
    }

    pub fn start_power_monitor(app: &AppHandle) -> io::Result<()> {
        let handle = app.clone();
        let (ready, result) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("rinco-power".into())
            .spawn(move || {
                APP.with(|slot| {
                    let _ = slot.set(handle);
                });
                // All registration, dispatch and cleanup run on the window's owning thread.
                unsafe {
                    let instance = GetModuleHandleW(ptr::null());
                    let name: Vec<u16> = "RincoPowerMonitor\0".encode_utf16().collect();
                    let class = WNDCLASSW {
                        hInstance: instance,
                        lpszClassName: name.as_ptr(),
                        lpfnWndProc: Some(window_proc),
                        ..Default::default()
                    };
                    if RegisterClassW(&class) == 0 {
                        let _ = ready.send(Err(io::Error::last_os_error()));
                        return;
                    }
                    let hwnd = CreateWindowExW(
                        0,
                        name.as_ptr(),
                        name.as_ptr(),
                        0,
                        0,
                        0,
                        0,
                        0,
                        HWND_MESSAGE,
                        ptr::null_mut(),
                        instance,
                        ptr::null(),
                    );
                    if hwnd.is_null() {
                        let _ = ready.send(Err(io::Error::last_os_error()));
                    } else {
                        // A message-only window needs explicit power registration. The WTS
                        // service can still be starting when a user first signs into Windows.
                        let mut session_registered =
                            WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) != 0;
                        let mut power =
                            RegisterSuspendResumeNotification(hwnd, DEVICE_NOTIFY_WINDOW_HANDLE);
                        const RETRY: usize = 1;
                        if !session_registered || power == 0 {
                            SetTimer(hwnd, RETRY, 5000, None);
                        }
                        if ready.send(Ok(MonitorWindow(hwnd as isize))).is_ok() {
                            let mut msg = MSG::default();
                            while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
                                if msg.message == WM_TIMER && msg.wParam == RETRY {
                                    if !session_registered {
                                        session_registered = WTSRegisterSessionNotification(
                                            hwnd,
                                            NOTIFY_FOR_THIS_SESSION,
                                        ) != 0;
                                    }
                                    if power == 0 {
                                        power = RegisterSuspendResumeNotification(
                                            hwnd,
                                            DEVICE_NOTIFY_WINDOW_HANDLE,
                                        );
                                    }
                                    if session_registered && power != 0 {
                                        KillTimer(hwnd, RETRY);
                                    }
                                } else {
                                    DispatchMessageW(&msg);
                                }
                            }
                        }
                        if power != 0 {
                            UnregisterSuspendResumeNotification(power);
                        }
                        if session_registered {
                            WTSUnRegisterSessionNotification(hwnd);
                        }
                    }
                    if !hwnd.is_null() {
                        DestroyWindow(hwnd);
                    }
                    UnregisterClassW(name.as_ptr(), instance);
                }
            })?;
        app.manage(result.recv().map_err(io::Error::other)??);
        Ok(())
    }

    pub fn stop_power_monitor(app: &AppHandle) {
        if let Some(window) = app.try_state::<MonitorWindow>() {
            unsafe {
                PostMessageW(window.0 as HWND, WM_CLOSE, 0, 0);
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use windows::{start_power_monitor, stop_power_monitor};

#[cfg(not(target_os = "windows"))]
pub fn start_power_monitor(_: &tauri::AppHandle) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::classify_windows_power_event as classify;
    #[test]
    fn unlock_and_resume_release_only_the_matching_guard() {
        use super::classify_windows_power_release as release;
        assert_eq!(release(0x02B1, 8), Some("session_lock"));
        for reason in [7, 18] { assert_eq!(release(0x0218, reason), Some("system_suspend")); }
        for (msg, reason) in [(0x02B1, 7), (0x0218, 4), (0x0010, 8)] { assert_eq!(release(msg, reason), None); }
    }

    #[test]
    fn only_lock_and_suspend_request_microphone_mute() {
        assert_eq!(classify(0x02B1, 7), Some("session_lock"));
        assert_eq!(classify(0x0218, 4), Some("system_suspend"));
        for event in [(0x02B1, 8), (0x0218, 18), (0x0218, 7), (0x0010, 7)] {
            assert_eq!(classify(event.0, event.1), None);
        }
    }
}
