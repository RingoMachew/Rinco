export class ShareMeter {
  readonly node: AnalyserNode;
  private samples = new Uint8Array(256);

  constructor(context: AudioContext) {
    this.node = context.createAnalyser();
    this.node.fftSize = this.samples.length;
  }

  sample(): number {
    this.node.getByteTimeDomainData(this.samples);
    let peak = 0;
    for (const sample of this.samples) peak = Math.max(peak, Math.abs(sample - 128));
    return peak / 128;
  }
}
