import { invoke } from "@tauri-apps/api/core";
import type {
  AudioLevels,
  IceRestartStatus,
  LogEvent,
  PeerVoiceStats,
  RoomSignalEvent,
  VoiceStatsSnapshot,
} from "../session/types";
import {
  type AudioProcessingOptions,
  buildAudioTrackConstraints,
  clamp,
  DEFAULT_AUDIO_PROCESSING,
  InputAudioPipeline,
} from "./audioPipeline.ts";
import { PeerSession, type PeerSessionHost } from "./peerSession.ts";
import { createSyntheticAudioSource, type SyntheticAudioSource } from "./syntheticAudio.ts";

export interface IceRestartFeedback {
  peerId?: string;
  status: IceRestartStatus;
  message: string;
}

export interface VoiceEngineCallbacks {
  syntheticAudioFactory?: typeof createSyntheticAudioSource;
  onLog: (level: LogEvent["level"], source: string, message: string) => void;
  onStats: (stats: VoiceStatsSnapshot) => void;
  onIceRestartState?: (feedback: IceRestartFeedback) => void;
  onInputDeviceLost?: (lost: boolean, reason?: string) => void;
  onOutputDeviceLost?: (lost: boolean, lostDeviceId?: string) => void;
  sendSignalOverride?: (
    kind: "offer" | "answer" | "ice",
    to: string,
    generation: number,
    data: unknown,
  ) => Promise<void>;
}

const MAX_PENDING_PRE_SESSION_SIGNALS = 64;

export class VoiceEngine {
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

  private releaseInput(): void {
    this.inputPipeline.teardown();
    this.syntheticSource?.dispose();
    this.syntheticSource = null;
  }
  private readonly callbacks: VoiceEngineCallbacks;
  private readonly inputPipeline = new InputAudioPipeline();
  private sharedTrack: MediaStreamTrack | null = null;
  private shareCapable: Set<string> | null = null;
  private activeSharers: Set<string> | null = null;
  private shareVolumes = new Map<string, number>();
  private shareMuted = new Set<string>();
  private sessions = new Map<string, PeerSession>();
  private signalingReconnecting = false;

  public setSignalingReconnecting(reconnecting: boolean): void {
    this.signalingReconnecting = reconnecting;
  }

  private rebuilds = new Map<string, { attempts: number; lastAt: number }>();
  private peerVolumes = new Map<string, number>();

  private muted = true;
  private deafened = false;
  private inputGain = 1.0;
  private outputVolume = 1.0;
  private inputDeviceId: string | null = null;
  private outputDeviceId: string | null = null;
  private outputPausedByDeviceLoss = false;
  private outputSwitch: Promise<void> = Promise.resolve();

  private audioProcessing: AudioProcessingOptions = { ...DEFAULT_AUDIO_PROCESSING };
  private opusLowLatency = true;
  private playoutDelayMs = 20;

  private lifecycleEpoch = 0;
  private captureGeneration = 0;
  private pendingCapture: {
    deviceId: string | null;
    options: AudioProcessingOptions;
    promise: Promise<MediaStreamTrack>;
  } | null = null;

  private syncChain: Promise<void> = Promise.resolve();
  private pendingPreSessionSignals = new Map<string, RoomSignalEvent[]>();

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

  private applyShareOutput(id: string, session = this.sessions.get(id)) {
    session?.setShareOutput(this.shareVolumes.get(id) ?? 1, this.shareMuted.has(id),
      this.activeSharers === null || this.activeSharers.has(id));
  }

  public setShareMembers(capable: string[], active: string[]) {
    const previous = this.shareCapable;
    this.shareCapable = new Set(capable);
    this.activeSharers = new Set(active);
    for (const [id, session] of this.sessions) {
      this.applyShareOutput(id, session);
      const supported = this.shareCapable.has(id);
      if (this.sharedTrack && supported !== (previous?.has(id) ?? true)) {
        void session.setSharedAudioTrack(supported ? this.sharedTrack : null)
          .catch(() => this.callbacks.onLog("warn", "voice", "Shared audio sender unavailable"));
      }
    }
  }

  public canShareTrack(track: MediaStreamTrack): boolean {
    return track !== this.inputPipeline.processedTrack && track !== this.inputPipeline.rawTrack &&
      track.kind === "audio" && track.readyState !== "ended";
  }

