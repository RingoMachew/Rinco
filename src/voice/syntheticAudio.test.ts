import test from "node:test";
import assert from "node:assert/strict";
import { VoiceEngine } from "./voiceEngine.ts";
import { createSyntheticAudioSource } from "./syntheticAudio.ts";

function media() {
  const track = { enabled: true, readyState: "live", stop() { this.readyState = "ended"; } };
  return { track, stream: { getAudioTracks: () => [track], getTracks: () => [track] } };
}

function install(t, object, key, value) {
  const old = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, value });
  t.after(() => { if (old) Object.defineProperty(object, key, old); else delete object[key]; });
}

function audioGraph(t) {
  const contexts = [];
  class Node {
    gain = { value: 1 };
    frequency = { value: 0 };
    connect(target) { return target; }
    disconnect() { this.disconnected = true; }
    start() { this.started = true; }
    stop() { this.stopped = true; }
    getByteTimeDomainData(buffer) { buffer.fill(140); }
  }
  class Context {
    state = "running";
    oscillators = [];
    gains = [];
    constructor() { contexts.push(this); }
    createOscillator() { const n = new Node(); this.oscillators.push(n); return n; }
    createGain() { const n = new Node(); this.gains.push(n); return n; }
    createMediaStreamSource() { return new Node(); }
    createAnalyser() { return new Node(); }
    createMediaStreamDestination() { return Object.assign(new Node(), media()); }
    async close() { this.state = "closed"; }
  }
  install(t, globalThis, "AudioContext", Context);
  return contexts;
}

test("synthetic carrier and modulation dispose their nodes, stream and context", t => {
  const contexts = audioGraph(t);
  const source = createSyntheticAudioSource({ toneHz: 440 });
  const ctx = contexts[0];
  assert.deepEqual(ctx.oscillators.map(n => n.frequency.value), [440, 3]);
  assert.ok(ctx.oscillators.every(n => n.started));
  source.dispose();
  source.dispose();
  assert.ok(ctx.oscillators.every(n => n.stopped && n.disconnected));
  assert.ok(ctx.gains.every(n => n.disconnected));
  assert.equal(source.track.readyState, "ended");
  assert.equal(ctx.state, "closed");
});

test("synthetic capture uses the gain pipeline and shares one track; mode changes replace it in-place", async t => {
  const graphs = audioGraph(t);
  const senders = [];
  class Connection {
    addTrack(track) {
      const sender = { track, async replaceTrack(next) { this.track = next; } };
      senders.push(sender);
      return sender;
    }
    close() {}
  }
  install(t, globalThis, "RTCPeerConnection", Connection);
  let micCalls = 0;
  install(t, navigator, "mediaDevices", { getUserMedia: async () => { micCalls++; return media().stream; } });
  const tones = [];
  let disposed = 0;
  const engine = new VoiceEngine({ onLog() {}, onStats() {},
    syntheticAudioFactory({ toneHz }) {
      tones.push(toneHz);
      return { ...media(), dispose() { disposed++; } };
    },
  });
  t.after(() => engine.dispose());
  await engine.setSyntheticAudioMode(true, 550);
  await engine.syncPeers("me", ["A", "B"], 1, "old-device");
  assert.equal(micCalls, 0);
  assert.deepEqual(tones, [550]);
  assert.equal(senders.length, 2);
  assert.equal(senders[0].track, senders[1].track);
  assert.equal(senders[0].track.enabled, false);
  engine.setMuted(false);
  engine.setInputGain(1.5);
  assert.equal(graphs[0].gains[0].gain.value, 1.5);
  assert.ok(engine.sampleAmplitudes().input > 0);
  engine.handleDevicesChanged([]);
  assert.equal(senders[0].track.enabled, true);
  await engine.setSyntheticAudioMode(false);
  assert.equal(micCalls, 1);
  assert.equal(disposed, 1);
  await engine.setSyntheticAudioMode(true, 660);
  assert.deepEqual(tones, [550, 660]);
  assert.equal(senders.length, 2);
  engine.disconnectAll();
  assert.equal(disposed, 2);
  assert.equal(senders[1].track.readyState, "ended");
});
