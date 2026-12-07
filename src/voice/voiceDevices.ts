import type { AudioLevels } from "../session/types.ts";
import {
  type AudioProcessingOptions,
  buildAudioTrackConstraints,
  clamp,
  DEFAULT_AUDIO_PROCESSING,
  InputAudioPipeline,
} from "./audioPipeline.ts";
import { PeerSession } from "./peerSession.ts";
import { createSyntheticAudioSource, type SyntheticAudioSource } from "./syntheticAudio.ts";
import type { VoiceEngineCallbacks } from "./voiceEngine.ts";

export abstract class VoiceDevices {
  private syntheticEnabled = false;
  private toneHz = 330;
  private syntheticSource: SyntheticAudioSource | null = null;

  public async setSyntheticAudioMode(enabled: boolean, toneHz = 330): Promise<void> {
    if (this.syntheticEnabled === enabled && (!enabled || this.toneHz === toneHz)) return;
    this.syntheticEnabled = enabled;
    this.toneHz = toneHz;
    if (this.pendingCapture || this.inputPipeline.hasLiveTrack()) {
      await this.switchInputDevice(this.inputDeviceId);
    }
  }

  protected releaseInput(): void {
    this.inputPipeline.teardown();
    this.syntheticSource?.dispose();
    this.syntheticSource = null;
  }
  protected readonly callbacks: VoiceEngineCallbacks;
  protected readonly inputPipeline = new InputAudioPipeline();

  protected sessions = new Map<string, PeerSession>();

  private muted = true;
  private deafened = false;
  private inputGain = 1.0;
  private outputVolume = 1.0;
  private inputDeviceId: string | null = null;
  protected outputDeviceId: string | null = null;
  private outputPausedByDeviceLoss = false;
  private outputSwitch: Promise<void> = Promise.resolve();

  private audioProcessing: AudioProcessingOptions = { ...DEFAULT_AUDIO_PROCESSING };

  protected lifecycleEpoch = 0;
  protected captureGeneration = 0;
  protected pendingCapture: {
    deviceId: string | null;
    options: AudioProcessingOptions;
    promise: Promise<MediaStreamTrack>;
  } | null = null;

