export interface AudioProcessingOptions {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export const DEFAULT_AUDIO_PROCESSING: AudioProcessingOptions = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

export function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function buildAudioTrackConstraints(
  deviceId: string | null,
  options: AudioProcessingOptions,
): MediaTrackConstraints {
  const constraints: MediaTrackConstraints = {
    echoCancellation: options.echoCancellation,
    noiseSuppression: options.noiseSuppression,
    autoGainControl: options.autoGainControl,
  };
  if (deviceId) {
    constraints.deviceId = { exact: deviceId };
  }
  return constraints;
}

export function computeNormalizedAmplitude(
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

/**
 * Idempotently injects/updates `minptime=10;useinbandfec=1;stereo=0` for Opus (`opus/48000/2`)
 * in an SDP string while preserving existing line endings (`\r\n` or `\n`) and other codecs.
 */
export function mungeOpusLowLatencySdp(sdp: string, enabled: boolean): string {
  let audioIndex = 0;
  const sections = sdp.split(/(?=^m=)/m);
  return sections.map(section => {
    if (sections.length === 1 && !section.startsWith("m=")) return enabled ? mungeAudioSection(section, false) : section;
    if (!section.startsWith("m=audio ")) return section;
    audioIndex++;
    if (audioIndex === 2 || (audioIndex === 1 && enabled)) return mungeAudioSection(section, audioIndex === 2);
    return section;
  }).join("");
}

function mungeAudioSection(sdp: string, share: boolean): string {

  const lineEnding = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);

  const opusPayloadTypes = new Set<string>();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000\/2/i.exec(line.trim());
    if (match) {
      opusPayloadTypes.add(match[1]);
    }
  }
  if (opusPayloadTypes.size === 0) {
    return sdp;
  }

  const desiredParams: Array<[string, string]> = share ? [
    ["stereo", "1"], ["sprop-stereo", "1"], ["maxaveragebitrate", "128000"], ["useinbandfec", "1"],
  ] : [
    ["minptime", "10"],
    ["useinbandfec", "1"],
    ["stereo", "0"],
  ];

  const updatedFmtpPts = new Set<string>();
  const outLines: string[] = [];

  for (const line of lines) {
    const fmtpMatch = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (fmtpMatch && opusPayloadTypes.has(fmtpMatch[1])) {
      const pt = fmtpMatch[1];
      updatedFmtpPts.add(pt);
      const rawParams = fmtpMatch[2]
        .split(";")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

      const paramMap = new Map<string, string>();
      const order: string[] = [];
      for (const item of rawParams) {
        const eqIdx = item.indexOf("=");
        if (eqIdx > 0) {
          const k = item.slice(0, eqIdx).trim();
          const v = item.slice(eqIdx + 1).trim();
          if (!paramMap.has(k)) order.push(k);
          paramMap.set(k, v);
        } else {
          if (!paramMap.has(item)) order.push(item);
          paramMap.set(item, "");
        }
      }

      for (const [k, v] of desiredParams) {
        if (!paramMap.has(k)) order.push(k);
        paramMap.set(k, v);
      }

      const serialized = order
        .map((k) => {
          const v = paramMap.get(k) ?? "";
          return v === "" ? k : `${k}=${v}`;
        })
        .join(";");
      outLines.push(`a=fmtp:${pt} ${serialized}`);
      continue;
    }

    outLines.push(line);

    const rtpmapMatch = /^a=rtpmap:(\d+)\s+opus\/48000\/2/i.exec(line.trim());
    if (rtpmapMatch) {
      const pt = rtpmapMatch[1];
      const hasExistingFmtp = lines.some((l) => new RegExp(`^a=fmtp:${pt}\\s+`, "i").test(l));
      if (!hasExistingFmtp && !updatedFmtpPts.has(pt)) {
        updatedFmtpPts.add(pt);
        outLines.push(`a=fmtp:${pt} ${desiredParams.map(([k, v]) => k + "=" + v).join(";")}`);
      }
    }
  }

  return outLines.join(lineEnding);
}

export class InputAudioPipeline {
  public audioCtx: AudioContext | null = null;
  public rawStream: MediaStream | null = null;
  public rawTrack: MediaStreamTrack | null = null;
  public processedStream: MediaStream | null = null;
  public processedTrack: MediaStreamTrack | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private inputAnalyserBuf = new Uint8Array(new ArrayBuffer(256));

  public hasLiveTrack(): boolean {
    return Boolean(
      this.rawTrack &&
        this.rawTrack.readyState === "live" &&
        this.processedTrack &&
        this.processedTrack.readyState === "live",
    );
  }

  public async ensureAudioContext(onWarn?: (msg: string) => void): Promise<AudioContext> {
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new AudioContext({ latencyHint: "interactive" });
    }
    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch (err) {
        onWarn?.(`AudioContext.resume 失败: ${String(err)}`);
      }
    }
    return this.audioCtx;
  }

  public async buildProcessedInput(
    rawStream: MediaStream,
    rawTrack: MediaStreamTrack,
    muted: boolean,
    inputGain: number,
    onWarn?: (msg: string) => void,
  ): Promise<{ stream: MediaStream; track: MediaStreamTrack }> {
    rawTrack.enabled = !muted;
    this.rawStream = rawStream;
    this.rawTrack = rawTrack;

    if (typeof AudioContext === "undefined") {
      this.processedStream = rawStream;
      this.processedTrack = rawTrack;
      return { stream: rawStream, track: rawTrack };
    }

    const ctx = await this.ensureAudioContext(onWarn);
    if (this.rawTrack !== rawTrack) {
      throw new DOMException("Microphone was released during audio setup", "AbortError");
    }
    const source = ctx.createMediaStreamSource(rawStream);
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const dest = ctx.createMediaStreamDestination();

    gain.gain.value = muted ? 0 : inputGain;
    source.connect(gain);
    gain.connect(analyser);
    analyser.connect(dest);

    const outTrack = dest.stream.getAudioTracks()[0] ?? rawTrack;
    outTrack.enabled = !muted;

    this.sourceNode = source;
    this.gainNode = gain;
    this.inputAnalyser = analyser;
    this.inputAnalyserBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    this.processedStream = dest.stream;
    this.processedTrack = outTrack;

    return { stream: dest.stream, track: outTrack };
  }

  public applyMuteAndGain(muted: boolean, inputGain: number): void {
    if (this.rawTrack) {
      this.rawTrack.enabled = !muted;
    }
    if (this.processedTrack) {
      this.processedTrack.enabled = !muted;
    }
    if (this.gainNode) {
      this.gainNode.gain.value = muted ? 0 : inputGain;
    }
  }

  public sampleAmplitude(muted: boolean): number {
    if (muted) return 0;
    return computeNormalizedAmplitude(this.inputAnalyser, this.inputAnalyserBuf);
  }

  public teardown(): void {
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
      this.rawTrack.onended = null;
      this.rawTrack.stop();
      this.rawTrack = null;
    }
    this.rawStream = null;
  }

  public dispose(): void {
    this.teardown();
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
