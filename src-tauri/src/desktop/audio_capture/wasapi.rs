use super::*;
use std::{
    ffi::c_void,
    ptr::{null, null_mut},
    sync::atomic::AtomicU32,
    time::{Duration, Instant},
};
use windows_sys::{
    core::{IID_IUnknown, IUnknown_Vtbl, GUID},
    Win32::{
        Foundation::*,
        Media::Audio::*,
        System::{
            Com::{StructuredStorage::PROPVARIANT, *},
            Variant::VT_BLOB,
        },
    },
};

type Ptr = *mut c_void;
const AUDIO_CLIENT: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
const CAPTURE_CLIENT: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);
const HANDLER: GUID = GUID::from_u128(0x41d949ab_9862_444a_80f6_c261334da5eb);
const AGILE: GUID = GUID::from_u128(0x94ea2b94_e9cc_49e0_c0ff_ee64ca8f5b90);

// windows-sys exposes the activation function but omits COM method tables.
// Layouts follow audioclient.h and mmdeviceapi.h; unused slots are pointer-sized.
#[repr(C)]
struct ClientVtbl {
    unknown: IUnknown_Vtbl,
    initialize:
        unsafe extern "system" fn(Ptr, i32, u32, i64, i64, *const WAVEFORMATEX, *const GUID) -> i32,
    format_methods: [usize; 6],
    start: unsafe extern "system" fn(Ptr) -> i32,
    stop: unsafe extern "system" fn(Ptr) -> i32,
    reset_and_event: [usize; 2],
    service: unsafe extern "system" fn(Ptr, *const GUID, *mut Ptr) -> i32,
}
#[repr(C)]
struct CaptureVtbl {
    unknown: IUnknown_Vtbl,
    buffer:
        unsafe extern "system" fn(Ptr, *mut *mut u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32,
    release: unsafe extern "system" fn(Ptr, u32) -> i32,
    next: unsafe extern "system" fn(Ptr, *mut u32) -> i32,
}
#[repr(C)]
struct OperationVtbl {
    unknown: IUnknown_Vtbl,
    result: unsafe extern "system" fn(Ptr, *mut i32, *mut Ptr) -> i32,
}
struct Com(Ptr);
impl Com {
    fn new(ptr: Ptr) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }
    unsafe fn table<T>(&self) -> &T {
        &**(self.0 as *const *const T)
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe {
            (self.table::<IUnknown_Vtbl>().Release)(self.0);
        }
    }
}
struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}
#[repr(C)]
struct CompletionVtbl {
    unknown: IUnknown_Vtbl,
    complete: unsafe extern "system" fn(Ptr, Ptr) -> i32,
}
#[repr(C)]
// The completion callback and the capture thread belong to the same COM MTA.
struct MtaClient(Com);
unsafe impl Send for MtaClient {}
#[repr(C)]
struct Completion {
    vtbl: &'static CompletionVtbl,
    refs: AtomicU32,
    done: mpsc::Sender<Result<MtaClient, &'static str>>,
}

unsafe extern "system" fn query(this: Ptr, iid: *const GUID, out: *mut Ptr) -> i32 {
    if iid.is_null() || out.is_null() {
        return E_POINTER;
    }
    *out = null_mut();
    if ![IID_IUnknown, AGILE, HANDLER].iter().any(|g| {
        g.data1 == (*iid).data1
            && g.data2 == (*iid).data2
            && g.data3 == (*iid).data3
            && g.data4 == (*iid).data4
    }) {
        return E_NOINTERFACE;
    }
    add_ref(this);
    *out = this;
    S_OK
}
unsafe extern "system" fn add_ref(this: Ptr) -> u32 {
    (*(this as *const Completion))
        .refs
        .fetch_add(1, Ordering::Relaxed)
        + 1
}
unsafe extern "system" fn release(this: Ptr) -> u32 {
    let remaining = (*(this as *const Completion))
        .refs
        .fetch_sub(1, Ordering::AcqRel)
        - 1;
    if remaining == 0 {
        drop(Box::from_raw(this as *mut Completion));
    }
    remaining
}
unsafe extern "system" fn complete(this: Ptr, operation: Ptr) -> i32 {
    if operation.is_null() {
        let _ = (*(this as *const Completion)).done.send(Err(FAILED));
        return E_POINTER;
    }
    let table = &**(operation as *const *const OperationVtbl);
    let mut result = E_FAIL;
    let mut client = null_mut();
    let hr = (table.result)(operation, &mut result, &mut client);
    let outcome = activation(hr)
        .and_then(|_| activation(result))
        .and_then(|_| Com::new(client).map(MtaClient).ok_or(FAILED));
    let _ = (*(this as *const Completion)).done.send(outcome);
    S_OK
}
static CALLBACK: CompletionVtbl = CompletionVtbl {
    unknown: IUnknown_Vtbl {
        QueryInterface: query,
        AddRef: add_ref,
        Release: release,
    },
    complete,
};
fn check(hr: i32) -> Outcome {
    if hr < 0 {
        Err(FAILED)
    } else {
        Ok(())
    }
}
fn activation(hr: i32) -> Outcome {
    if matches!(
        hr,
        E_INVALIDARG | E_NOTIMPL | E_NOINTERFACE | HRESULT_FROM_WIN32_NOT_SUPPORTED
    ) {
        Err(UNSUPPORTED)
    } else {
        check(hr)
    }
}
const HRESULT_FROM_WIN32_NOT_SUPPORTED: i32 = 0x80070032u32 as i32;
unsafe fn activate(pid: u32, cancel: &AtomicBool) -> Result<Com, &'static str> {
    let (done, result) = mpsc::channel();
    let handler = Com(Box::into_raw(Box::new(Completion {
        vtbl: &CALLBACK,
        refs: AtomicU32::new(1),
        done,
    }))
    .cast());
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    };
    let mut variant = PROPVARIANT::default();
    variant.Anonymous.Anonymous.vt = VT_BLOB;
    variant.Anonymous.Anonymous.Anonymous.blob = BLOB {
        cbSize: size_of_val(&params) as u32,
        pBlobData: (&mut params as *mut AUDIOCLIENT_ACTIVATION_PARAMS).cast(),
    };
    let mut op = null_mut();
    activation(ActivateAudioInterfaceAsync(
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        &AUDIO_CLIENT,
        &variant,
        handler.0,
        &mut op,
    ))?;
    let _operation = Com::new(op).ok_or(FAILED)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if cancel.load(Ordering::Acquire) || Instant::now() >= deadline {
            return Err(FAILED);
        }
        match result.recv_timeout(Duration::from_millis(10)) {
            Ok(client) => return client.map(|c| c.0),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(FAILED),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
        }
    }
}

