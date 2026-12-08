import type { IceRestartStatus, LogEvent, PeerVoiceStats, RoomSignalEvent } from "../session/types.ts";
import { clamp, mungeOpusLowLatencySdp } from "./audioPipeline.ts";

import { SharePlayback } from "./sharePlayback.ts";
import { collectPeerStats } from "./peerStats.ts";
import { VoicePlayback } from "./voicePlayback.ts";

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
  onOutputRouteFailed?: (id: string | null) => void;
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
  private shareAuthorized = false;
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

  private readonly playback: VoicePlayback;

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

    this.playback = new VoicePlayback(host, remotePeerId);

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
        if (!this.playback.available) return;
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

      await this.playback.attach(event, pc, () => this.host.getEffectiveOutputGain(this.peerVolume), () => this.pauseOutput());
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
    this.playback.applyGain(this.host.getEffectiveOutputGain(this.peerVolume));
  }

  public pauseOutput(): void {
    this.sharePlayback?.pause();
    this.playback.pause();
  }

  public async resumeOutput(deviceId: string | null): Promise<void> {
    await this.setOutputDevice(deviceId);
    await this.sharePlayback?.resume();
    this.applyOutputGain();
    await this.playback.resume();
  }

  public async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.sharePlayback?.setSink(deviceId);
    await this.playback.setSink(deviceId);
  }

  public sampleOutputAmplitude(): number {
    return this.playback.sampleOutputAmplitude();
  }

  public sampleShareAmplitude(): number {
    return this.sharePlayback?.sampleAmplitude() ?? 0;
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
    return collectPeerStats(this.pc, this.remotePeerId);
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

  public dispose(): void {
    this.sharePlayback?.dispose();
    this.clearIceRestartTimer();
    this.pendingIceCandidates = [];
    this.playback.dispose();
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