  public async setSharedAudioTrack(track: MediaStreamTrack | null) {
    if (track && !this.canShareTrack(track)) throw new Error("invalid_share_request");
    const old = this.sharedTrack;
    this.sharedTrack = track;
    if (old && old !== track) old.stop();
    const peers = [...this.sessions].map(([id, session]) => ({
      id, session, capable: this.shareCapable?.has(id) ?? true,
    }));
    const results = await Promise.allSettled(peers.map(({session, capable}) =>
      session.setSharedAudioTrack(capable ? track : null)));
    let capableFailures = 0;
    results.forEach((result, index) => {
      if (result.status === "fulfilled") return;
      const {id, capable} = peers[index];
      if (capable) capableFailures++;
      this.callbacks.onLog("warn", "voice", `[${id}] Shared audio sender unavailable`);
    });
    if (capableFailures && capableFailures === peers.filter(p => p.capable).length)
      throw new Error("invalid_share_request");
  }

  public setPeerShareVolume(id: string, volume: number) {
    const applied = clamp(volume, 0, 2, 1);
    this.shareVolumes.set(id, applied);
    this.applyShareOutput(id);
    return applied;
  }

  public setPeerShareMuted(id: string, muted: boolean) {
    if (muted) this.shareMuted.add(id);
    else this.shareMuted.delete(id);
    this.applyShareOutput(id);
  }

  private initializeShare(id: string, session: PeerSession) {
    this.applyShareOutput(id, session);
    if (this.sharedTrack && (!this.shareCapable || this.shareCapable.has(id))) {
      void session.setSharedAudioTrack(this.sharedTrack)
        .catch(() => this.callbacks.onLog("warn", "voice", "Shared audio sender unavailable"));
    }
  }

  public setPeerVolume(peerId: string, volume: number): number {
    const clamped = clamp(volume, 0.0, 2.0, 1.0);
    this.peerVolumes.set(peerId, clamped);
    this.sessions.get(peerId)?.setPeerVolume(clamped);
    return clamped;
  }

  public getPeerVolume(peerId: string): number {
    return this.peerVolumes.get(peerId) ?? 1.0;
  }

  public clearPeerVolumes(): void {
    this.peerVolumes.clear();
  }

  public getUnreachablePeerIds(minAgeMs = 10000): string[] {
    const now = Date.now();
    const unreachable: string[] = [];
    for (const [peerId, session] of this.sessions.entries()) {
      const ice = session.pc.iceConnectionState;
      const connected = ice === "connected" || ice === "completed";
      if (!connected && now - session.createdAtMs >= minAgeMs) {
        unreachable.push(peerId);
      }
    }
    return unreachable.sort();
  }

  public getInputGain(): number {
    return this.inputGain;
  }

  public getOutputVolume(): number {
    return this.outputVolume;
  }

  public getActivePeerIds(): string[] {
    return Array.from(this.sessions.keys()).sort();
  }

  public setOpusLowLatency(enabled: boolean): void {
    this.opusLowLatency = enabled;
  }

  public setPlayoutDelayMs(ms: number): void {
    const clamped = clamp(ms, 0, 200, 20);
    this.playoutDelayMs = clamped;
    for (const session of this.sessions.values()) {
      session.setPlayoutDelayMs(clamped);
    }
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
      if (!this.outputPausedByDeviceLoss) {
        const lostId = this.outputDeviceId;
        this.outputPausedByDeviceLoss = true;
        for (const session of this.sessions.values()) {
          session.pauseOutput();
        }
        this.callbacks.onLog(
          "warn",
          "voice",
          `选定的输出设备 (${lostId}) 已拔出，已暂停播放防止自动切至外放`,
        );
        this.callbacks.onOutputDeviceLost?.(true, lostId);
      }
    }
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
      try {
        for (const session of this.sessions.values()) {
          await session.resumeOutput(deviceId);
        }
      } catch (err) {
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

  public syncPeers(
    localPeerId: string,
    remotePeerIds: string[],
    generation: number,
    inputDeviceId: string | null,
  ): Promise<void> {
    const epoch = this.lifecycleEpoch;
    this.syncChain = this.syncChain
      .then(() => this.applySyncPeers(localPeerId, remotePeerIds, generation, inputDeviceId, epoch))
      .catch((err) => {
        this.callbacks.onLog("error", "webrtc", `syncPeers 异常: ${String(err)}`);
      });
    return this.syncChain;
  }

  private async applySyncPeers(
    localPeerId: string,
    remotePeerIds: string[],
    generation: number,
    inputDeviceId: string | null,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.lifecycleEpoch) return;
    const track = await this.ensureMicrophone(inputDeviceId);
    if (epoch !== this.lifecycleEpoch) return;
    const stream = this.inputPipeline.processedStream ?? this.inputPipeline.rawStream!;
    const targetSet = new Set(remotePeerIds);

    for (const [pid, session] of this.sessions.entries()) {
      if (!targetSet.has(pid) || session.localPeerId !== localPeerId) {
        session.dispose();
        this.sessions.delete(pid);
        this.rebuilds.delete(pid);
        if (!targetSet.has(pid)) {
          this.pendingPreSessionSignals.delete(pid);
          this.shareVolumes.delete(pid);
          this.shareMuted.delete(pid);
        }
        this.callbacks.onLog("info", "webrtc", `成员 ${pid} 已离开，销毁其 PeerSession`);
      }
    }

    for (const pid of remotePeerIds) {
      if (epoch !== this.lifecycleEpoch) return;
      const existing = this.sessions.get(pid);
      if (existing && existing.pc.connectionState !== "closed") {
        continue;
      }
      if (existing) {
        existing.dispose();
        this.sessions.delete(pid);
      }

      const session = new PeerSession(localPeerId, pid, generation, track, stream, this.peerHost(pid));
      session.setPeerVolume(this.peerVolumes.get(pid) ?? 1.0);
      this.sessions.set(pid, session);
      this.initializeShare(pid, session);
      session.scheduleRecovery(8000);

      const buffered = this.pendingPreSessionSignals.get(pid);
      if (buffered && buffered.length > 0) {
        this.pendingPreSessionSignals.delete(pid);
        this.callbacks.onLog("info", "webrtc", `[${pid}] 回放 ${buffered.length} 条预到达信令`);
        for (const sig of buffered) {
          if (epoch !== this.lifecycleEpoch) return;
          if (!sig.to || sig.to === localPeerId) await session.handleSignal(sig);
        }
      }
    }
  }

