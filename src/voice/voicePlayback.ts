import { bindPlaybackRoute } from "./outputRoute.ts";
import { computeNormalizedAmplitude } from "./audioPipeline.ts";

import type { PeerSessionHost } from "./peerSession.ts";

type SinkCapableAudio = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export class VoicePlayback {
  private remoteDriverAudio: HTMLAudioElement | null = null;
  private remoteAudio: SinkCapableAudio | null = null;
  private remoteSourceNode: MediaStreamAudioSourceNode | null = null;
  private remoteGainNode: GainNode | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private remoteAnalyserBuf = new Uint8Array(new ArrayBuffer(256));

  private readonly host: PeerSessionHost;
  private readonly remotePeerId: string;

  constructor(host: PeerSessionHost, remotePeerId: string) {
    this.host = host;
    this.remotePeerId = remotePeerId;
    if (typeof document !== "undefined") {
      this.remoteAudio = document.createElement("audio") as SinkCapableAudio;
      this.remoteAudio.autoplay = false;
      this.remoteAudio.volume = 1.0;

      this.remoteDriverAudio = document.createElement("audio");
      this.remoteDriverAudio.autoplay = true;
      this.remoteDriverAudio.muted = true;
    }
  }

  get available() { return !!this.remoteAudio; }

  async attach(event: RTCTrackEvent, pc: RTCPeerConnection, gain: () => number, pause: () => void) {
    if (!this.remoteAudio) return;
    this.remoteAudio.pause();
    this.remoteAudio.muted = true;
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

      rGain.gain.value = gain();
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
      this.remoteAudio.volume = Math.min(1.0, gain());
    }

    if (this.host.isOutputPausedByDeviceLoss()) {
      pause();
      return;
    }

    const routed = await bindPlaybackRoute(this.host, id => this.setSink(id), pause,
      () => pc.connectionState === "closed");
    if (!routed) return;
    this.remoteAudio.muted = false;
    try {
      await this.remoteAudio.play();
    } catch (err) {
      this.host.onLog("warn", "voice", `[${this.remotePeerId}] 远端音频 play() 异常: ${String(err)}`);
    }
    this.host.onLog("info", "webrtc", `[${this.remotePeerId}] 已挂载远端音频流 (track=${event.track.id})`);
  }

  applyGain(effective: number) {
    if (this.remoteGainNode) {
      this.remoteGainNode.gain.value = effective;
      if (this.remoteAudio && !this.host.isOutputPausedByDeviceLoss()) {
        this.remoteAudio.volume = 1.0;
      }
    } else if (this.remoteAudio) {
      this.remoteAudio.volume = Math.min(1.0, effective);
    }
  }

  pause() {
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

  async resume() {
    if (this.remoteAudio) {
      this.remoteAudio.muted = false;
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

  async setSink(deviceId: string | null) {
    if (!this.remoteAudio) return;
    if (typeof this.remoteAudio.setSinkId === "function") {
      await this.remoteAudio.setSinkId(deviceId ?? "");
    } else if (deviceId) {
      throw new Error("Output device selection unavailable");
    }
  }

  public sampleOutputAmplitude(): number {
    return computeNormalizedAmplitude(this.remoteAnalyser, this.remoteAnalyserBuf);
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

  dispose() {
    this.teardownRemotePipeline();
    if (this.remoteAudio) {
      this.remoteAudio.srcObject = null;
    }
  }
}
