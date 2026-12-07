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
  const gains = [];
  const replacements = {
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } },
    navigator: { mediaDevices: { getUserMedia } },
    RTCPeerConnection: Pc,
    AudioContext: class {
      state = "running";
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { const gain = {value:1}; gains.push(gain); return {gain,connect(){},disconnect(){}}; }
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
  return { engine, sink, gains };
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

test("share playback uses a separate sink and gain regardless of track event order", async t => {
  const {engine,gains,sink} = fixture(t, async () => microphone().stream);
  await engine.syncPeers("me",["b"],1,null);
  const session = engine.sessions.get("b");
  const pc = session.pc;
  pc.remoteDescription = {sdp:"m=audio 9 RTP/AVP 111\r\na=mid:mic\r\nm=audio 9 RTP/AVP 111\r\na=mid:music\r\n"};
  const receive = mid => pc.ontrack({streams:[],track:microphone().track,transceiver:{mid}});
  const before = gains.length;
  engine.setShareMembers(["b"],[]);
  await receive("music");
  const share = gains[before];
  assert.equal(share.value,0);
  assert.equal(session.remoteAnalyser,null);
  engine.setShareMembers(["b"],["b"]);
  await receive("mic");
  const voice = gains[before+1], analyser = session.remoteAnalyser;
  assert.ok(analyser);
  engine.setOutputVolume(1.5);
  engine.setPeerVolume("b",0.5);
  engine.setPeerShareVolume("b",5);
  assert.deepEqual([voice.value,share.value],[0.75,3]);
  engine.setPeerShareMuted("b",true);
  assert.deepEqual([voice.value,share.value],[0.75,0]);
  engine.setPeerShareMuted("b",false);
  engine.setDeafened(true);
  assert.deepEqual([voice.value,share.value],[0,0]);
  engine.setDeafened(false);
  await engine.setOutputDevice("headset");
  engine.handleDevicesChanged([{kind:"audiooutput",deviceId:"other"}]);
  assert.deepEqual([voice.value,share.value],[0,0]);
  await engine.resolveOutputDeviceLoss(null);
  assert.deepEqual([voice.value,share.value],[0.75,3]);
  assert.ok(sink.switches >= 4);
  engine.setShareMembers(["b"],[]);
  assert.deepEqual([voice.value,share.value],[0.75,0]);
  assert.equal(session.remoteAnalyser,analyser);
});