  constructor(callbacks: VoiceEngineCallbacks) {
    this.callbacks = callbacks;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public isDeafened(): boolean {
    return this.deafened;
  }

  public isOutputPausedByDeviceLoss(): boolean {
    return this.outputPausedByDeviceLoss;
  }

  public getEffectiveOutputGain(peerVolume = 1.0): number {
    if (this.deafened || this.outputPausedByDeviceLoss) return 0;
    return this.outputVolume * peerVolume;
  }

  public setDeafened(nextDeafened: boolean): boolean {
    this.deafened = nextDeafened;
    for (const session of this.sessions.values()) {
      session.applyOutputGain();
    }
    this.callbacks.onLog(
      "info",
      "voice",
      `听筒状态切换: ${nextDeafened ? "DEAFENED (已屏蔽远端语音)" : "NORMAL"}`,
    );
    return this.deafened;
  }

  public getInputGain(): number {
    return this.inputGain;
  }

  public getOutputVolume(): number {
    return this.outputVolume;
  }

  public async setAudioProcessingOptions(options: AudioProcessingOptions): Promise<void> {
    const changed =
      this.audioProcessing.echoCancellation !== options.echoCancellation ||
      this.audioProcessing.noiseSuppression !== options.noiseSuppression ||
      this.audioProcessing.autoGainControl !== options.autoGainControl;
    if (!changed) return;
    this.audioProcessing = { ...options };
    if (!this.pendingCapture && !this.inputPipeline.hasLiveTrack()) {
      return;
    }

    try {
      await this.switchInputDevice(this.inputDeviceId);
    } catch (err) {
      this.callbacks.onLog("warn", "voice", `更新 3A 音频处理约束失败: ${String(err)}`);
    }
  }

  private bindRawTrackEnded(track: MediaStreamTrack): void {
    track.onended = () => {
      this.handleInputTrackEnded("麦克风轨道意外结束（设备可能已断开）");
    };
  }

  private handleInputTrackEnded(reason: string): void {
    if (!this.inputPipeline.rawTrack && this.muted) return;
    this.setMuted(true);
    this.releaseInput();
    this.callbacks.onLog("warn", "voice", `${reason}，已自动锁定静音`);
    this.callbacks.onInputDeviceLost?.(true, reason);
  }

  public handleDevicesChanged(devices: MediaDeviceInfo[]): void {
    const audioInputs = devices.filter((d) => d.kind === "audioinput");
    const audioOutputs = devices.filter((d) => d.kind === "audiooutput");

    if (
      !this.syntheticEnabled && this.inputDeviceId !== null &&
      this.inputPipeline.hasLiveTrack() &&
      !audioInputs.some((d) => d.deviceId === this.inputDeviceId)
    ) {
      this.handleInputTrackEnded("当前选中的麦克风设备已拔出");
    }

    if (
      this.outputDeviceId !== null &&
      !audioOutputs.some((d) => d.deviceId === this.outputDeviceId)
    ) {
      this.pauseMissingOutput(this.outputDeviceId);
    }
  }

  protected pauseMissingOutput(id: string | null): void {
    if (this.outputPausedByDeviceLoss || this.outputDeviceId !== id) return;
    this.outputPausedByDeviceLoss = true;
    for (const session of this.sessions.values()) session.pauseOutput();
    this.callbacks.onLog("warn", "voice", "Selected audio output unavailable. Playback paused.");
    this.callbacks.onOutputDeviceLost?.(true, id ?? undefined);
  }

  public async resolveOutputDeviceLoss(newDeviceId: string | null): Promise<void> {
    return this.setOutputDevice(newDeviceId);
  }

  public sampleMemberAmplitude(id: string, local: boolean): number {
    return local ? this.inputPipeline.sampleAmplitude(this.muted) : this.sessions.get(id)?.sampleOutputAmplitude() ?? 0;
  }

  public sampleAmplitudes(): { input: number; output: number } {
    const input = this.inputPipeline.sampleAmplitude(this.muted);
    let output = 0;
    for (const session of this.sessions.values()) {
      const amp = session.sampleOutputAmplitude();
      if (amp > output) output = amp;
    }
    return { input, output };
  }

  public sampleAudioLevels(): AudioLevels {
    const { input, output } = this.sampleAmplitudes();
    return {
      inputLevel: Math.round(input * 100),
      outputLevel: Math.round(output * 100),
    };
  }

  public async ensureMicrophone(deviceId: string | null): Promise<MediaStreamTrack> {
    const epoch = this.lifecycleEpoch;
    let requestedDevice = deviceId;
    // A device/3A change may supersede capture while a peer is still joining.
    while (true) {
      const capture = this.acquireMicrophone(requestedDevice, false);
      const generation = this.captureGeneration;
      try {
        return await capture;
      } catch (err) {
        if (epoch !== this.lifecycleEpoch || generation === this.captureGeneration) throw err;
        requestedDevice = this.inputDeviceId;
      }
    }
  }

  private async acquireMicrophone(deviceId: string | null, force: boolean): Promise<MediaStreamTrack> {
    const pending = this.pendingCapture;
    if (pending && pending.deviceId === deviceId && pending.options === this.audioProcessing) {
      return pending.promise;
    }
    if (!force && !pending && this.inputDeviceId === deviceId && this.inputPipeline.hasLiveTrack()) {
      this.inputPipeline.applyMuteAndGain(this.muted, this.inputGain);
      return this.inputPipeline.processedTrack!;
    }

    this.inputDeviceId = deviceId;
    const generation = ++this.captureGeneration;
    const promise = this.captureMicrophone(deviceId, generation);
    this.pendingCapture = { deviceId, options: this.audioProcessing, promise };
    try {
      return await promise;
    } finally {
      if (this.pendingCapture?.promise === promise) this.pendingCapture = null;
    }
  }

  private async captureMicrophone(deviceId: string | null, generation: number): Promise<MediaStreamTrack> {
    const audioConstraints = buildAudioTrackConstraints(deviceId, this.audioProcessing);
    const source = this.syntheticEnabled
      ? (this.callbacks.syntheticAudioFactory ?? createSyntheticAudioSource)({ toneHz: this.toneHz })
      : null;
    const stream = source?.stream ?? await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    const tracks = stream.getAudioTracks();
    if (generation !== this.captureGeneration) {
      source?.dispose();
      for (const stale of tracks) stale.stop();
      throw new DOMException("Microphone request superseded", "AbortError");
    }
    const [track, ...unused] = tracks;
    for (const extra of unused) extra.stop();
    if (!track) {
      source?.dispose();
      throw new Error("未获取到可用的音频输入轨道");
    }

    this.releaseInput();
    this.syntheticSource = source;
    this.bindRawTrackEnded(track);
    try {
      await this.inputPipeline.buildProcessedInput(
        stream, track, this.muted, this.inputGain,
        (msg) => this.callbacks.onLog("warn", "voice", msg),
      );
    } catch (err) {
      if (this.inputPipeline.rawTrack === track) this.releaseInput();
      throw err;
    }
    if (generation !== this.captureGeneration) {
      if (this.inputPipeline.rawTrack === track) this.releaseInput();
      throw new DOMException("Microphone request superseded", "AbortError");
    }
    const processed = this.inputPipeline.processedTrack!;
    this.inputPipeline.applyMuteAndGain(this.muted, this.inputGain);
    for (const session of this.sessions.values()) {
      if (generation !== this.captureGeneration) break;
      await session.replaceTrack(processed);
    }
    if (generation !== this.captureGeneration) {
      throw new DOMException("Microphone request superseded", "AbortError");
    }
    this.callbacks.onInputDeviceLost?.(false);
    this.callbacks.onLog(
      "info",
      "voice",
      `已捕获麦克风轨道 "${track.label || "default"}" (track.enabled=${processed.enabled}, gain=${Math.round(this.inputGain * 100)}%)`,
    );
    return processed;
  }

  public setMuted(nextMuted: boolean): boolean {
    this.muted = nextMuted;
    this.inputPipeline.applyMuteAndGain(this.muted, this.inputGain);
    if (!nextMuted) {
      this.callbacks.onInputDeviceLost?.(false);
    }
    this.callbacks.onLog(
      "info",
      "voice",
      `麦克风状态切换: ${nextMuted ? "MUTED" : "LIVE"} (track.enabled=${!nextMuted})`,
    );
    return this.muted;
  }

  public setInputGain(gain: number): number {
    const clamped = clamp(gain, 0.0, 2.0, 1.0);
    this.inputGain = clamped;
    this.inputPipeline.applyMuteAndGain(this.muted, this.inputGain);
    return clamped;
  }

  public setOutputVolume(volume: number): number {
    const clamped = clamp(volume, 0.0, 2.0, 1.0);
    this.outputVolume = clamped;
    for (const session of this.sessions.values()) {
      session.applyOutputGain();
    }
    return clamped;
  }

  public async switchInputDevice(deviceId: string | null): Promise<void> {
    await this.acquireMicrophone(deviceId, true);
  }

  public async setOutputDevice(deviceId: string | null): Promise<void> {
    // Settings changes and the recovery dialog can request a sink concurrently.
    const switching = this.outputSwitch.then(async () => {
      const recovering = this.outputPausedByDeviceLoss;
      const previous = this.outputDeviceId;
      this.outputDeviceId = deviceId;
      try {
        for (const session of this.sessions.values()) {
          await session.resumeOutput(deviceId);
        }
      } catch (err) {
        this.outputDeviceId = previous;
        if (!this.outputPausedByDeviceLoss) {
          // Include the failing session: its share sink may already have switched.
          const rollback = await Promise.allSettled(Array.from(this.sessions.values(),
            session => session.setOutputDevice(previous)));
          if (rollback.some(result => result.status === "rejected")) this.pauseMissingOutput(previous);
        }
        if (this.outputPausedByDeviceLoss) {
          for (const session of this.sessions.values()) session.pauseOutput();
        }
        throw err;
      }
      if (!recovering && this.outputPausedByDeviceLoss) {
        for (const session of this.sessions.values()) session.pauseOutput();
        return;
      }
      this.outputDeviceId = deviceId;
      this.outputPausedByDeviceLoss = false;
      for (const session of this.sessions.values()) session.applyOutputGain();
      this.callbacks.onOutputDeviceLost?.(false);
      this.callbacks.onLog("info", "voice", `已切换输出设备 (setSinkId): ${deviceId ?? "系统默认"}`);
    });
    this.outputSwitch = switching.catch(() => {});
    return switching;
  }
}