  private peerHost(peerId: string): PeerSessionHost {
    return {
      canSignal: () => !this.signalingReconnecting,
      onPeerConnected: (pid) => this.rebuilds.delete(pid),
      onPeerNeedsRebuild: (pid) => this.rebuildPeer(pid),
      ensureAudioContext: () =>
        this.inputPipeline.ensureAudioContext((msg) => this.callbacks.onLog("warn", "voice", msg)),
      sendSignal: (kind, to, gen, data) => this.sendSignal(kind, to, gen, data),
      onLog: (lvl, src, msg) => this.callbacks.onLog(lvl, src, msg),
      onStatsDirty: () => {
        void this.emitStats();
      },
      onIceRestartState: (status, message) => {
        this.callbacks.onIceRestartState?.({ status, message, peerId });
      },
      getEffectiveOutputGain: (peerVol) => this.getEffectiveOutputGain(peerVol),
      getOutputDeviceId: () => this.outputDeviceId,
      isOpusLowLatency: () => this.opusLowLatency,
      getPlayoutDelayMs: () => this.playoutDelayMs,
      isOutputPausedByDeviceLoss: () => this.outputPausedByDeviceLoss,
    };
  }

  private rebuildPeer(peerId: string): void {
    const old = this.sessions.get(peerId);
    const track = this.inputPipeline.processedTrack;
    const stream = this.inputPipeline.processedStream ?? this.inputPipeline.rawStream;
    if (!old || !track || !stream || track.readyState !== "live") return;
    const budget = this.rebuilds.get(peerId);
    if (budget && budget.attempts >= 3) {
      this.callbacks.onIceRestartState?.({ status: "failed", message: "Automatic recovery exhausted" });
      return;
    }
    const now = Date.now();
    if (budget && now - budget.lastAt < 8000) {
      old.scheduleRecovery(8000 - (now - budget.lastAt));
      return;
    }
    this.rebuilds.set(peerId, { attempts: (budget?.attempts ?? 0) + 1, lastAt: now });
    old.dispose();
    const session = new PeerSession(old.localPeerId, peerId, 1, track, stream, this.peerHost(peerId));
    session.setPeerVolume(this.getPeerVolume(peerId));
    this.sessions.set(peerId, session);
    this.initializeShare(peerId, session);
    session.scheduleRecovery(8000);
  }

  public async recoverUnhealthyPeers(forceRebuild = false): Promise<void> {
    const unhealthy = [...this.sessions.values()].filter(({ pc }) =>
      pc.iceConnectionState !== "connected" && pc.iceConnectionState !== "completed");
    if (unhealthy.length === 0 && forceRebuild) {
      await this.restartIce();
      return;
    }
    for (const session of unhealthy) {
      const budget = this.rebuilds.get(session.remotePeerId);
      if (forceRebuild) this.rebuilds.delete(session.remotePeerId);
      else if (budget) budget.attempts = 0;
      this.rebuildPeer(session.remotePeerId);
    }
  }

  public connectPeer(
    localPeerId: string,
    remotePeerId: string,
    generation: number,
    inputDeviceId: string | null,
  ): Promise<void> {
    return this.syncPeers(localPeerId, [remotePeerId], generation, inputDeviceId);
  }

