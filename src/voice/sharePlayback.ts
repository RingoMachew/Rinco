import { bindPlaybackRoute } from "./outputRoute.ts";
import type { PeerSessionHost } from "./peerSession.ts";
import { ShareMeter } from "./shareMeter.ts";

/** A separate Web Audio destination keeps share gain and sink routing off the voice analyser. */
export class SharePlayback {
  private audio = document.createElement("audio");
  private driver = document.createElement("audio");
  private source?: MediaStreamAudioSourceNode;
  private gain?: GainNode;
  private meter?: ShareMeter;
  private closed = false;

  constructor(host: PeerSessionHost, effectiveGain: () => number) {
    this.host = host;
    this.effectiveGain = effectiveGain;
    this.driver.muted = true;
  }
  private readonly host: PeerSessionHost;
  private readonly effectiveGain: () => number;

  async attach(track: MediaStreamTrack) {
    const stream = new MediaStream([track]);
    const ctx = await this.host.ensureAudioContext();
    if (this.closed) return;
    this.driver.srcObject = stream;
    void this.driver.play().catch(() => {});
    this.source = ctx.createMediaStreamSource(stream);
    this.gain = ctx.createGain();
    this.meter = new ShareMeter(ctx);
    const destination = ctx.createMediaStreamDestination();
    this.source.connect(this.gain);
    this.gain.connect(this.meter.node);
    this.meter.node.connect(destination);
    this.audio.srcObject = destination.stream;
    this.applyGain();
    const routed = await bindPlaybackRoute(this.host, id => this.setSink(id),
      () => this.pause(), () => this.closed);
    if (routed) await this.resume();
  }

  applyGain() {
    if (this.gain) this.gain.gain.value = this.effectiveGain();
  }
  sampleAmplitude() {
    return !this.closed && this.effectiveGain() > 0 ? this.meter?.sample() ?? 0 : 0;
  }
  async setSink(id: string | null) {
    if (this.audio.setSinkId) await this.audio.setSinkId(id ?? "");
    else if (id) throw new Error("Output device selection unavailable");
  }
  pause() {
    if (this.gain) this.gain.gain.value = 0;
    this.audio.pause();
  }
  async resume() {
    this.applyGain();
    if (!this.closed && this.audio.srcObject) await this.audio.play();
  }
  dispose() {
    this.closed = true;
    this.source?.disconnect();
    this.gain?.disconnect();
    this.meter?.node.disconnect();
    this.audio.pause();
    this.driver.pause();
    this.audio.srcObject = this.driver.srcObject = null;
  }
}
