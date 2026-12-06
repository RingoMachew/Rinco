import assert from "node:assert/strict";
import test from "node:test";
import { VoiceEngine } from "./webrtc.ts";

class FakeTrack {
  id = "track-1";
  label = "Fake Mic";
  readyState: MediaStreamTrackState = "live";
  enabled = true;
  stop() {
    this.readyState = "ended";
  }
}

class FakeMediaStream {
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[]) {
    this.tracks = tracks;
  }
  getAudioTracks() {
    return this.tracks as unknown as MediaStreamTrack[];
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  addedIceCandidates: RTCIceCandidateInit[] = [];
  restartIceCalls = 0;
  createOfferOptions: RTCOfferOptions[] = [];
  statsEntries: Array<[string, Record<string, unknown>]> = [];
  onnegotiationneeded: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;

  constructor(_cfg?: RTCConfiguration) {
    FakePeerConnection.instances.push(this);
  }

  addTrack(_track: MediaStreamTrack, _stream: MediaStream) {
    return { replaceTrack: async () => {} } as unknown as RTCRtpSender;
  }

  restartIce() {
    this.restartIceCalls += 1;
  }

  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    if (options) {
      this.createOfferOptions.push(options);
    }
    return { type: "offer", sdp: "fake-restart-offer" };
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit) {
    if (desc) {
      this.localDescription = desc;
    } else if (this.remoteDescription?.type === "offer") {
      this.localDescription = { type: "answer", sdp: "fake-answer" };
      this.signalingState = "stable";
    } else {
      this.localDescription = { type: "offer", sdp: "fake-offer" };
      this.signalingState = "have-local-offer";
    }
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    if (desc.type === "answer" && this.signalingState !== "have-local-offer") {
      throw new Error(`InvalidStateError: Called in wrong state: ${this.signalingState}`);
    }
    this.remoteDescription = desc;
    this.signalingState = desc.type === "offer" ? "have-remote-offer" : "stable";
  }

  async addIceCandidate(cand: RTCIceCandidateInit) {
    assert.ok(this.remoteDescription, "addIceCandidate called before remoteDescription was set");
    this.addedIceCandidates.push(cand);
  }

  async getStats() {
    return new Map(this.statsEntries) as unknown as RTCStatsReport;
  }

  close() {
    this.connectionState = "closed";
  }
}

function setupGlobals(getUserMediaDelayMs = 20) {
  FakePeerConnection.instances = [];
  let gumCalls = 0;
  const fakeTrack = new FakeTrack();

  (globalThis as Record<string, unknown>).RTCPeerConnection = FakePeerConnection;
  (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1;
          await new Promise((r) => setTimeout(r, getUserMediaDelayMs));
          return new FakeMediaStream([fakeTrack]);
        },
      },
    },
  });

  return {
    getGumCalls: () => gumCalls,
    fakeTrack,
  };
}

test("connectPeer deduplicates concurrent in-flight calls and keeps mic muted", async () => {
  const { getGumCalls, fakeTrack } = setupGlobals(30);
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async () => {},
  });

  await Promise.all([
    engine.connectPeer("host-1", "peer-1", 2, null),
    engine.connectPeer("host-1", "peer-1", 2, null),
  ]);

  assert.equal(getGumCalls(), 1);
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(engine.isMuted(), true);
  assert.equal(fakeTrack.enabled, false);
  engine.dispose();
});

