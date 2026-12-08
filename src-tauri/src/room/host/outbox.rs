use super::SignalEnvelope;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, Notify};

#[derive(Clone)]
pub struct PeerOutbox {
    sender: mpsc::Sender<SignalEnvelope>,
    pub(super) attachment_notices: broadcast::Sender<SignalEnvelope>,
    pub(super) overflow: Arc<Notify>,
}

impl PeerOutbox {
    pub fn new() -> (Self, mpsc::Receiver<SignalEnvelope>) {
        let (sender, receiver) = mpsc::channel(256);
        (
            Self {
                sender,
                attachment_notices: broadcast::channel(32).0,
                overflow: Arc::new(Notify::new()),
            },
            receiver,
        )
    }

    // Keep the same history window as the FIFO cache without consuming signaling slots.
    pub(crate) fn send_attachment_notice(&self, message: SignalEnvelope) {
        let _ = self.attachment_notices.send(message);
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
