import { invoke } from "@tauri-apps/api/core";
import type {
  AudioLevels,
  IceRestartStatus,
  LogEvent,
  PeerVoiceStats,
  RoomSignalEvent,
  SelectedCandidatePairStats,
  VoiceStatsSnapshot,
} from "../session/types";

type SinkCapableAudio = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type DelayHintReceiver = RTCRtpReceiver & {
  playoutDelayHint?: number;
};

export interface IceRestartFeedback {
  status: IceRestartStatus;
  message: string;
}

export interface VoiceEngineCallbacks {
  onLog: (level: LogEvent["level"], source: string, message: string) => void;
  onStats: (stats: VoiceStatsSnapshot) => void;
  onIceRestartState?: (feedback: IceRestartFeedback) => void;
  sendSignalOverride?: (
    kind: "offer" | "answer" | "ice",
    to: string,
    generation: number,
    data: unknown,
  ) => Promise<void>;
}

const MAX_PENDING_PRE_SESSION_SIGNALS = 64;
const MAX_PENDING_EARLY_ICE = 64;
const MAX_ICE_RESTART_ATTEMPTS = 2;
const ICE_RESTART_BACKOFF_MS = 3000;

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function computeNormalizedAmplitude(
  analyser: AnalyserNode | null,
  buf: Uint8Array<ArrayBuffer>,
): number {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const norm = (buf[i] - 128) / 128;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / buf.length);
  return Math.min(1, rms * 2.8);
}

interface PeerSessionHost {
  ensureAudioContext: () => Promise<AudioContext>;
  sendSignal: (
    kind: "offer" | "answer" | "ice",
    to: string,
    generation: number,
    data: unknown,
  ) => Promise<void>;
  onLog: (level: LogEvent["level"], source: string, message: string) => void;
  onStatsDirty: () => void;
  onIceRestartState: (status: IceRestartStatus, message: string) => void;
  getEffectiveOutputGain: (peerVolume: number) => number;
  getOutputDeviceId: () => string | null;
}

class PeerSession {
  public readonly remotePeerId: string;
  public readonly pc: RTCPeerConnection;
  public readonly createdAtMs = Date.now();

  private readonly localGen = 1;
  private lastAcceptedRemoteGen = 0;
  private readonly polite: boolean;
  private readonly host: PeerSessionHost;
  private sender: RTCRtpSender | null = null;
  private peerVolume = 1.0;

  private makingOffer = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;

  private signalChain: Promise<void> = Promise.resolve();
  private pendingIceCandidates: RTCIceCandidateInit[] = [];

  private iceRestartAttempts = 0;
  private iceRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private isRestartingIce = false;

  public localCandidates: string[] = [];
  public remoteCandidates: string[] = [];

  private remoteDriverAudio: HTMLAudioElement | null = null;
  private remoteAudio: SinkCapableAudio | null = null;
  private remoteSourceNode: MediaStreamAudioSourceNode | null = null;
  private remoteGainNode: GainNode | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private remoteAnalyserBuf = new Uint8Array(new ArrayBuffer(256));

