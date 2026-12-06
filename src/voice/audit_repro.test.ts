import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { VoiceEngine } from "./voiceEngine.ts";

// Only browser endpoints are substituted. Teardown, peer ownership, polling,
// device-loss state all run through production methods.
function fixture(t, getUserMedia, getStats = async () => new Map()) {
  class Pc {
    connectionState = "new";
    getStats = getStats;
    addTrack() { return { replaceTrack: async () => {} }; }
    close() { this.connectionState = "closed"; }
  }
  const sink = { switches: 0, failAt: 0, playing: new Set() };
  const replacements = {
    navigator: { mediaDevices: { getUserMedia } },
    RTCPeerConnection: Pc,
    AudioContext: class {
      state = "running";
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
      createAnalyser() { return { fftSize: 256, connect() {}, disconnect() {} }; }
      createMediaStreamDestination() { return { stream: microphone().stream }; }
      async close() { this.state = "closed"; }
    },
    document: { createElement: () => ({
      pause() { sink.playing.delete(this); },
      async play() { sink.playing.add(this); },
      async setSinkId() {
        if (++sink.switches === sink.failAt) throw new DOMException("output disappeared", "NotFoundError");
      },
    }) },
  };
  for (const [key, value] of Object.entries(replacements)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const engine = new VoiceEngine({ onStats() {}, onLog() {}, sendSignalOverride: async () => {} });
  t.after(() => engine.dispose());
  return { engine, sink };
}

function microphone() {
  const track = { readyState: "live", stop() { this.readyState = "ended"; } };
  return { track, stream: { getAudioTracks: () => [track] } };
}

test("leaving during capture keeps the old peer closed", async (t) => {
  const started = Promise.withResolvers();
  const capture = Promise.withResolvers();
  const { engine } = fixture(t, () => {
    started.resolve();
    return capture.promise;
  });
  const sync = engine.syncPeers("me", ["previous-peer"], 1, null);
  await started.promise;
  engine.setMuted(true);
  engine.disconnect();
  const late = microphone();
  capture.resolve(late.stream);
  await sync;
  assert.equal(late.track.readyState, "ended");
  assert.deepEqual(engine.getActivePeerIds(), []);
});

test("prewarming input and synchronizing a join share one capture and release it on dispose", async (t) => {
  const first = microphone();
  const second = microphone();
  const pending = Promise.withResolvers();
  let calls = 0;
  const { engine } = fixture(t, async () => ++calls === 1 ? pending.promise : second.stream);
  const prewarm = engine.ensureMicrophone(null);
  const sync = engine.syncPeers("me", ["peer"], 1, null);
  await nextTurn();
  pending.resolve(first.stream);
  await Promise.all([prewarm, sync]);
  engine.dispose();
  assert.equal(calls, 1);
  const acquired = [first, second].slice(0, calls);
  assert.deepEqual(acquired.map(mic => mic.track.readyState), acquired.map(() => "ended"));
});

test("a stats poll can finish after the last peer leaves", async (t) => {
  const report = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { engine } = fixture(t, async () => microphone().stream, () => {
    started.resolve();
    return report.promise;
  });
  await engine.syncPeers("me", ["peer"], 1, null);
  const poll = engine.emitStats();
  await started.promise;
  engine.closePeerConnection();
  report.resolve(new Map());
  assert.equal((await poll).connectionState, "idle");
});

test("failed sink selection preserves the device-loss pause", async (t) => {
  const { engine, sink } = fixture(t, async () => microphone().stream);
  await engine.syncPeers("me", ["peer-a", "peer-b"], 1, null);
  await engine.setOutputDevice("headset");
  engine.handleDevicesChanged([]);
  assert.equal(engine.isOutputPausedByDeviceLoss(), true);
  sink.failAt = sink.switches + 2;
  await assert.rejects(engine.resolveOutputDeviceLoss("replacement"), { name: "NotFoundError" });
  assert.equal(sink.playing.size, 0);
  assert.equal(engine.isOutputPausedByDeviceLoss(), true);
});