test("early offer and early ICE arriving before pc ready are buffered and replayed in order", async () => {
  setupGlobals(40);
  const sentSignals: Array<{ kind: string; generation: number }> = [];
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async (kind, _to, generation) => {
      sentSignals.push({ kind, generation });
    },
  });

  // Start connectPeer (will await 40ms for getUserMedia)
  const connectPromise = engine.connectPeer("peer-1", "host-1", 2, null);

  // Immediately deliver early ICE (before offer) and early offer while pc is still null
  await engine.handleSignal({
    kind: "ice",
    from: "host-1",
    to: "peer-1",
    generation: 2,
    data: { candidate: "candidate:1 1 udp 1 26.1.1.2 5000 typ host" },
  });
  await engine.handleSignal({
    kind: "offer",
    from: "host-1",
    to: "peer-1",
    generation: 2,
    data: { type: "offer", sdp: "remote-offer" },
  });
  // Stale generation signal must be ignored
  await engine.handleSignal({
    kind: "ice",
    from: "host-1",
    to: "peer-1",
    generation: 1,
    data: { candidate: "candidate:stale" },
  });

  await connectPromise;
  // Wait a microtask for signalChain
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(FakePeerConnection.instances.length, 1);
  const pc = FakePeerConnection.instances[0];
  assert.equal(pc.remoteDescription?.type, "offer");
  assert.equal(pc.addedIceCandidates.length, 1);
  assert.equal(pc.addedIceCandidates[0].candidate, "candidate:1 1 udp 1 26.1.1.2 5000 typ host");
  assert.equal(sentSignals.some((s) => s.kind === "answer" && s.generation === 1), true);
  engine.dispose();
});

test("volume clamping, restartIce, and jitterBufferDelayMs stats work correctly", async () => {
  setupGlobals(5);
  const sentSignals: Array<{ kind: string; generation: number; data: unknown }> = [];
  let latestJitterMs: number | null = null;

  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: (st) => {
      latestJitterMs = st.jitterBufferDelayMs;
    },
    sendSignalOverride: async (kind, _to, generation, data) => {
      sentSignals.push({ kind, generation, data });
    },
  });

  assert.equal(engine.setInputGain(3.5), 2.0);
  assert.equal(engine.setInputGain(-1.0), 0.0);
  assert.equal(engine.setOutputVolume(2.8), 2.0);
  assert.equal(engine.setOutputVolume(1.8), 1.8);
  assert.equal(engine.setOutputVolume(-0.2), 0.0);

  await engine.connectPeer("host-1", "peer-1", 3, null);
  const pc = FakePeerConnection.instances[0];
  pc.statsEntries = [
    [
      "inbound-audio-1",
      {
        id: "inbound-audio-1",
        type: "inbound-rtp",
        kind: "audio",
        bytesReceived: 4096,
        packetsLost: 0,
        jitterBufferDelay: 1.2,
        jitterBufferEmittedCount: 60,
      },
    ],
  ];

  await engine.emitStats();
  assert.equal(latestJitterMs, 20);

  // Duplicate answer while signalingState === "stable" must be safely ignored (no InvalidStateError)
  await engine.handleSignal({
    kind: "answer",
    from: "peer-1",
    to: "host-1",
    generation: 3,
    data: { type: "answer", sdp: "duplicate-answer" },
  });
  assert.equal(pc.signalingState, "stable");

  // restartIce must NOT call pc.restartIce() (avoids double offer) and must send a single offer
  await engine.restartIce();
  assert.equal(pc.restartIceCalls, 0);
  assert.equal(pc.createOfferOptions.length, 1);
  assert.equal(pc.createOfferOptions[0]?.iceRestart, true);
  const offers = sentSignals.filter((s) => s.kind === "offer");
  assert.equal(offers.length, 1);

  engine.dispose();
});

