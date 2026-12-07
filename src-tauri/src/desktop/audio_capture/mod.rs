use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc,
};
use std::thread;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::oneshot;

const FAILED: &str = "app_audio_capture_failed";
const INVALID: &str = "invalid_capture_target";
const UNSUPPORTED: &str = "app_audio_unsupported";
type Outcome = Result<(), &'static str>;
type AudioChannel = Channel<InvokeResponseBody>;

#[derive(Debug, PartialEq, Serialize)]
pub struct AudioCaptureTarget {
    pid: u32,
    name: String,
    title: String,
}
#[cfg(any(target_os = "windows", test))]
mod targets;
#[cfg(target_os = "windows")]
mod wasapi;
#[cfg(any(target_os = "windows", test))]
fn append_pcm(pending: &mut Vec<u8>, frames: usize, pcm: Option<&[u8]>) {
    match pcm {
        Some(data) => pending.extend_from_slice(data),
        None => pending.resize(pending.len() + frames * 4, 0),
    }
}

#[cfg(target_os = "windows")]
pub use targets::list;
#[cfg(not(target_os = "windows"))]
pub fn list() -> Result<Vec<AudioCaptureTarget>, &'static str> {
    Ok(vec![])
}

enum Request {
    Start(u32, AudioChannel, oneshot::Sender<Outcome>),
    Stop(oneshot::Sender<()>),
    Exit,
}

pub struct AppAudioCaptureManager {
    requests: mpsc::Sender<Request>,
    supervisor: Option<thread::JoinHandle<()>>,
}

impl AppAudioCaptureManager {
    pub fn new() -> Self {
        let (requests, receiver) = mpsc::channel();
        let supervisor = thread::spawn(move || {
            let mut worker: Option<(Arc<AtomicBool>, thread::JoinHandle<()>)> = None;
            while let Ok(request) = receiver.recv() {
                if let Some((cancel, handle)) = worker.take() {
                    cancel.store(true, Ordering::Release);
                    handle.thread().unpark();
                    let _ = handle.join();
                }
                match request {
                    Request::Stop(done) => {
                        let _ = done.send(());
                    }
                    Request::Exit => break,
                    Request::Start(pid, channel, ready) => {
                        let cancel = Arc::new(AtomicBool::new(false));
                        let flag = cancel.clone();
                        let handle = thread::spawn(move || {
                            let mut ready = Some(ready);
                            #[cfg(target_os = "windows")]
                            let result = wasapi::capture(pid, &channel, &flag, &mut ready);
                            #[cfg(not(target_os = "windows"))]
                            let result = {
                                let _ = (pid, flag);
                                Err(UNSUPPORTED)
                            };
                            if let Some(reply) = ready {
                                let _ = reply.send(result);
                            } else if result.is_err() {
                                // Empty binary frame marks abnormal termination on this capture's channel.
                                let _ = channel.send(InvokeResponseBody::Raw(Vec::new()));
                            }
                        });
                        worker = Some((cancel, handle));
                    }
                }
            }
        });
        Self {
            requests,
            supervisor: Some(supervisor),
        }
    }
    pub async fn start(&self, pid: u32, channel: AudioChannel) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.requests
            .send(Request::Start(pid, channel, tx))
            .map_err(|_| FAILED)?;
        rx.await.map_err(|_| FAILED)?.map_err(str::to_owned)
    }
    pub async fn stop(&self) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.requests.send(Request::Stop(tx)).map_err(|_| FAILED)?;
        rx.await.map_err(|_| FAILED.into())
    }
}

impl Drop for AppAudioCaptureManager {
    fn drop(&mut self) {
        let _ = self.requests.send(Request::Exit);
        if let Some(handle) = self.supervisor.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pcm_keeps_interleaved_bytes_and_silence_length() {
        let mut bytes = Vec::new();
        append_pcm(&mut bytes, 1, Some(&[0, 128, 255, 127]));
        append_pcm(&mut bytes, 2, None);
        assert_eq!(bytes, [0, 128, 255, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn rejects_own_pid_before_activation() {
        let mgr = AppAudioCaptureManager::new();
        assert_eq!(
            mgr.start(std::process::id(), Channel::new(|_| Ok(())))
                .await,
            Err(INVALID.into())
        );
        mgr.stop().await.unwrap();
    }
}
