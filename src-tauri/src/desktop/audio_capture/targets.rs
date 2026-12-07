use super::AudioCaptureTarget;
use std::collections::{HashMap, HashSet};

type Processes = HashMap<u32, (u32, String)>;

fn ancestors(processes: &Processes, mut pid: u32) -> Vec<u32> {
    let mut ids = Vec::new();
    while pid != 0 && !ids.contains(&pid) {
        ids.push(pid);
        let Some((parent, _)) = processes.get(&pid) else {
            break;
        };
        pid = *parent;
    }
    ids
}

fn targets(
    processes: &Processes,
    windows: Vec<(u32, String)>,
    own: u32,
) -> Vec<AudioCaptureTarget> {
    // Capturing an ancestor would include Rinco too (e.g. its launcher).
    let forbidden: HashSet<_> = ancestors(processes, own).into_iter().collect();
    let mut grouped = HashMap::new();
    for (pid, title) in windows {
        let Some((_, name)) = processes.get(&pid) else {
            continue;
        };
        let path = ancestors(processes, pid);
        if path.contains(&own) || title.trim().is_empty() {
            continue;
        }
        let root = path
            .into_iter()
            .take_while(|id| {
                processes
                    .get(id)
                    .is_some_and(|(_, exe)| exe.eq_ignore_ascii_case(name))
            })
            .last()
            .unwrap_or(pid);
        if forbidden.contains(&root) {
            continue;
        }
        // EnumWindows visits topmost windows first. Prefer a root-owned window.
        let entry = grouped.entry(root).or_insert((
            false,
            AudioCaptureTarget {
                pid: root,
                name: processes[&root].1.clone(),
                title: title.clone(),
            },
        ));
        if pid == root && !entry.0 {
            entry.0 = true;
            entry.1.title = title;
        }
    }
    let mut list: Vec<_> = grouped.into_values().map(|(_, target)| target).collect();
    list.sort_by_cached_key(|t| (t.name.to_lowercase(), t.title.to_lowercase(), t.pid));
    list
}
fn eligible(processes: &Processes, pid: u32, own: u32) -> bool {
    pid != 0
        && processes.contains_key(&pid)
        && !ancestors(processes, pid).contains(&own)
        && !ancestors(processes, own).contains(&pid)
}

#[derive(Default)]
struct ChildOwner {
    fallback: Option<u32>,
    core: Option<u32>,
}
impl ChildOwner {
    fn consider(&mut self, host: u32, pid: u32, class: &str) {
        if pid == 0 || pid == host {
            return;
        }
        self.fallback.get_or_insert(pid);
        if class == "Windows.UI.Core.CoreWindow" {
            self.core.get_or_insert(pid);
        }
    }
    fn pid(&self) -> Option<u32> {
        self.core.or(self.fallback)
    }
}

#[cfg(target_os = "windows")]
pub use native::list;
#[cfg(target_os = "windows")]
pub(super) use native::ProcessWatch;

