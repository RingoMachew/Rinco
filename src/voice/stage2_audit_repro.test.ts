import assert from "node:assert/strict";
import test from "node:test";
import { VoiceEngine } from "./voiceEngine.ts";

async function mesh(t) {
  const pcs = [];
  class Pc {
    iceConnectionState = "new";
    connectionState = "new";
    signalingState = "stable";
    constructor() { pcs.push(this); }
    addTrack() { return {}; }
    getStats() { return Promise.resolve(new Map()); }
    close() { this.connectionState = "closed"; }
  }
  const track = { readyState: "live", stop() { this.readyState = "ended"; } };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const originalDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const originalPc = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream } });
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: Pc });
  const engine = new VoiceEngine({ onLog() {}, onStats() {} });
  t.after(() => {
    engine.dispose();
    if (originalDevices) Object.defineProperty(navigator, "mediaDevices", originalDevices);
    else delete navigator.mediaDevices;
    if (originalPc) Object.defineProperty(globalThis, "RTCPeerConnection", originalPc);
    else delete globalThis.RTCPeerConnection;
  });
  await engine.syncPeers("self", ["b", "c"], 1, null);
  pcs[0].iceConnectionState = "failed";
  pcs[1].iceConnectionState = "connected";
  return { pcs, engine, track };
}

test("automatic network recovery observes the eight-second rebuild cooldown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { pcs, engine } = await mesh(t);
  await engine.recoverUnhealthyPeers();
  assert.equal(pcs.length, 3);
  t.mock.timers.tick(1);
  await engine.recoverUnhealthyPeers();
  assert.equal(pcs[1].connectionState !== "closed", true);
  assert.equal(pcs.length, 3, "only one replacement PC within eight seconds");
});

test("disposing a mesh cancels scheduled recovery and releases its microphone", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { pcs, engine, track } = await mesh(t);
  pcs[0].oniceconnectionstatechange();
  engine.dispose();
  t.mock.timers.tick(60000);
  assert.equal(pcs.length, 2);
  assert.deepEqual(engine.getActivePeerIds(), []);
  assert.equal(track.readyState, "ended");
});