  constructor(
    localPeerId: string,
    remotePeerId: string,
    _generation: number,
    track: MediaStreamTrack,
    stream: MediaStream,
    host: PeerSessionHost,
  ) {
    this.remotePeerId = remotePeerId;
    this.polite = localPeerId.localeCompare(remotePeerId) > 0;
    this.host = host;

    if (typeof document !== "undefined") {
      this.remoteAudio = document.createElement("audio") as SinkCapableAudio;
      this.remoteAudio.autoplay = true;
      this.remoteAudio.volume = 1.0;

      this.remoteDriverAudio = document.createElement("audio");
      this.remoteDriverAudio.autoplay = true;
      this.remoteDriverAudio.muted = true;
    }

    // Stage 0/1 invariant: iceServers: [] (zero STUN/TURN)
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          await this.host.sendSignal("offer", this.remotePeerId, this.localGen, pc.localDescription);
        }
      } catch (err) {
        this.host.onLog("error", "webrtc", `[${this.remotePeerId}] onnegotiationneeded 失败: ${String(err)}`);
      } finally {
        this.makingOffer = false;
      }
    };

    pc.onicecandidate = async ({ candidate }) => {
      if (candidate) {
        if (candidate.candidate) {
          this.localCandidates = [...this.localCandidates, candidate.candidate].slice(-20);
          this.host.onLog("debug", "ice-local", `[${this.remotePeerId}] ${candidate.candidate}`);
        }
        try {
          await this.host.sendSignal("ice", this.remotePeerId, this.localGen, candidate.toJSON());
        } catch (err) {
          this.host.onLog("warn", "webrtc", `[${this.remotePeerId}] 发送 ICE 候选失败: ${String(err)}`);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      this.host.onLog(
        "info",
        "webrtc",
        `[${this.remotePeerId}] iceConnectionState -> ${pc.iceConnectionState}`,
      );
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        this.iceRestartAttempts = 0;
        this.clearIceRestartTimer();
        if (this.isRestartingIce) {
          this.isRestartingIce = false;
          this.host.onIceRestartState("succeeded", `与 ${this.remotePeerId} 的语音连接已恢复`);
        }
      } else if (pc.iceConnectionState === "failed") {
        if (this.iceRestartAttempts < MAX_ICE_RESTART_ATTEMPTS && !this.iceRestartTimer) {
          this.iceRestartAttempts += 1;
          const attempt = this.iceRestartAttempts;
          this.isRestartingIce = true;
          this.host.onIceRestartState(
            "restarting",
            `${this.remotePeerId} 连接中断，${ICE_RESTART_BACKOFF_MS / 1000}s 后自动重连 (${attempt}/${MAX_ICE_RESTART_ATTEMPTS})`,
          );
          this.host.onLog(
            "warn",
            "webrtc",
            `[${this.remotePeerId}] ICE 失败，${ICE_RESTART_BACKOFF_MS / 1000}s 后自动第 ${attempt}/${MAX_ICE_RESTART_ATTEMPTS} 次 ICE Restart`,
          );
          this.iceRestartTimer = setTimeout(() => {
            this.iceRestartTimer = null;
            void this.restartIce();
          }, ICE_RESTART_BACKOFF_MS);
        } else if (this.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
          this.isRestartingIce = false;
          this.host.onIceRestartState("failed", `与 ${this.remotePeerId} 自动重连已达上限`);
        }
      }
      this.host.onStatsDirty();
    };

    pc.onconnectionstatechange = () => {
      this.host.onLog(
        "info",
        "webrtc",
        `[${this.remotePeerId}] connectionState -> ${pc.connectionState}`,
      );
      this.host.onStatsDirty();
    };

    pc.ontrack = async (event) => {
      const receiver = event.receiver as DelayHintReceiver | undefined;
      if (receiver && "playoutDelayHint" in receiver) {
        try {
          receiver.playoutDelayHint = 0.02;
          this.host.onLog("info", "voice", `[${this.remotePeerId}] playoutDelayHint = 0.02s`);
        } catch (err) {
          this.host.onLog("warn", "voice", `[${this.remotePeerId}] 设置 playoutDelayHint 失败: ${String(err)}`);
        }
      }

      if (!this.remoteAudio) return;
      this.teardownRemotePipeline();
      const rawRemoteStream = event.streams[0] || new MediaStream([event.track]);

      if (typeof AudioContext !== "undefined") {
        if (this.remoteDriverAudio) {
          this.remoteDriverAudio.srcObject = rawRemoteStream;
          void this.remoteDriverAudio.play().catch(() => {});
        }

        const ctx = await this.host.ensureAudioContext();
        const rSource = ctx.createMediaStreamSource(rawRemoteStream);
        const rGain = ctx.createGain();
        const rAnalyser = ctx.createAnalyser();
        rAnalyser.fftSize = 256;
        const rDest = ctx.createMediaStreamDestination();

        rGain.gain.value = this.host.getEffectiveOutputGain(this.peerVolume);
        rSource.connect(rGain);
        rGain.connect(rAnalyser);
        rAnalyser.connect(rDest);

        this.remoteSourceNode = rSource;
        this.remoteGainNode = rGain;
        this.remoteAnalyser = rAnalyser;
        this.remoteAnalyserBuf = new Uint8Array(new ArrayBuffer(rAnalyser.fftSize));

        this.remoteAudio.srcObject = rDest.stream;
        this.remoteAudio.volume = 1.0;
      } else {
        this.remoteAudio.srcObject = rawRemoteStream;
        this.remoteAudio.volume = Math.min(1.0, this.host.getEffectiveOutputGain(this.peerVolume));
      }

      const sinkId = this.host.getOutputDeviceId();
      if (sinkId && typeof this.remoteAudio.setSinkId === "function") {
        try {
          await this.remoteAudio.setSinkId(sinkId);
        } catch (err) {
          this.host.onLog("warn", "voice", `[${this.remotePeerId}] setSinkId 失败: ${String(err)}`);
        }
      }
      try {
        await this.remoteAudio.play();
      } catch (err) {
        this.host.onLog("warn", "voice", `[${this.remotePeerId}] 远端音频 play() 异常: ${String(err)}`);
      }
      this.host.onLog("info", "webrtc", `[${this.remotePeerId}] 已挂载远端音频流 (track=${event.track.id})`);
    };

    this.sender = pc.addTrack(track, stream);
    this.host.onLog(
      "info",
      "webrtc",
      `[${remotePeerId}] 创建 PeerSession (localGen=${this.localGen}, polite=${this.polite}, iceServers=[])`,
    );
  }

  public handleSignal(signal: RoomSignalEvent): Promise<void> {
    this.signalChain = this.signalChain
      .then(() => this.processSignal(signal))
      .catch((err) => {
        this.host.onLog("error", "webrtc", `[${this.remotePeerId}] 串行信令处理异常: ${String(err)}`);
      });
    return this.signalChain;
  }

  private async processSignal(signal: RoomSignalEvent): Promise<void> {
    if (this.pc.connectionState === "closed") return;
    if (signal.generation < this.lastAcceptedRemoteGen) {
      this.host.onLog(
        "debug",
        "webrtc",
        `[${this.remotePeerId}] 忽略过期远端 generation=${signal.generation} 信令 (lastAccepted=${this.lastAcceptedRemoteGen})`,
      );
      return;
    }
    this.lastAcceptedRemoteGen = signal.generation;

    if (signal.kind === "offer" || signal.kind === "answer") {
      const description = signal.data as RTCSessionDescriptionInit;

      if (description.type === "answer" && this.pc.signalingState !== "have-local-offer") {
        this.host.onLog(
          "debug",
          "webrtc",
          `[${this.remotePeerId}] 忽略非预期 Answer (signalingState=${this.pc.signalingState})`,
        );
        return;
      }

      const readyForOffer =
        !this.makingOffer &&
        (this.pc.signalingState === "stable" || this.isSettingRemoteAnswerPending);
      const offerCollision = description.type === "offer" && !readyForOffer;

      this.ignoreOffer = !this.polite && offerCollision;
      if (this.ignoreOffer) {
        this.host.onLog("debug", "webrtc", `[${this.remotePeerId}] Impolite 端忽略冲突 Offer`);
        return;
      }

      this.isSettingRemoteAnswerPending = description.type === "answer";
      try {
        await this.pc.setRemoteDescription(description);
      } finally {
        this.isSettingRemoteAnswerPending = false;
      }

      if (this.pendingIceCandidates.length > 0 && this.pc.remoteDescription) {
        const iceList = this.pendingIceCandidates.splice(0, this.pendingIceCandidates.length);
        for (const cand of iceList) {
          try {
            await this.pc.addIceCandidate(cand);
          } catch (err) {
            if (!this.ignoreOffer) {
              this.host.onLog("warn", "webrtc", `[${this.remotePeerId}] flush ICE 失败: ${String(err)}`);
            }
          }
        }
      }

      if (description.type === "offer") {
        await this.pc.setLocalDescription();
        if (this.pc.localDescription) {
          await this.host.sendSignal("answer", this.remotePeerId, this.localGen, this.pc.localDescription);
        }
      }
    } else if (signal.kind === "ice") {
      const candidate = signal.data as RTCIceCandidateInit | null;
      if (!candidate) return;

      if (candidate.candidate) {
        this.remoteCandidates = [...this.remoteCandidates, candidate.candidate].slice(-20);
        this.host.onLog("debug", "ice-remote", `[${this.remotePeerId}] ${candidate.candidate}`);
      }

      if (!this.pc.remoteDescription) {
        if (this.pendingIceCandidates.length >= MAX_PENDING_EARLY_ICE) {
          this.pendingIceCandidates.shift();
        }
        this.pendingIceCandidates.push(candidate);
        return;
      }

      try {
        await this.pc.addIceCandidate(candidate);
      } catch (err) {
        if (!this.ignoreOffer) {
          throw err;
        }
      }
    }
  }

  public async replaceTrack(newTrack: MediaStreamTrack): Promise<void> {
    if (this.sender) {
      await this.sender.replaceTrack(newTrack);
    }
  }

  public setPeerVolume(vol: number): number {
    this.peerVolume = clamp(vol, 0.0, 2.0, 1.0);
    this.applyOutputGain();
    return this.peerVolume;
  }

  public getPeerVolume(): number {
    return this.peerVolume;
  }

  public applyOutputGain(): void {
    const effective = this.host.getEffectiveOutputGain(this.peerVolume);
    if (this.remoteGainNode) {
      this.remoteGainNode.gain.value = effective;
    } else if (this.remoteAudio) {
      this.remoteAudio.volume = Math.min(1.0, effective);
    }
  }

  public async setOutputDevice(deviceId: string | null): Promise<void> {
    if (!deviceId || !this.remoteAudio) return;
    if (typeof this.remoteAudio.setSinkId === "function") {
      await this.remoteAudio.setSinkId(deviceId);
    }
  }

  public sampleOutputAmplitude(): number {
    return computeNormalizedAmplitude(this.remoteAnalyser, this.remoteAnalyserBuf);
  }

  public async restartIce(): Promise<void> {
    if (this.pc.connectionState === "closed") return;
    if (this.makingOffer) {
      this.host.onLog("warn", "webrtc", `[${this.remotePeerId}] 正在生成 Offer，跳过本次 ICE Restart`);
      return;
    }
    if (this.pc.signalingState !== "stable") {
      this.host.onLog(
        "warn",
        "webrtc",
        `[${this.remotePeerId}] signalingState=${this.pc.signalingState}，暂不发起 ICE Restart`,
      );
      return;
    }

    this.isRestartingIce = true;
    this.host.onIceRestartState("restarting", `正在重连 ${this.remotePeerId}...`);
    this.host.onLog("info", "webrtc", `[${this.remotePeerId}] 发起单路径 ICE Restart Offer`);
    try {
      this.makingOffer = true;
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      if (this.pc.localDescription) {
        await this.host.sendSignal("offer", this.remotePeerId, this.localGen, this.pc.localDescription);
      }
    } catch (err) {
      this.isRestartingIce = false;
      this.host.onLog("error", "webrtc", `[${this.remotePeerId}] ICE Restart 失败: ${String(err)}`);
      this.host.onIceRestartState("failed", `重连 ${this.remotePeerId} 失败`);
    } finally {
      this.makingOffer = false;
    }
  }

  public async collectStats(): Promise<PeerVoiceStats> {
    const report = await this.pc.getStats();
    const localMap = new Map<string, Record<string, unknown>>();
    const remoteMap = new Map<string, Record<string, unknown>>();
    const pairMap = new Map<string, Record<string, unknown>>();
    let selectedPairId: string | null = null;
    let bytesSent = 0;
    let bytesReceived = 0;
    let packetsSent = 0;
    let packetsLost = 0;
    let jitterBufferDelaySec = 0;
    let jitterBufferEmittedCount = 0;

    report.forEach((stat) => {
      const raw = stat as unknown as Record<string, unknown>;
      if (stat.type === "local-candidate") {
        localMap.set(stat.id, raw);
      } else if (stat.type === "remote-candidate") {
        remoteMap.set(stat.id, raw);
      } else if (stat.type === "candidate-pair") {
        pairMap.set(stat.id, raw);
      } else if (stat.type === "transport" && typeof raw.selectedCandidatePairId === "string") {
        selectedPairId = raw.selectedCandidatePairId;
      } else if (stat.type === "outbound-rtp" && raw.kind === "audio") {
        bytesSent += Number(raw.bytesSent ?? 0);
        packetsSent += Number(raw.packetsSent ?? 0);
      } else if (stat.type === "inbound-rtp" && raw.kind === "audio") {
        bytesReceived += Number(raw.bytesReceived ?? 0);
        packetsLost += Number(raw.packetsLost ?? 0);
        if (typeof raw.jitterBufferDelay === "number") {
          jitterBufferDelaySec += raw.jitterBufferDelay;
        }
        if (typeof raw.jitterBufferEmittedCount === "number") {
          jitterBufferEmittedCount += raw.jitterBufferEmittedCount;
        }
      }
    });

    const jitterBufferDelayMs =
      jitterBufferEmittedCount > 0
        ? Math.round((jitterBufferDelaySec / jitterBufferEmittedCount) * 10000) / 10
        : null;

    if (!selectedPairId) {
      for (const [id, pair] of pairMap.entries()) {
        if (pair.nominated && pair.state === "succeeded") {
          selectedPairId = id;
          break;
        }
      }
    }

    let selectedCandidatePair: SelectedCandidatePairStats | null = null;
    if (selectedPairId && pairMap.has(selectedPairId)) {
      const pair = pairMap.get(selectedPairId)!;
      const local = localMap.get(String(pair.localCandidateId ?? "")) ?? {};
      const remote = remoteMap.get(String(pair.remoteCandidateId ?? "")) ?? {};
      selectedCandidatePair = {
        id: selectedPairId,
        state: String(pair.state ?? "unknown"),
        nominated: Boolean(pair.nominated),
        localCandidateType: String(local.candidateType ?? "?"),
        localProtocol: String(local.protocol ?? "?"),
        localAddress: `${String(local.address ?? local.ip ?? "?")}:${String(local.port ?? "?")}`,
        remoteCandidateType: String(remote.candidateType ?? "?"),
        remoteProtocol: String(remote.protocol ?? "?"),
        remoteAddress: `${String(remote.address ?? remote.ip ?? "?")}:${String(remote.port ?? "?")}`,
        currentRoundTripTimeMs:
          typeof pair.currentRoundTripTime === "number"
            ? Math.round(pair.currentRoundTripTime * 1000)
            : null,
      };
    }

    return {
      peerId: this.remotePeerId,
      connectionState: this.pc.connectionState,
      iceConnectionState: this.pc.iceConnectionState,
      rttMs: selectedCandidatePair?.currentRoundTripTimeMs ?? null,
      jitterBufferDelayMs,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsLost,
      selectedCandidatePair,
    };
  }

  private clearIceRestartTimer(): void {
    if (this.iceRestartTimer !== null) {
      clearTimeout(this.iceRestartTimer);
      this.iceRestartTimer = null;
    }
  }

  private teardownRemotePipeline(): void {
    if (this.remoteSourceNode) {
      try {
        this.remoteSourceNode.disconnect();
      } catch {
        // ignore
      }
      this.remoteSourceNode = null;
    }
    if (this.remoteGainNode) {
      try {
        this.remoteGainNode.disconnect();
      } catch {
        // ignore
      }
      this.remoteGainNode = null;
    }
    if (this.remoteAnalyser) {
      try {
        this.remoteAnalyser.disconnect();
      } catch {
        // ignore
      }
      this.remoteAnalyser = null;
    }
    if (this.remoteDriverAudio) {
      this.remoteDriverAudio.srcObject = null;
    }
    if (this.remoteAudio) {
      this.remoteAudio.srcObject = null;
    }
  }

  public dispose(): void {
    this.clearIceRestartTimer();
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.oniceconnectionstatechange = null;
    this.pc.onconnectionstatechange = null;
    this.pc.ontrack = null;
    this.pc.close();
    this.sender = null;
    this.pendingIceCandidates = [];
    this.teardownRemotePipeline();
  }
}