  public handleSignal(signal: RoomSignalEvent): Promise<void> {
    const session = this.sessions.get(signal.from);
    if (session && (!signal.to || signal.to === session.localPeerId)) {
      return session.handleSignal(signal);
    }

    const queue = this.pendingPreSessionSignals.get(signal.from) ?? [];
    if (queue.length >= MAX_PENDING_PRE_SESSION_SIGNALS) {
      queue.shift();
    }
    queue.push(signal);
    this.pendingPreSessionSignals.set(signal.from, queue);
    this.callbacks.onLog(
      "debug",
      "webrtc",
      `[${signal.from}] PeerSession 尚未创建，暂存 ${signal.kind} (queue=${queue.length})`,
    );
    return Promise.resolve();
  }

  public async restartIce(targetPeerId?: string): Promise<void> {
    if (targetPeerId) {
      await this.sessions.get(targetPeerId)?.restartIce();
      return;
    }
    for (const session of this.sessions.values()) {
      if (session.pc.connectionState !== "closed") {
        await session.restartIce();
      }
    }
  }

  private async sendSignal(
    kind: "offer" | "answer" | "ice",
    to: string,
    generation: number,
    data: unknown,
  ): Promise<void> {
    if (this.callbacks.sendSignalOverride) {
      await this.callbacks.sendSignalOverride(kind, to, generation, data);
      return;
    }
    await invoke("cmd_send_rtc_signal", {
      kind,
      to,
      generation,
      data,
    });
  }

  public async emitStats(): Promise<VoiceStatsSnapshot> {
    const empty: VoiceStatsSnapshot = {
      connectionState: "idle",
      iceConnectionState: "idle",
      iceGatheringState: "idle",
      signalingState: "idle",
      selectedCandidatePair: null,
      bytesSent: 0,
      bytesReceived: 0,
      packetsSent: 0,
      packetsLost: 0,
      jitterBufferDelayMs: null,
      localCandidates: [],
      remoteCandidates: [],
      peerStats: [],
    };

    if (this.sessions.size === 0) {
      this.callbacks.onStats(empty);
      return empty;
    }

    const peerStats: PeerVoiceStats[] = [];
    let bytesSent = 0;
    let bytesReceived = 0;
    let packetsSent = 0;
    let packetsLost = 0;
    const jitterValues: number[] = [];
    const localCandidates: string[] = [];
    const remoteCandidates: string[] = [];

    for (const session of this.sessions.values()) {
      const ps = await session.collectStats();
      if (this.sessions.get(ps.peerId) !== session) continue;
      peerStats.push(ps);
      bytesSent += ps.bytesSent;
      bytesReceived += ps.bytesReceived;
      packetsSent += ps.packetsSent;
      packetsLost += ps.packetsLost;
      if (ps.jitterBufferDelayMs !== null) {
        jitterValues.push(ps.jitterBufferDelayMs);
      }
      localCandidates.push(...session.localCandidates);
      remoteCandidates.push(...session.remoteCandidates);
    }

    const primary = peerStats[0];
    const firstSession = primary && this.sessions.get(primary.peerId);
    if (!firstSession) {
      this.callbacks.onStats(empty);
      return empty;
    }
    const allConnected = peerStats.every(
      (p) => p.iceConnectionState === "connected" || p.iceConnectionState === "completed",
    );
    const anyFailed = peerStats.some((p) => p.iceConnectionState === "failed");

    const avgJitter =
      jitterValues.length > 0
        ? Math.round((jitterValues.reduce((a, b) => a + b, 0) / jitterValues.length) * 10) / 10
        : null;

    const snapshot: VoiceStatsSnapshot = {
      connectionState: allConnected ? "connected" : anyFailed ? "failed" : primary.connectionState,
      iceConnectionState: allConnected
        ? "connected"
        : anyFailed
          ? "failed"
          : primary.iceConnectionState,
      iceGatheringState: firstSession.pc.iceGatheringState,
      signalingState: firstSession.pc.signalingState,
      selectedCandidatePair: primary.selectedCandidatePair,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsLost,
      jitterBufferDelayMs: avgJitter,
      localCandidates: localCandidates.slice(-20),
      remoteCandidates: remoteCandidates.slice(-20),
      peerStats,
    };

    this.callbacks.onStats(snapshot);
    return snapshot;
  }

  public closePeerConnection(): void {
    this.lifecycleEpoch++;
    this.captureGeneration++;
    this.pendingCapture = null;
    this.syncChain = Promise.resolve();
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
    this.rebuilds.clear();
    this.pendingPreSessionSignals.clear();
  }

  public disconnect(): void {
    this.sharedTrack?.stop();
    this.sharedTrack = null;
    this.shareVolumes.clear();
    this.shareMuted.clear();
    this.closePeerConnection();
    this.releaseInput();
  }

  public disconnectAll(): void {
    this.disconnect();
  }

  public dispose(): void {
    this.disconnect();
    this.inputPipeline.dispose();
  }
}
