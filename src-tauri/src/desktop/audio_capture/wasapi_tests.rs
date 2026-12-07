use super::*;
use std::mem::size_of;

#[test]
fn null_com_outputs_are_rejected() {
    assert!(Com::new(null_mut()).is_none());
}

#[test]
#[ignore = "requires a Windows audio output; plays a quiet synthetic test tone"]
fn synthetic_process_loopback() {
    // Exercise the native ABI using only audio produced by this test executable.
    let (ready, mut started) = oneshot::channel();
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || unsafe {
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                if bytes.len() == 3840
                    && bytes.chunks_exact(4).any(|frame| {
                        let left = i16::from_le_bytes([frame[0], frame[1]]);
                        let right = i16::from_le_bytes([frame[2], frame[3]]);
                        left > 8 && right < -8
                    })
                {
                    let _ = tx.send(());
                }
            }
            Ok(())
        });
        capture_selected(
            std::process::id(),
            || Ok(()),
            &channel,
            &flag,
            &mut Some(ready),
        )
    });
    let deadline = Instant::now() + Duration::from_secs(8);
    while matches!(started.try_recv(), Err(oneshot::error::TryRecvError::Empty))
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(10));
    }
    let mut samples = Vec::new();
    for i in 0..24000 {
        let sample = ((i as f32 * 0.0576).sin() * 128.) as i16;
        samples.extend([sample, -sample]);
    }
    let (render_status, received) = unsafe {
        let format = WAVEFORMATEX {
            wFormatTag: 1,
            nChannels: 2,
            nSamplesPerSec: 48000,
            nAvgBytesPerSec: 192000,
            nBlockAlign: 4,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        let mut output = null_mut();
        let mut status = waveOutOpen(&mut output, WAVE_MAPPER, &format, 0, 0, 0);
        if status != 0 {
            for id in 0..waveOutGetNumDevs() {
                status = waveOutOpen(&mut output, id, &format, 0, 0, 0);
                if status == 0 {
                    break;
                }
            }
        }
        let mut received = false;
        if status == 0 {
            let mut header = WAVEHDR {
                lpData: samples.as_mut_ptr().cast(),
                dwBufferLength: (samples.len() * 2) as u32,
                ..Default::default()
            };
            let size = size_of::<WAVEHDR>() as u32;
            status = waveOutPrepareHeader(output, &mut header, size);
            if status == 0 {
                status = waveOutWrite(output, &mut header, size);
                received = rx.recv_timeout(Duration::from_secs(2)).is_ok();
                waveOutReset(output);
                waveOutUnprepareHeader(output, &mut header, size);
            }
            waveOutClose(output);
        }
        (status, received)
    };
    cancel.store(true, Ordering::Release);
    worker.thread().unpark();
    worker.join().unwrap().unwrap();
    assert_eq!(
        render_status, 0,
        "opening or writing the test output failed (MMRESULT)"
    );
    assert!(received, "expected the stereo marker in a 20 ms PCM block");
}