#[cfg(target_os = "windows")]
mod native {
    use super::super::{FAILED, INVALID};
    use super::*;
    use std::{
        mem::size_of,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::*,
        System::{Diagnostics::ToolHelp::*, Threading::*},
        UI::WindowsAndMessaging::*,
    };
    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    struct Windows<'a> {
        processes: &'a Processes,
        titles: Vec<(u32, String)>,
    }
    unsafe extern "system" fn child(hwnd: HWND, context: LPARAM) -> i32 {
        let (host, owner) = &mut *(context as *mut (u32, ChildOwner));
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let mut class = [0u16; 128];
        let n = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        owner.consider(*host, pid, &String::from_utf16_lossy(&class[..n as usize]));
        owner.core.is_none() as i32
    }
    unsafe extern "system" fn window(hwnd: HWND, context: LPARAM) -> i32 {
        if IsWindowVisible(hwnd) != 0 {
            let mut title = [0u16; 512];
            let len = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
            let mut pid = 0;
            if len > 0 && GetWindowThreadProcessId(hwnd, &mut pid) != 0 {
                let windows = &mut *(context as *mut Windows);
                if windows
                    .processes
                    .get(&pid)
                    .is_some_and(|(_, n)| n.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
                {
                    let mut owner = (pid, ChildOwner::default());
                    EnumChildWindows(hwnd, Some(child), &mut owner as *mut _ as LPARAM);
                    let Some(app) = owner.1.pid() else {
                        return 1;
                    };
                    pid = app;
                }
                windows
                    .titles
                    .push((pid, String::from_utf16_lossy(&title[..len as usize])));
            }
        }
        1
    }

    fn snapshot() -> Result<Processes, &'static str> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Err(FAILED);
            }
            let handle = Handle(snapshot);
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut processes = Processes::new();
            if Process32FirstW(handle.0, &mut entry) == 0 {
                return Err(FAILED);
            }
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|u| *u == 0)
                    .unwrap_or(entry.szExeFile.len());
                processes.insert(
                    entry.th32ProcessID,
                    (
                        entry.th32ParentProcessID,
                        String::from_utf16_lossy(&entry.szExeFile[..len]),
                    ),
                );
                if Process32NextW(handle.0, &mut entry) == 0 {
                    if GetLastError() != ERROR_NO_MORE_FILES {
                        return Err(FAILED);
                    }
                    break;
                }
            }
            Ok(processes)
        }
    }
    pub fn list() -> Result<Vec<AudioCaptureTarget>, &'static str> {
        let processes = snapshot()?;
        let mut windows = Windows {
            processes: &processes,
            titles: Vec::new(),
        };
        if unsafe { EnumWindows(Some(window), &mut windows as *mut _ as LPARAM) } == 0 {
            return Err(FAILED);
        }
        Ok(targets(&processes, windows.titles, std::process::id()))
    }

    pub(in super::super) struct ProcessWatch {
        pid: u32,
        handle: Option<Handle>,
        next_check: Instant,
    }
    impl ProcessWatch {
        pub(in super::super) fn open(pid: u32) -> Result<Self, &'static str> {
            let own = std::process::id();
            if pid == 0 || pid == own {
                return Err(INVALID);
            }
            let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
            let handle = if raw.is_null() {
                match unsafe { GetLastError() } {
                    ERROR_INVALID_PARAMETER => return Err(INVALID),
                    ERROR_ACCESS_DENIED => None,
                    _ => return Err(FAILED),
                }
            } else {
                Some(Handle(raw))
            };
            if !eligible(&snapshot()?, pid, own) {
                return Err(INVALID);
            }
            Ok(Self {
                pid,
                handle,
                next_check: Instant::now() + Duration::from_secs(1),
            })
        }
        pub(in super::super) fn check(&mut self) -> Result<(), &'static str> {
            if Instant::now() >= self.next_check {
                self.next_check = Instant::now() + Duration::from_secs(1);
                let alive = match &self.handle {
                    Some(h) => unsafe { WaitForSingleObject(h.0, 0) == WAIT_TIMEOUT },
                    None => eligible(&snapshot()?, self.pid, std::process::id()),
                };
                if !alive {
                    return Err(FAILED);
                }
            }
            Ok(())
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn window_roots_exclude_rinco_descendants_and_ancestors() {
        let procs = [
            (1, 0, "shell"),
            (2, 1, "rinco"),
            (3, 2, "webview"),
            (4, 3, "webview"),
            (5, 1, "Game"),
            (6, 5, "game"),
            (7, 1, "Browser"),
        ]
        .into_iter()
        .map(|(id, parent, name)| (id, (parent, name.into())))
        .collect();
        let windows = [
            (1, "launcher"),
            (2, "self"),
            (4, "child"),
            (6, "sub"),
            (5, "main"),
            (7, "browser"),
            (7, "duplicate"),
        ]
        .into_iter()
        .map(|(id, title)| (id, title.into()))
        .collect();
        let list = targets(&procs, windows, 2);
        assert_eq!(
            list.iter()
                .map(|t| (t.pid, t.title.as_str()))
                .collect::<Vec<_>>(),
            [(7, "browser"), (5, "main")]
        );
    }
    #[test]
    fn selection_survives_hidden_window_but_excludes_rinco_tree() {
        let processes = [(1, 0), (2, 1), (3, 2), (4, 3), (5, 1)]
            .map(|(id, parent)| (id, (parent, "app".into())))
            .into();
        for pid in [0, 1, 2, 3, 4, 42] {
            assert!(!eligible(&processes, pid, 2));
        }
        assert!(eligible(&processes, 5, 2));
    }
    #[test]
    fn frame_host_prefers_foreign_core_window_then_foreign_child() {
        let mut owner = ChildOwner::default();
        owner.consider(8, 8, "Windows.UI.Core.CoreWindow");
        assert_eq!(owner.pid(), None);
        owner.consider(8, 11, "Helper");
        assert_eq!(owner.pid(), Some(11));
        owner.consider(8, 12, "Windows.UI.Core.CoreWindow");
        assert_eq!(owner.pid(), Some(12));
    }
}