export class VoiceEngine {
  private sessions = new Map<string, PeerSession>();
  private pendingPreSessionSignals = new Map<string, RoomSignalEvent[]>();
  private syncChain: Promise<void> = Promise.resolve();

  private rawStream: MediaStream | null = null;
  private rawTrack: MediaStreamTrack | null = null;
  private processedStream: MediaStream | null = null;
  private processedTrack: MediaStreamTrack | null = null;

  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private inputAnalyserBuf = new Uint8Array(new ArrayBuffer(256));

  private muted = true;
  private deafened = false;
  private inputGain = 1.0;
  private outputVolume = 1.0;
  private peerVolumes = new Map<string, number>();
  private outputDeviceId: string | null = null;
  private callbacks: VoiceEngineCallbacks;

  constructor(callbacks: VoiceEngineCallbacks) {
    this.callbacks = callbacks;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public isDeafened(): boolean {
    return this.deafened;
  }

  private getEffectiveOutputGain(peerVolume: number): number {
    if (this.deafened) return 0;
    return clamp(this.outputVolume * peerVolume, 0.0, 2.5, 1.0);
  }

  public setDeafened(nextDeafened: boolean): boolean {
    this.deafened = nextDeafened;
    for (const session of this.sessions.values()) {
      session.applyOutputGain();
    }
    this.callbacks.onLog(
      "info",
      "voice",
      `听筒状态切换: ${nextDeafened ? "DEAFENED (已屏蔽远端声音)" : "LISTENING"}`,
    );
    return this.deafened;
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
    for (const [pid, session] of this.sessions.entries()) {
      if (now - session.createdAtMs < minAgeMs) continue;
      const ice = session.pc.iceConnectionState;
      if (ice !== "connected" && ice !== "completed") {
        unreachable.push(pid);
      }
    }
    unreachable.sort();
    return unreachable;
  }

  public getInputGain(): number {
    return this.inputGain;
  }

  public getOutputVolume(): number {
    return this.outputVolume;
  }

  public getActivePeerIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  private applyMuteAndGainToNodes(): void {
    const active = !this.muted;
    if (this.rawTrack) {
      this.rawTrack.enabled = active;
    }
    if (this.processedTrack && this.processedTrack !== this.rawTrack) {
      this.processedTrack.enabled = active;
    }
    if (this.gainNode) {
      this.gainNode.gain.value = active ? this.inputGain : 0;
    }
  }

  private teardownInputPipeline(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // ignore
      }
      this.gainNode = null;
    }
    if (this.inputAnalyser) {
      try {
        this.inputAnalyser.disconnect();
      } catch {
        // ignore
      }
      this.inputAnalyser = null;
    }

