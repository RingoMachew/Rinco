use super::*;

pub(super) struct Writer(JoinHandle<()>);

impl Drop for Writer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) fn spawn<S, R: tauri::Runtime>(
    mut ws_sink: futures_util::stream::SplitSink<tokio_tungstenite::WebSocketStream<S>, Message>,
    mut out_rx: mpsc::Receiver<SignalEnvelope>,
    mut avatar_rx: mpsc::Receiver<Arc<crate::storage::avatar::Avatar>>,
    app_write: Option<AppHandle<R>>,
    remote_addr: SocketAddr,
) -> Writer
where S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    Writer(tokio::spawn(async move {
        loop {
            let env = tokio::select! {
                biased;
                Some(env) = out_rx.recv() => env,
                Some(image) = avatar_rx.recv() => SignalEnvelope::new("avatar_data", json!(image.as_ref())),
                else => break,
            };
            if let Ok(text) = serde_json::to_string(&env) {
                if let Err(e) = ws_sink.send(Message::Text(text.into())).await {
                    log_host(
                        app_write.as_ref(),
                        "warn",
                        "wss-server",
                        format!("向 {} 发送消息失败: {}", remote_addr, e),
                    );
                    break;
                }
            }
        }
    }))
}
