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
  const gains = [], sources = [], analysers = [];
  const replacements = {
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } },
    navigator: { mediaDevices: { getUserMedia } },
    RTCPeerConnection: Pc,
    AudioContext: class {
      state = "running";
      createMediaStreamSource(stream) {
        const source = {stream, outputs: [], connect(node) { this.outputs.push(node); }, disconnect() { this.outputs = []; }};
        sources.push(source);
        return source;
      }
      createGain() { const gain = {value:1}; gains.push(gain); return {gain,connect(){},disconnect(){}}; }
      createAnalyser() {
        const analyser = {fftSize: 256, peak: 0, outputs: [], connect(node) { this.outputs.push(node); },
          disconnect() { this.outputs = []; },
          getByteTimeDomainData(buffer) { buffer.fill(128); buffer[0] = 128 - this.peak; }};
        analysers.push(analyser);
        return analyser;
      }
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
  return { engine, sink, gains, sources, analysers };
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

test("share playback is opt-in and uses a separate sink, gain and waveform", async t => {
  const mic = microphone();
  const {engine,gains,sink,analysers} = fixture(t, async () => mic.stream);
  await engine.syncPeers("me",["b"],1,null);
  const session = engine.sessions.get("b");
  const pc = session.pc;
  pc.remoteDescription = {sdp:"m=audio 9 RTP/AVP 111\r\na=mid:mic\r\nm=audio 9 RTP/AVP 111\r\na=mid:music\r\n"};
  const receive = mid => pc.ontrack({streams:[],track:microphone().track,transceiver:{mid}});
  const before = gains.length;
  engine.setShareMembers(["b"],["b"]);
  await receive("music");
  const share = gains[before];
  const meter = analysers.at(-1);
  meter.peak = 80;
  assert.equal(share.value,0);
  assert.equal(engine.sampleShareAmplitude(),0);
  assert.equal(session.playback.remoteAnalyser,null);
  engine.setShareListening(true);
  assert.equal(engine.sampleShareAmplitude(),80 / 128);
  await receive("mic");
  const voice = gains[before+1], analyser = session.playback.remoteAnalyser;
  assert.ok(analyser);
  engine.setOutputVolume(1.5);
  engine.setPeerVolume("b",0.5);
  engine.setPeerShareVolume("b",5);
  assert.deepEqual([voice.value,share.value],[0.75,3]);
  engine.setPeerShareMuted("b",true);
  assert.deepEqual([voice.value,share.value],[0.75,0]);
  assert.equal(engine.sampleShareAmplitude(),0);
  engine.setPeerShareMuted("b",false);
  engine.setDeafened(true);
  assert.deepEqual([voice.value,share.value],[0,0]);
  assert.equal(engine.sampleShareAmplitude(),0);
  engine.setDeafened(false);
  await engine.setOutputDevice("headset");
  engine.handleDevicesChanged([{kind:"audiooutput",deviceId:"other"}]);
  assert.deepEqual([voice.value,share.value],[0,0]);
  await engine.resolveOutputDeviceLoss(null);
  assert.deepEqual([voice.value,share.value],[0.75,3]);
  assert.ok(sink.switches >= 4);
  engine.setShareListening(false);
  assert.deepEqual([voice.value,share.value],[0.75,0]);
  assert.equal(engine.sampleShareAmplitude(),0);
  engine.setShareListening(true);
  engine.setShareMembers(["b"],[]);
  assert.deepEqual([voice.value,share.value],[0.75,0]);
  assert.equal(session.playback.remoteAnalyser,analyser);
  assert.equal(engine.sessions.get("b").pc,pc);
  assert.equal(pc.connectionState,"new");
  assert.equal(engine.inputPipeline.rawTrack,mic.track);
});

test("the local send meter is silent on speakers, samples while deafened and disconnects on stop", async t => {
  const mic = microphone();
  const {engine,sources,analysers} = fixture(t, async () => mic.stream);
  await engine.syncPeers("me",["b"],1,null);
  const session = engine.sessions.get("b");
  const track = {...microphone().track,kind:"audio"};
  await engine.setSharedAudioTrack(track);
  const source = sources.at(-1), meter = analysers.at(-1);
  assert.deepEqual(source.stream.getAudioTracks(),[track]);
  assert.deepEqual(source.outputs,[meter]);
  assert.deepEqual(meter.outputs,[]);
  meter.peak = 64;
  engine.setDeafened(true);
  assert.equal(engine.sampleShareAmplitude(),0.5);
  await engine.setSharedAudioTrack(null);
  assert.deepEqual(source.outputs,[]);
  assert.equal(engine.sampleShareAmplitude(),0);
  assert.equal(track.readyState,"ended");
  assert.equal(engine.sessions.get("b"),session);
  assert.equal(engine.inputPipeline.rawTrack,mic.track);
});

test("new voice track waits for the selected output before playing", async t => {
  const { engine, sink } = fixture(t, async () => microphone().stream);
  await engine.setOutputDevice("headset");
  await engine.syncPeers("me", ["peer"], 1, null);
  sink.failAt = sink.switches + 1;
  const session = engine.sessions.get("peer");
  await session.pc.ontrack({ streams: [], track: microphone().track });
  const audio = session.playback.remoteAudio;
  assert.equal(audio.autoplay, false);
  assert.equal(audio.muted, true);
  assert.equal(sink.playing.has(audio), false);
  assert.equal(engine.isOutputPausedByDeviceLoss(), true);
  await engine.resolveOutputDeviceLoss(null);
  assert.equal(audio.muted, false);
});

test("a failed output switch restores all sinks or pauses every listener if rollback fails", async t => {
  const {engine, sink} = fixture(t, async () => microphone().stream);
  await engine.syncPeers("me", ["a", "b"], 1, null);
  await engine.setOutputDevice("original");
  const sessions = [...engine.sessions.values()];
  const selected = new Map();
  let failRollback = false;
  for (const session of sessions) {
    session.playback.remoteAudio.setSinkId = async id => {
      if ((session === sessions[1] && id === "next") || (failRollback && id === "original")) throw Error("route lost");
      selected.set(session, id);
    };
  }
  await assert.rejects(engine.setOutputDevice("next"));
  assert.deepEqual([...selected.values()], ["original", "original"]);
  assert.equal(engine.isOutputPausedByDeviceLoss(), false);
  failRollback = true;
  await assert.rejects(engine.setOutputDevice("next"));
  assert.equal(engine.isOutputPausedByDeviceLoss(), true);
  assert.equal(sink.playing.size, 0);
});

test("an arriving voice track retries the latest sink and a failed share route pauses output", async t => {
  const {engine, sink} = fixture(t, async () => microphone().stream);
  await engine.syncPeers("me", ["peer"], 1, null);
  await engine.setOutputDevice("old");
  const {pc, playback} = engine.sessions.get("peer");
  const attempted = [], old = Promise.withResolvers(), arrived = Promise.withResolvers();
  playback.remoteAudio.setSinkId = async id => {
    attempted.push(id);
    if (id === "old") { arrived.resolve(); await old.promise; }
  };
  const receiving = pc.ontrack({streams:[], track:microphone().track});
  await arrived.promise;
  await engine.setOutputDevice("new");
  old.reject(Error("old output unavailable"));
  await receiving;
  assert.deepEqual(attempted, ["old", "new", "new"]);
  assert.equal(engine.isOutputPausedByDeviceLoss(), false);
  pc.remoteDescription = {sdp:"m=audio 9 RTP/AVP 111\r\na=mid:mic\r\nm=audio 9 RTP/AVP 111\r\na=mid:share\r\n"};
  sink.failAt = sink.switches + 1;
  await pc.ontrack({streams:[],track:microphone().track,transceiver:{mid:"share"}});
  assert.equal(engine.isOutputPausedByDeviceLoss(), true);
});
