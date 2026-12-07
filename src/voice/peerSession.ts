import type {
  IceRestartStatus,
  LogEvent,
  PeerVoiceStats,
  RoomSignalEvent,
  SelectedCandidatePairStats,
} from "../session/types";
import { clamp, computeNormalizedAmplitude, mungeOpusLowLatencySdp } from "./audioPipeline.ts";

import { SharePlayback } from "./sharePlayback.ts";

type SinkCapableAudio = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type DelayHintReceiver = RTCRtpReceiver & {
  playoutDelayHint?: number;
};

const MAX_PENDING_EARLY_ICE = 64;
const MAX_ICE_RESTART_ATTEMPTS = 2;
const ICE_RESTART_BACKOFF_MS = 3000;

export interface PeerSessionHost {
  ensureAudioContext: () => Promise<AudioContext>;
  sendSignal: (
    kind: "offer" | "answer" | "ice",
    to: string,
    generation: number,
    data: unknown,
  ) => Promise<void>;
  onLog: (level: LogEvent["level"], source: string, message: string) => void;
  canSignal: () => boolean;
  onPeerNeedsRebuild: (peerId: string) => void;
  onPeerConnected: (peerId: string) => void;
  onStatsDirty: () => void;
  onIceRestartState: (status: IceRestartStatus, message: string) => void;
  getEffectiveOutputGain: (peerVolume: number) => number;
  getOutputDeviceId: () => string | null;
  isOpusLowLatency: () => boolean;
  getPlayoutDelayMs: () => number;
  isOutputPausedByDeviceLoss: () => boolean;
}

export class PeerSession {
  public readonly localPeerId: string;
  public readonly remotePeerId: string;
  public readonly pc: RTCPeerConnection;
  public readonly createdAtMs = Date.now();

  private readonly localGen = 1;
  private lastAcceptedRemoteGen = 0;
  private readonly polite: boolean;
  private readonly host: PeerSessionHost;
  private sender: RTCRtpSender | null = null;
  private shareSender: RTCRtpSender | null = null;
  private sharePlayback?: SharePlayback;
  private shareVolume = 1;
  private shareMuted = false;
  private shareAuthorized = true;
  private receiver: DelayHintReceiver | null = null;
  private peerVolume = 1.0;

  private makingOffer = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;

  private signalChain: Promise<void> = Promise.resolve();
  private pendingIceCandidates: RTCIceCandidateInit[] = [];