pub fn capture(
    pid: u32,
    channel: &AudioChannel,
    cancel: &AtomicBool,
    ready: &mut Option<oneshot::Sender<Outcome>>,
) -> Outcome {
    let mut process = super::targets::ProcessWatch::open(pid)?;
    unsafe { capture_selected(pid, || process.check(), channel, cancel, ready) }
}

unsafe fn capture_selected(
    pid: u32,
    check_process: impl FnMut() -> Outcome,
    channel: &AudioChannel,
    cancel: &AtomicBool,
    ready: &mut Option<oneshot::Sender<Outcome>>,
) -> Outcome {
    check(CoInitializeEx(null(), COINIT_MULTITHREADED as u32))?;
    let _apt = Apartment;
    let client = activate(pid, cancel)?;
    let audio = client.table::<ClientVtbl>();
    let format = WAVEFORMATEX {
        wFormatTag: 1,
        nChannels: 2,
        nSamplesPerSec: 48000,
        nAvgBytesPerSec: 192000,
        nBlockAlign: 4,
        wBitsPerSample: 16,
        cbSize: 0,
    };
    check((audio.initialize)(
        client.0,
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        1_000_000,
        0,
        &format,
        null(),
    ))?;
    let mut service = null_mut();
    check((audio.service)(client.0, &CAPTURE_CLIENT, &mut service))?;
    let reader = Com::new(service).ok_or(FAILED)?;
    check((audio.start)(client.0))?;
    let _ = ready.take().unwrap().send(Ok(()));
    let result = read_packets(&reader, check_process, cancel, channel);
    (audio.stop)(client.0);
    result
}

unsafe fn read_packets(
    reader: &Com,
    mut check_process: impl FnMut() -> Outcome,
    cancel: &AtomicBool,
    channel: &AudioChannel,
) -> Outcome {
    let api = reader.table::<CaptureVtbl>();
    let mut pending = Vec::with_capacity(7680);
    while !cancel.load(Ordering::Acquire) {
        check_process()?;
        let mut count = 0;
        check((api.next)(reader.0, &mut count))?;
        if count == 0 {
            thread::park_timeout(Duration::from_millis(5));
            continue;
        }
        let (mut data, mut frames, mut flags) = (null_mut(), 0, 0);
        let hr = (api.buffer)(
            reader.0,
            &mut data,
            &mut frames,
            &mut flags,
            null_mut(),
            null_mut(),
        );
        if hr == AUDCLNT_S_BUFFER_EMPTY {
            continue;
        }
        check(hr)?;
        let pcm = if flags & AUDCLNT_BUFFERFLAGS_SILENT as u32 != 0 || data.is_null() {
            None
        } else {
            Some(std::slice::from_raw_parts(data, frames as usize * 4))
        };
        append_pcm(&mut pending, frames as usize, pcm);
        check((api.release)(reader.0, frames))?;
        while pending.len() >= 3840 {
            channel
                .send(InvokeResponseBody::Raw(pending.drain(..3840).collect()))
                .map_err(|_| FAILED)?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "wasapi_tests.rs"]
mod tests;