    if (this.processedTrack && this.processedTrack !== this.rawTrack) {
      this.processedTrack.stop();
    }
    this.processedTrack = null;
    this.processedStream = null;

    if (this.rawTrack) {
      this.rawTrack.stop();
      this.rawTrack = null;
    }
    this.rawStream = null;
  }

  private async ensureAudioContext(): Promise<AudioContext> {
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new AudioContext({ latencyHint: "interactive" });
    }
    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch (err) {
        this.callbacks.onLog("warn", "voice", `AudioContext.resume 失败: ${String(err)}`);
      }
    }
    return this.audioCtx;
  }

  private async buildProcessedInput(
    rawStream: MediaStream,
    rawTrack: MediaStreamTrack,
  ): Promise<{ stream: MediaStream; track: MediaStreamTrack }> {
    rawTrack.enabled = !this.muted;
    this.rawStream = rawStream;
    this.rawTrack = rawTrack;

    if (typeof AudioContext === "undefined") {
      this.processedStream = rawStream;
      this.processedTrack = rawTrack;
      return { stream: rawStream, track: rawTrack };
    }

    const ctx = await this.ensureAudioContext();
    const source = ctx.createMediaStreamSource(rawStream);
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const dest = ctx.createMediaStreamDestination();

    gain.gain.value = this.muted ? 0 : this.inputGain;
    source.connect(gain);
    gain.connect(analyser);
    analyser.connect(dest);

    const outTrack = dest.stream.getAudioTracks()[0] ?? rawTrack;
    outTrack.enabled = !this.muted;

    this.sourceNode = source;
    this.gainNode = gain;
    this.inputAnalyser = analyser;
    this.inputAnalyserBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    this.processedStream = dest.stream;
    this.processedTrack = outTrack;

    return { stream: dest.stream, track: outTrack };
  }

  public sampleAmplitudes(): { input: number; output: number } {
    const input = this.muted
      ? 0
      : computeNormalizedAmplitude(this.inputAnalyser, this.inputAnalyserBuf);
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
    if (
      this.rawTrack &&
      this.rawTrack.readyState === "live" &&
      this.processedTrack &&
      this.processedTrack.readyState === "live"
    ) {
      this.applyMuteAndGainToNodes();
      return this.processedTrack;
    }

    this.teardownInputPipeline();

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    const track = stream.getAudioTracks()[0];
    if (!track) {
      throw new Error("未获取到可用的音频输入轨道");
    }

    const processed = await this.buildProcessedInput(stream, track);
    this.callbacks.onLog(
      "info",
      "voice",
      `已捕获麦克风轨道 "${track.label || "default"}" (track.enabled=${processed.track.enabled}, gain=${Math.round(this.inputGain * 100)}%)`,
    );
    return processed.track;
  }

  public setMuted(nextMuted: boolean): boolean {
    this.muted = nextMuted;
    this.applyMuteAndGainToNodes();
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
    this.applyMuteAndGainToNodes();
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
    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    const newRawTrack = stream.getAudioTracks()[0];
    if (!newRawTrack) {
      throw new Error("切换输入设备失败: 无可用音轨");
    }

    this.teardownInputPipeline();
    const processed = await this.buildProcessedInput(stream, newRawTrack);

    for (const session of this.sessions.values()) {
      await session.replaceTrack(processed.track);
    }

    this.callbacks.onLog(
      "info",
      "voice",
      `已切换输入设备: "${newRawTrack.label || deviceId || "default"}" (enabled=${processed.track.enabled})`,
    );
  }

  public async setOutputDevice(deviceId: string | null): Promise<void> {
    this.outputDeviceId = deviceId;
    for (const session of this.sessions.values()) {
      await session.setOutputDevice(deviceId);
    }
    if (deviceId) {
      this.callbacks.onLog("info", "voice", `已切换输出设备 (setSinkId): ${deviceId}`);
    }
  }

  public syncPeers(
    localPeerId: string,
    remotePeerIds: string[],
    generation: number,
    inputDeviceId: string | null,
  ): Promise<void> {
    this.syncChain = this.syncChain
      .then(() => this.applySyncPeers(localPeerId, remotePeerIds, generation, inputDeviceId))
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
  ): Promise<void> {
    const track = await this.ensureMicrophone(inputDeviceId);
    const stream = this.processedStream ?? this.rawStream!;
    const targetSet = new Set(remotePeerIds);

    // 1. Remove departed peers ONLY
    for (const [pid, session] of this.sessions.entries()) {
      if (!targetSet.has(pid)) {
        session.dispose();
        this.sessions.delete(pid);
        this.pendingPreSessionSignals.delete(pid);
        this.callbacks.onLog("info", "webrtc", `成员 ${pid} 已离开，销毁其 PeerSession`);
      }
    }

    // 2. Create PeerSession ONLY for newly joined peers; existing healthy peers remain untouched!
    const hostBridge: PeerSessionHost = {
      ensureAudioContext: () => this.ensureAudioContext(),
      sendSignal: (kind, to, gen, data) => this.sendSignal(kind, to, gen, data),
      onLog: (lvl, src, msg) => this.callbacks.onLog(lvl, src, msg),
      onStatsDirty: () => {
        void this.emitStats();
      },
      onIceRestartState: (status, message) => {
        this.callbacks.onIceRestartState?.({ status, message });
      },
      getEffectiveOutputGain: (peerVol) => this.getEffectiveOutputGain(peerVol),
      getOutputDeviceId: () => this.outputDeviceId,
    };

    for (const pid of remotePeerIds) {
      const existing = this.sessions.get(pid);
      if (existing && existing.pc.connectionState !== "closed") {
        // Existing healthy PeerSession is NEVER recreated when other peers join/leave
        continue;
      }
      if (existing) {
        existing.dispose();
        this.sessions.delete(pid);
      }

      const session = new PeerSession(localPeerId, pid, generation, track, stream, hostBridge);
      session.setPeerVolume(this.peerVolumes.get(pid) ?? 1.0);
      this.sessions.set(pid, session);

      const buffered = this.pendingPreSessionSignals.get(pid);
      if (buffered && buffered.length > 0) {
        this.pendingPreSessionSignals.delete(pid);
        this.callbacks.onLog("info", "webrtc", `[${pid}] 回放 ${buffered.length} 条预到达信令`);
        for (const sig of buffered) {
          await session.handleSignal(sig);
        }
      }
    }
  }

  // Backward-compatible 2-peer helper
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
    if (session) {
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

  public async emitStats(): Promise<void> {
    if (this.sessions.size === 0) {
      this.callbacks.onStats({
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
      });
      return;
    }

    const activeSessions = Array.from(this.sessions.values());
    const peerStats = await Promise.all(activeSessions.map((s) => s.collectStats()));

    let bytesSent = 0;
    let bytesReceived = 0;
    let packetsSent = 0;
    let packetsLost = 0;
    let jitterSum = 0;
    let jitterCount = 0;
    let primaryPair: SelectedCandidatePairStats | null = null;
    const localCandidates: string[] = [];
    const remoteCandidates: string[] = [];

    for (let i = 0; i < peerStats.length; i += 1) {
      const ps = peerStats[i];
      bytesSent += ps.bytesSent;
      bytesReceived += ps.bytesReceived;
      packetsSent += ps.packetsSent;
      packetsLost += ps.packetsLost;
      if (ps.jitterBufferDelayMs !== null) {
        jitterSum += ps.jitterBufferDelayMs;
        jitterCount += 1;
      }
      if (!primaryPair && ps.selectedCandidatePair) {
        primaryPair = ps.selectedCandidatePair;
      }
      for (const c of activeSessions[i].localCandidates) {
        localCandidates.push(`[${ps.peerId}] ${c}`);
      }
      for (const c of activeSessions[i].remoteCandidates) {
        remoteCandidates.push(`[${ps.peerId}] ${c}`);
      }
    }

    const allConnected = peerStats.every((p) => p.connectionState === "connected");
    const anyFailed = peerStats.some((p) => p.connectionState === "failed");
    const anyDisconnected = peerStats.some((p) => p.connectionState === "disconnected");
    const connectionState: RTCPeerConnectionState | "idle" = allConnected
      ? "connected"
      : anyFailed
        ? "failed"
        : anyDisconnected
          ? "disconnected"
          : "connecting";

    const allIceConnected = peerStats.every(
      (p) => p.iceConnectionState === "connected" || p.iceConnectionState === "completed",
    );
    const anyIceFailed = peerStats.some((p) => p.iceConnectionState === "failed");
    const anyIceDisconnected = peerStats.some((p) => p.iceConnectionState === "disconnected");
    const iceConnectionState: RTCIceConnectionState | "idle" = allIceConnected
      ? "connected"
      : anyIceFailed
        ? "failed"
        : anyIceDisconnected
          ? "disconnected"
          : "checking";

    this.callbacks.onStats({
      connectionState,
      iceConnectionState,
      iceGatheringState: activeSessions[0].pc.iceGatheringState,
      signalingState: activeSessions[0].pc.signalingState,
      selectedCandidatePair: primaryPair,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsLost,
      jitterBufferDelayMs: jitterCount > 0 ? Math.round((jitterSum / jitterCount) * 10) / 10 : null,
      localCandidates: localCandidates.slice(-20),
      remoteCandidates: remoteCandidates.slice(-20),
      peerStats,
    });
  }

  public closePeerConnection(): void {
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
    this.pendingPreSessionSignals.clear();
    this.callbacks.onIceRestartState?.({ status: "idle", message: "" });
  }

  public dispose(): void {
    this.closePeerConnection();
    this.teardownInputPipeline();
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
