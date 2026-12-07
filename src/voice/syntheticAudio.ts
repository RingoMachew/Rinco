export interface SyntheticAudioSource {
  stream: MediaStream;
  track: MediaStreamTrack;
  dispose(): void;
}

export function createSyntheticAudioSource({ toneHz }: { toneHz: number }): SyntheticAudioSource {
  const ctx = new AudioContext({ latencyHint: "interactive" });
  const nodes: AudioNode[] = [];
  const oscillators: OscillatorNode[] = [];
  let destination: MediaStreamAudioDestinationNode | undefined;
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const oscillator of oscillators) oscillator.stop();
    for (const node of nodes) node.disconnect();
    for (const track of destination?.stream.getTracks() ?? []) track.stop();
    void ctx.close().catch(() => {});
  }
  try {
    const carrier = ctx.createOscillator();
    const lfo = ctx.createOscillator();
    const level = ctx.createGain();
    const depth = ctx.createGain();
    destination = ctx.createMediaStreamDestination();
    nodes.push(carrier, lfo, level, depth, destination);
    carrier.frequency.value = toneHz;
    lfo.frequency.value = 3;
    level.gain.value = 0.06;
    depth.gain.value = 0.025;
    lfo.connect(depth).connect(level.gain);
    carrier.connect(level).connect(destination);
    for (const oscillator of [carrier, lfo]) {
      oscillator.start();
      oscillators.push(oscillator);
    }
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    return { stream: destination.stream, track: destination.stream.getAudioTracks()[0], dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