test("3-peer Mesh isolates existing sessions when C joins and B leaves/rejoins", async () => {
  setupGlobals(5);
  const routed: Array<{ kind: string; to: string }> = [];

  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async (kind, to) => {
      routed.push({ kind, to });
    },
  });

  // 1. A connects to B
  await engine.syncPeers("peer-a", ["peer-b"], 1, null);
  assert.equal(FakePeerConnection.instances.length, 1);
  const pcAB = FakePeerConnection.instances[0];
  await engine.handleSignal({
    kind: "offer",
    from: "peer-b",
    to: "peer-a",
    generation: 1,
    data: { type: "offer", sdp: "offer-from-b" },
  });
  assert.equal(pcAB.remoteDescription?.sdp, "offer-from-b");
  assert.equal(routed.some((r) => r.kind === "answer" && r.to === "peer-b"), true);

  // 2. C joins while A<->B is active: pcAB must remain untouched, only pcAC is created
  await engine.syncPeers("peer-a", ["peer-b", "peer-c"], 2, null);
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.notEqual(pcAB.connectionState, "closed");
  const pcAC = FakePeerConnection.instances[1];

  await engine.handleSignal({
    kind: "offer",
    from: "peer-c",
    to: "peer-a",
    generation: 2,
    data: { type: "offer", sdp: "offer-from-c" },
  });
  assert.equal(pcAC.remoteDescription?.sdp, "offer-from-c");
  assert.equal(routed.some((r) => r.kind === "answer" && r.to === "peer-c"), true);
  assert.equal(pcAB.remoteDescription?.sdp, "offer-from-b");

  // 3. B leaves: pcAB is closed, pcAC stays open
  await engine.syncPeers("peer-a", ["peer-c"], 3, null);
  assert.equal(pcAB.connectionState, "closed");
  assert.notEqual(pcAC.connectionState, "closed");

  // 4. B rejoins: new pcAB_2 created, pcAC still untouched
  await engine.syncPeers("peer-a", ["peer-b", "peer-c"], 4, null);
  assert.equal(FakePeerConnection.instances.length, 3);
  assert.notEqual(pcAC.connectionState, "closed");
  assert.deepEqual(engine.getActivePeerIds().sort(), ["peer-b", "peer-c"]);

  engine.dispose();
});

test("per-peer volume, deafen, and non-topology syncPeers keep healthy sessions intact", async () => {
  setupGlobals(5);
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async () => {},
  });

  await engine.syncPeers("peer-a", ["peer-b", "peer-c"], 1, null);
  assert.equal(FakePeerConnection.instances.length, 2);
  const [pcAB, pcAC] = FakePeerConnection.instances;

  // Per-peer volume clamping (0..2.0) and deafen independence
  assert.equal(engine.setPeerVolume("peer-b", 1.8), 1.8);
  assert.equal(engine.setPeerVolume("peer-c", 3.0), 2.0);
  assert.equal(engine.setPeerVolume("peer-c", -0.5), 0.0);
  assert.equal(engine.setPeerVolume("peer-c", 0.6), 0.6);

  assert.equal(engine.setDeafened(true), true);
  assert.equal(engine.isDeafened(), true);
  assert.equal(engine.getPeerVolume("peer-b"), 1.8);
  assert.equal(engine.getPeerVolume("peer-c"), 0.6);

  assert.equal(engine.setDeafened(false), false);
  assert.equal(engine.getPeerVolume("peer-b"), 1.8);
  assert.equal(engine.getPeerVolume("peer-c"), 0.6);

  // Calling syncPeers with the same peer IDs (e.g. after nickname / max_members / voice_state update)
  // must NOT close or recreate existing healthy PeerSessions
  await engine.syncPeers("peer-a", ["peer-b", "peer-c"], 2, null);
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.notEqual(pcAB.connectionState, "closed");
  assert.notEqual(pcAC.connectionState, "closed");

  engine.dispose();
});

test("B3: C created at globalGen=4 accepts A's offer/ICE sent with generation=3", async () => {
  setupGlobals(5);
  const sentSignals: Array<{ kind: string; to: string }> = [];
  const engineC = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async (kind, to) => {
      sentSignals.push({ kind, to });
    },
  });

  // C joins at global generation 4
  await engineC.syncPeers("peer-c", ["peer-a"], 4, null);
  assert.equal(FakePeerConnection.instances.length, 1);
  const pcCA = FakePeerConnection.instances[0];

  // A sent Offer and ICE while A was still at generation 3
  await engineC.handleSignal({
    kind: "offer",
    from: "peer-a",
    to: "peer-c",
    generation: 3,
    data: { type: "offer", sdp: "offer-gen3" },
  });
  await engineC.handleSignal({
    kind: "ice",
    from: "peer-a",
    to: "peer-c",
    generation: 3,
    data: { candidate: "candidate:1 1 udp 1 26.1.1.1 5000 typ host" },
  });

  assert.equal(pcCA.remoteDescription?.sdp, "offer-gen3");
  assert.equal(pcCA.addedIceCandidates.length, 1);
  assert.equal(sentSignals.some((s) => s.kind === "answer" && s.to === "peer-a"), true);

  engineC.dispose();
});
