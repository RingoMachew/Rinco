import { Channel, invoke } from "@tauri-apps/api/core";

export interface AudioCaptureTarget { pid: number; name: string; title: string }

// Interleaved stereo samples. Each write, eviction and read preserves frame alignment.
export class StereoPcmRing {
  private readonly data: Float32Array;
  private readAt = 0;
  private count = 0;
  constructor(frames = 5760) { this.data = new Float32Array(frames * 2); }
  write(bytes: ArrayBuffer) {
    if (bytes.byteLength % 4) return;
    const samples = new Int16Array(bytes);
    for (let i = Math.max(0, samples.length - this.data.length); i < samples.length; i++) {
      if (this.count === this.data.length) {
        this.readAt = (this.readAt + 1) % this.data.length;
        this.count--;
      }
      this.data[(this.readAt + this.count) % this.data.length] = samples[i] / 32768;
      this.count++;
    }
  }
  read(frames: number) {
    const out = new Float32Array(frames * 2);
    const n = Math.min(this.count, out.length);
    for (let i = 0; i < n; i++) out[i] = this.data[(this.readAt + i) % this.data.length];
    this.readAt = (this.readAt + n) % this.data.length;
    this.count -= n;
    return out;
  }
}

// Pull one 20 ms block ahead. A suspended worklet cannot accumulate port messages.
const processor = `
class AppPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = null;
    this.next = null;
    this.offset = 0;
    this.pending = false;
    this.port.onmessage = ({data}) => { this.pending = false; this.next = data; };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const [left,right] = out;
    for (let i = 0; i < left.length; i++) {
      if (!this.block || this.offset === this.block.length) {
        this.block = this.next;
        this.next = null;
        this.offset = 0;
      }
      if (!this.next && !this.pending) {
        this.pending = true;
        this.port.postMessage(null);
      }
      if (this.block) {
        left[i] = this.block[this.offset++];
        right[i] = this.block[this.offset++];
      }
    }
    return true;
  }
}
registerProcessor("rinco-app-pcm", AppPcm);`;

async function createGraph(signal: AbortSignal, failed: () => void) {
  const context = new AudioContext({sampleRate: 48000});
  const url = URL.createObjectURL(new Blob([processor], {type:"text/javascript"}));
  let node: AudioWorkletNode | undefined;
  let track: MediaStreamTrack | undefined;
  signal.addEventListener("abort", () => {
    node?.port.close();
    node?.disconnect();
    track?.stop();
    void context.close().catch(() => {});
  }, {once:true});
  try {
    await Promise.all([context.resume(), context.audioWorklet.addModule(url)]);
    signal.throwIfAborted();
    const ring = new StereoPcmRing();
    node = new AudioWorkletNode(context, "rinco-app-pcm", {
      numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2],
    });
    node.onprocessorerror = failed;
    node.port.onmessage = () => {
      const block = ring.read(960);
      node!.port.postMessage(block, [block.buffer]);
    };
    const destination = context.createMediaStreamDestination();
    node.connect(destination);
    track = destination.stream.getAudioTracks()[0];
    return {track, write: (bytes: ArrayBuffer) => ring.write(bytes)};
  } finally { URL.revokeObjectURL(url); }
}

type Actions = {
  changed(): void;
  publish(track: MediaStreamTrack, title: string): Promise<void>;
  stopShare(): Promise<void>;
};

export class AppAudioCapture {
  error = "";
  target?: AudioCaptureTarget;
  private session?: AbortController;
  private nativeStarted = false;
  private starting?: Promise<void>;
  private stopping = Promise.resolve();
  private readonly actions: Actions;
  private readonly graph: typeof createGraph;
  constructor(actions: Actions, graph = createGraph) { this.actions = actions; this.graph = graph; }
  get active() { return !!this.session; }

  release() {
    if (!this.session) return this.stopping;
    this.session.abort();
    this.session = undefined;
    this.target = undefined;
    if (this.nativeStarted) {
      this.nativeStarted = false;
      const pending = this.starting;
      const stop = () => invoke<void>("cmd_stop_app_audio_capture");
      this.stopping = (async () => {
        await stop();
        // A stop can reach the Rust dispatcher ahead of an in-flight start.
        // Fence the next capture until both commands have completed.
        if (pending) {
          await pending.catch(() => {});
          await stop();
        }
      })().catch(() => {
        this.error = "app_audio_capture_failed";
        this.actions.changed();
      });
    }
    this.actions.changed();
    return this.stopping;
  }

  async start(target: AudioCaptureTarget) {
    if (this.active) return;
    const session = new AbortController();
    this.session = session;
    this.target = target;
    this.error = "";
    this.actions.changed();
    let published = false;
    const fail = (error: unknown) => {
      if (this.session !== session) return;
      const code = String(error);
      this.error = ["invalid_capture_target","app_audio_unsupported"].includes(code) ? code : "app_audio_capture_failed";
      void this.release();
      if (published) void this.actions.stopShare().catch(() => {});
    };
    try {
      const output = await this.graph(session.signal, () => fail("app_audio_capture_failed"));
      await this.stopping;
      if (session.signal.aborted) return;
      const channel = new Channel<ArrayBuffer>();
      channel.onmessage = bytes => {
        if (session.signal.aborted) return;
        if (bytes.byteLength === 0) fail("app_audio_capture_failed");
        else output.write(bytes);
      };
      this.nativeStarted = true;
      const starting = invoke<void>("cmd_start_app_audio_capture", {pid:target.pid, channel});
      this.starting = starting;
      try { await starting; }
      finally { if (this.starting === starting) this.starting = undefined; }
      if (session.signal.aborted) return;
      published = true;
      // Only publish the executable name. A window title may contain a private document name.
      await this.actions.publish(output.track,target.name);
    } catch (error) { fail(error); }
  }
}
