use super::SignalEnvelope;
use std::sync::Arc;
use tokio::sync::{mpsc, Notify};

#[derive(Clone)]
pub struct PeerOutbox {
    sender: mpsc::Sender<SignalEnvelope>,
    pub(super) overflow: Arc<Notify>,
}

impl PeerOutbox {
    pub fn new() -> (Self, mpsc::Receiver<SignalEnvelope>) {
        let (sender, receiver) = mpsc::channel(256);
        (Self { sender, overflow: Arc::new(Notify::new()) }, receiver)
    }

    pub fn send(&self, message: SignalEnvelope) -> Result<(), &'static str> {
        self.sender.try_send(message).map_err(|error| {
            if matches!(error, mpsc::error::TrySendError::Full(_)) {
                self.overflow.notify_one();
            }
            "Peer signaling unavailable"
        })
    }
}
