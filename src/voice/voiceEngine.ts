import { invoke } from "@tauri-apps/api/core";
import type { IceRestartStatus, LogEvent, RoomSignalEvent, VoiceStatsSnapshot } from "../session/types.ts";
import { clamp } from "./audioPipeline.ts";
import { PeerSession, type PeerSessionHost } from "./peerSession.ts";
import { ShareMeter } from "./shareMeter.ts";
import { createSyntheticAudioSource } from "./syntheticAudio.ts";
import { VoiceDevices } from "./voiceDevices.ts";
import { collectVoiceStats } from "./voiceStats.ts";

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

export class VoiceEngine extends VoiceDevices {
  private sharedTrack: MediaStreamTrack | null = null;
  private shareListening = false;
  private localShareMeter?: { source?: MediaStreamAudioSourceNode; meter?: ShareMeter };
  private shareCapable: Set<string> | null = null;
  private activeSharers: Set<string> | null = null;
  private shareVolumes = new Map<string, number>();
  private shareMuted = new Set<string>();
  private signalingReconnecting = false;

  public setSignalingReconnecting(reconnecting: boolean): void {
    this.signalingReconnecting = reconnecting;
  }

  private rebuilds = new Map<string, { attempts: number; lastAt: number }>();
  private peerVolumes = new Map<string, number>();

  private opusLowLatency = true;
  private playoutDelayMs = 20;

  private syncChain: Promise<void> = Promise.resolve();
  private pendingPreSessionSignals = new Map<string, RoomSignalEvent[]>();

  private applyShareOutput(id: string, session = this.sessions.get(id)) {
    session?.setShareOutput(this.shareVolumes.get(id) ?? 1, this.shareMuted.has(id),
      this.shareListening && (this.activeSharers === null || this.activeSharers.has(id)));
  }

  public setShareListening(enabled: boolean) {
    this.shareListening = enabled;
    for (const [id, session] of this.sessions) this.applyShareOutput(id, session);
  }

  public sampleShareAmplitude(): number {
    let peak = this.localShareMeter?.meter?.sample() ?? 0;
    if (this.shareListening && this.getEffectiveOutputGain() > 0) {
      for (const session of this.sessions.values()) peak = Math.max(peak, session.sampleShareAmplitude());
    }
    return peak;
  }

  private clearLocalShareMeter() {
    this.localShareMeter?.source?.disconnect();
    this.localShareMeter?.meter?.node.disconnect();
    this.localShareMeter = undefined;
  }

  private async attachLocalShareMeter(track: MediaStreamTrack) {
    if (typeof AudioContext === "undefined") return;
    const tap: NonNullable<typeof this.localShareMeter> = {};
    this.localShareMeter = tap;
    try {
      const context = await this.inputPipeline.ensureAudioContext();
      if (this.localShareMeter !== tap || track.readyState === "ended") return;
      tap.meter = new ShareMeter(context);
      tap.source = context.createMediaStreamSource(new MediaStream([track]));
      // The meter has no output connection. The source stays off the local playback path.
      tap.source.connect(tap.meter.node);
    } catch {
      if (this.localShareMeter === tap) this.clearLocalShareMeter();
    }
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
    if (old !== track) {
      this.clearLocalShareMeter();
      if (track) void this.attachLocalShareMeter(track);
      old?.stop();
    }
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
      onOutputRouteFailed: id => this.pauseMissingOutput(id),
      getOutputDeviceId: () => this.outputDeviceId,
      isOpusLowLatency: () => this.opusLowLatency,
      getPlayoutDelayMs: () => this.playoutDelayMs,
      isOutputPausedByDeviceLoss: () => this.isOutputPausedByDeviceLoss(),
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
    return collectVoiceStats(this.sessions, stats => this.callbacks.onStats(stats));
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
    this.clearLocalShareMeter();
    this.setShareListening(false);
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