  private iceRestartAttempts = 0;
  private iceRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryDue = 0;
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
    this.localPeerId = localPeerId;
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
        await this.setMungedLocalDescription();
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
        this.host.onPeerConnected(this.remotePeerId);
        this.iceRestartAttempts = 0;
        this.clearIceRestartTimer();
        if (this.isRestartingIce) {
          this.isRestartingIce = false;
          this.host.onIceRestartState("succeeded", `与 ${this.remotePeerId} 的语音连接已恢复`);
        }
      } else if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "disconnected") {
        this.scheduleRecovery(pc.iceConnectionState === "disconnected" ? 4000 : ICE_RESTART_BACKOFF_MS);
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
      // Unified Plan associates the microphone with the first audio m-line, even
      // when ontrack events arrive in the opposite order or MIDs are non-numeric.
      const audioMids = (pc.remoteDescription?.sdp ?? "").split(/(?=^m=)/m)
        .filter(section => section.startsWith("m=audio "))
        .map(section => /^a=mid:([^\s]+)/m.exec(section)?.[1]);
      const mid = event.transceiver?.mid;
      if (mid != null && audioMids.indexOf(mid) > 0) {
        if (!this.remoteAudio) return;
        this.sharePlayback?.dispose();
        this.sharePlayback = new SharePlayback(this.host, () =>
          this.host.getEffectiveOutputGain(this.shareAuthorized && !this.shareMuted ? this.shareVolume : 0));
        try { await this.sharePlayback.attach(event.track); }
        catch { this.host.onLog("warn", "voice", "Shared audio output unavailable"); }
        return;
      }
      const receiver = event.receiver as DelayHintReceiver | undefined;
      if (receiver) {
        this.receiver = receiver;
        this.setPlayoutDelayMs(this.host.getPlayoutDelayMs());
      }

      if (!this.remoteAudio) return;
      this.teardownRemotePipeline();
      const rawRemoteStream = event.streams[0]?.getAudioTracks()[0] === event.track && event.streams[0].getAudioTracks().length === 1
        ? event.streams[0] : new MediaStream([event.track]);

      if (typeof AudioContext !== "undefined") {
        if (this.remoteDriverAudio) {
          this.remoteDriverAudio.srcObject = rawRemoteStream;
          void this.remoteDriverAudio.play().catch(() => {});
        }

        const ctx = await this.host.ensureAudioContext();
        if (pc.connectionState === "closed") return;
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

      if (this.host.isOutputPausedByDeviceLoss()) {
        this.pauseOutput();
        return;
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

  private async setMungedLocalDescription(explicitDesc?: RTCSessionDescriptionInit): Promise<void> {
    const lowLatency = this.host.isOpusLowLatency();

    if (explicitDesc) {
      const munged = explicitDesc.sdp
        ? { ...explicitDesc, sdp: mungeOpusLowLatencySdp(explicitDesc.sdp, lowLatency) }
        : explicitDesc;
      await this.pc.setLocalDescription(munged);
      return;
    }

    const desc =
      this.pc.signalingState === "have-remote-offer"
        ? await this.pc.createAnswer()
        : await this.pc.createOffer();
    const mungedSdp = desc.sdp ? mungeOpusLowLatencySdp(desc.sdp, lowLatency) : desc.sdp;
    await this.pc.setLocalDescription({ type: desc.type, sdp: mungedSdp });
  }

  public setPlayoutDelayMs(ms: number): void {
    const clampedMs = clamp(ms, 0, 200, 20);
    const delaySec = clampedMs / 1000;
    if (this.receiver && "playoutDelayHint" in this.receiver) {
      try {
        this.receiver.playoutDelayHint = delaySec;
        this.host.onLog("info", "voice", `[${this.remotePeerId}] playoutDelayHint = ${delaySec}s`);
      } catch (err) {
        this.host.onLog("warn", "voice", `[${this.remotePeerId}] 设置 playoutDelayHint 失败: ${String(err)}`);
      }
    }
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
        await this.setMungedLocalDescription();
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

  public async setSharedAudioTrack(track: MediaStreamTrack | null) {
    if (!this.shareSender && track) {
      const reusable = this.pc.getTransceivers?.()
        .filter(t => t.receiver.track.kind === "audio")
        .slice(1)
        .find(t => t.sender !== this.sender && !t.sender.track && t.direction !== "stopped");
      if (!reusable) {
        this.shareSender = this.pc.addTrack(track, new MediaStream([track]));
        return;
      }
      reusable.direction = "sendrecv";
      this.shareSender = reusable.sender;
    }
    await this.shareSender?.replaceTrack(track);
  }

  public setShareOutput(volume: number, muted: boolean, authorized: boolean) {
    this.shareVolume = volume;
    this.shareMuted = muted;
    this.shareAuthorized = authorized;
    this.sharePlayback?.applyGain();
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
    this.sharePlayback?.applyGain();
    const effective = this.host.getEffectiveOutputGain(this.peerVolume);
    if (this.remoteGainNode) {
      this.remoteGainNode.gain.value = effective;
      if (this.remoteAudio && !this.host.isOutputPausedByDeviceLoss()) {
        this.remoteAudio.volume = 1.0;
      }
    } else if (this.remoteAudio) {
      this.remoteAudio.volume = Math.min(1.0, effective);
    }
  }

  public pauseOutput(): void {
    this.sharePlayback?.pause();
    if (this.remoteGainNode) {
      this.remoteGainNode.gain.value = 0;
    }
    if (this.remoteAudio) {
      this.remoteAudio.volume = 0;
      try {
        this.remoteAudio.pause();
      } catch {
        // ignore
      }
    }
  }

  public async resumeOutput(deviceId: string | null): Promise<void> {
    await this.setOutputDevice(deviceId);
    await this.sharePlayback?.resume();
    this.applyOutputGain();
    if (this.remoteAudio) {
      if (this.remoteGainNode) {
        this.remoteAudio.volume = 1.0;
      }
      try {
        await this.remoteAudio.play();
      } catch (err) {
        this.host.onLog("warn", "voice", `[${this.remotePeerId}] 恢复输出播放失败: ${String(err)}`);
      }
    }
  }

  public async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.sharePlayback?.setSink(deviceId);
    if (!this.remoteAudio) return;
    if (typeof this.remoteAudio.setSinkId === "function") {
      await this.remoteAudio.setSinkId(deviceId ?? "");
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
      await this.setMungedLocalDescription(offer);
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
    let packetsReceived: number | null = null;
    let jitterMs: number | null = null;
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
        if (typeof raw.packetsReceived === "number") packetsReceived = (packetsReceived ?? 0) + raw.packetsReceived;
        if (typeof raw.jitter === "number") jitterMs = Math.max(jitterMs ?? 0, raw.jitter * 1000);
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
      jitterMs,
      packetsReceived,
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsLost,
      selectedCandidatePair,
    };
  }

  public scheduleRecovery(delay: number): void {
    if (this.pc.connectionState === "closed") return;
    const due = Date.now() + delay;
    if (this.iceRestartTimer !== null && this.recoveryDue <= due) return;
    this.clearIceRestartTimer();
    this.recoveryDue = due;
    this.iceRestartTimer = setTimeout(() => {
      this.iceRestartTimer = null;
      if (!this.host.canSignal()) return;
      const ice = this.pc.iceConnectionState;
      if (ice === "connected" || ice === "completed" || this.pc.connectionState === "closed") return;
      if (this.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
        this.host.onPeerNeedsRebuild(this.remotePeerId);
        return;
      }
      this.iceRestartAttempts++;
      void this.restartIce();
      this.scheduleRecovery(4000);
    }, delay);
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
  }

  public dispose(): void {
    this.sharePlayback?.dispose();
    this.clearIceRestartTimer();
    this.pendingIceCandidates = [];
    this.teardownRemotePipeline();
    if (this.remoteAudio) {
      this.remoteAudio.srcObject = null;
    }
    try {
      this.pc.oniceconnectionstatechange = null;
      this.pc.onnegotiationneeded = null;
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
    } catch {
      // ignore
    }
  }
}
