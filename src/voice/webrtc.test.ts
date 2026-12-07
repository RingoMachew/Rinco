import assert from "node:assert/strict";
import test from "node:test";
import { MembershipSounds, soundEffectsAudible } from "./soundEffects.ts";
import { speakingUntil } from "./speaking.ts";
import type { RoomStateSnapshot, VoiceStatsSnapshot } from "../session/types.ts";
import { evaluateMediaPath } from "./mediaPath.ts";
import { mungeOpusLowLatencySdp, VoiceEngine } from "./webrtc.ts";
import { SharePlayback } from "./sharePlayback.ts";

class FakeTrack {
  id = "track-1";
  label = "Fake Mic";
  readyState: MediaStreamTrackState = "live";
  enabled = true;
  onended: (() => void) | null = null;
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

  senders: {track: MediaStreamTrack | null; stream: MediaStream}[] = [];
  addTrack(track: MediaStreamTrack, stream: MediaStream) {
    const sender = { track: track as MediaStreamTrack | null, stream,
      async replaceTrack(next: MediaStreamTrack | null) { this.track = next; } };
    this.senders.push(sender);
    return sender as unknown as RTCRtpSender;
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

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: "answer",
      sdp: "v=0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=20\r\na=sendrecv",
    };
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit) {
    if (desc) {
      this.localDescription = desc;
      if (desc.type === "offer") {
        this.signalingState = "have-local-offer";
      } else if (desc.type === "answer") {
        this.signalingState = "stable";
      }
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

test("mungeOpusLowLatencySdp injects low-latency params idempotently and preserves CRLF", () => {
  const sdp = [
    "v=0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
    "a=rtpmap:111 opus/48000/2",
    "a=fmtp:111 minptime=20;useinbandfec=0;maxaveragebitrate=64000",
    "a=rtpmap:0 PCMU/8000",
  ].join("\r\n");

  assert.equal(mungeOpusLowLatencySdp(sdp, false), sdp);

  const once = mungeOpusLowLatencySdp(sdp, true);
  assert.ok(once.includes("\r\n"));
  assert.ok(
    once.includes("a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=64000;stereo=0"),
  );
  assert.ok(once.includes("a=rtpmap:0 PCMU/8000"));

  const twice = mungeOpusLowLatencySdp(once, true);
  assert.equal(twice, once);

  const noFmtpSdp = "v=0\r\na=rtpmap:111 opus/48000/2\r\na=sendrecv";
  const inserted = mungeOpusLowLatencySdp(noFmtpSdp, true);
  assert.equal(
    inserted,
    "v=0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1;stereo=0\r\na=sendrecv",
  );
});

test("mic unplug (rawTrack.onended) forces mute and fires onInputDeviceLost", async () => {
  const { fakeTrack } = setupGlobals(5);
  let inputLost = false;
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    onInputDeviceLost: (lost) => {
      inputLost = lost;
    },
  });

  await engine.ensureMicrophone("mic-usb");
  engine.setMuted(false);
  assert.equal(engine.isMuted(), false);
  assert.equal(inputLost, false);

  fakeTrack.onended?.();
  assert.equal(engine.isMuted(), true);
  assert.equal(inputLost, true);

  engine.dispose();
});

test("output device unplug pauses playback until user explicitly resolves", async () => {
  setupGlobals(5);
  const createdAudios: Array<{
    autoplay: boolean;
    muted: boolean;
    volume: number;
    sinkIds: string[];
    setSinkId: (id: string) => Promise<void>;
    play: () => Promise<void>;
    pause: () => void;
  }> = [];
  (globalThis as Record<string, unknown>).document = {
    createElement: (_tag: string) => {
      const audio = {
        autoplay: false,
        muted: false,
        volume: 1.0,
        sinkIds: [] as string[],
        setSinkId: async (id: string) => {
          audio.sinkIds.push(id);
        },
        play: async () => {},
        pause: () => {},
      };
      createdAudios.push(audio);
      return audio;
    },
  };

  let outputLost = false;
  let lostId: string | undefined;
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async () => {},
    onOutputDeviceLost: (lost, id) => {
      outputLost = lost;
      lostId = id;
    },
  });

  try {
    await engine.connectPeer("host-1", "peer-2", 1, null);
    await engine.setOutputDevice("headset-1");
    assert.equal(engine.getEffectiveOutputGain(1.0), 1.0);

    engine.handleDevicesChanged([
      { kind: "audioinput", deviceId: "mic-1", label: "Mic", groupId: "g1" } as MediaDeviceInfo,
      { kind: "audiooutput", deviceId: "speaker-1", label: "Built-in Speaker", groupId: "g2" } as MediaDeviceInfo,
    ]);

    assert.equal(outputLost, true);
    assert.equal(lostId, "headset-1");
    assert.equal(engine.isOutputPausedByDeviceLoss(), true);
    assert.equal(engine.getEffectiveOutputGain(1.0), 0);
    assert.equal(createdAudios[0].volume, 0);

    // Resolving back to System Default Speaker (null) must call setSinkId("") and restore volume = 1.0
    await engine.resolveOutputDeviceLoss(null);
    assert.equal(outputLost, false);
    assert.equal(engine.isOutputPausedByDeviceLoss(), false);
    assert.equal(engine.getEffectiveOutputGain(1.0), 1.0);
    assert.equal(createdAudios[0].sinkIds.at(-1), "");
    assert.equal(createdAudios[0].volume, 1.0);
  } finally {
    engine.dispose();
    delete (globalThis as Record<string, unknown>).document;
  }
});

test("answer path applies Opus low-latency SDP munge via single createAnswer + setLocalDescription", async () => {
  setupGlobals(5);
  const sentSignals: Array<{ kind: string; data: unknown }> = [];
  const engine = new VoiceEngine({
    onLog: () => {},
    onStats: () => {},
    sendSignalOverride: async (kind, _to, _generation, data) => {
      sentSignals.push({ kind, data });
    },
  });

  await engine.connectPeer("host-1", "peer-2", 1, null);
  await engine.handleSignal({
    kind: "offer",
    from: "peer-2",
    to: "host-1",
    channel_id: "c1",
    generation: 1,
    data: {
      type: "offer",
      sdp: "v=0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=20\r\na=sendrecv",
    },
  });

  const answerSignal = sentSignals.find((s) => s.kind === "answer");
  assert.ok(answerSignal, "expected answer signal to be sent");
  const answerDesc = answerSignal.data as RTCSessionDescriptionInit;
  assert.equal(answerDesc.type, "answer");
  assert.ok(
    answerDesc.sdp?.includes("minptime=10;useinbandfec=1;stereo=0"),
    `expected munged low-latency opus fmtp in answer SDP, got: ${answerDesc.sdp}`,
  );
  assert.equal(FakePeerConnection.instances[0].signalingState, "stable");

  engine.dispose();
});

test("evaluateMediaPath classifies idle, connecting, verified_radmin, unverified, and network_changed", () => {
  const baseRoom: RoomStateSnapshot = {
    active: false,
    role: "idle",
    channel_id: "",
    host_instance_id: "",
    local_peer_id: "host-1",
    mode: "ephemeral",
    generation: 1,
    max_members: 10,
    password_protected: false,
    invite_code: null,
    fingerprint: null,
    listen_addr: null,
    peers: [],
    mesh_warnings: [],
    last_rtt_ms: null,
  };
  const emptyStats: VoiceStatsSnapshot = {
    connectionState: "idle",
    iceConnectionState: "idle",
    iceGatheringState: "idle",
    signalingState: "idle",
    selectedCandidatePair: null,
    bytesSent: 0,
    bytesReceived: 0,
    packetsSent: 0,
    packetsLost: 0,
    jitterBufferDelayMs: null,
    localCandidates: [],
    remoteCandidates: [],
    peerStats: [],
  };
  const adapters = [
    {
      name: "Radmin VPN",
      description: "Famatech Radmin VPN",
      ip: "26.10.0.1",
      prefix_len: 8,
      is_radmin: true,
      is_loopback: false,
      is_up: true,
    },
  ];
  const okNet = { ok: true, kind: "online", reason: "" };

  assert.equal(evaluateMediaPath(baseRoom, emptyStats, adapters, okNet).status, "idle");

  const activeRoom = { ...baseRoom, active: true };
  const connectingStats: VoiceStatsSnapshot = {
    ...emptyStats,
    peerStats: [
      {
        peerId: "peer-2",
        connectionState: "connecting",
        iceConnectionState: "checking",
        rttMs: null,
        jitterBufferDelayMs: null,
        bytesSent: 0,
        bytesReceived: 0,
        packetsSent: 0,
        packetsLost: 0,
        selectedCandidatePair: null,
      },
    ],
  };
  assert.equal(evaluateMediaPath(activeRoom, connectingStats, adapters, okNet).status, "connecting");

  const radminStats: VoiceStatsSnapshot = {
    ...emptyStats,
    peerStats: [
      {
        peerId: "peer-2",
        connectionState: "connected",
        iceConnectionState: "connected",
        rttMs: 22,
        jitterBufferDelayMs: 12,
        bytesSent: 1000,
        bytesReceived: 1000,
        packetsSent: 50,
        packetsLost: 0,
        selectedCandidatePair: {
          id: "pair-1",
          state: "succeeded",
          nominated: true,
          localCandidateType: "host",
          localProtocol: "udp",
          localAddress: "26.10.0.1:50000",
          remoteCandidateType: "host",
          remoteProtocol: "udp",
          remoteAddress: "26.200.5.9:50001",
          currentRoundTripTimeMs: 22,
        },
      },
    ],
  };

  const verifiedRes = evaluateMediaPath(activeRoom, radminStats, adapters, okNet);
  const lanPeer = { ...radminStats.peerStats[0], peerId: "lan",
    selectedCandidatePair: { ...radminStats.peerStats[0].selectedCandidatePair!, localAddress: "192.168.1.1:50000" } };
  assert.equal(evaluateMediaPath(activeRoom, { ...radminStats, peerStats: [...radminStats.peerStats, lanPeer] },
    adapters, okNet).status, "unverified");
  assert.equal(evaluateMediaPath(activeRoom, radminStats, adapters.map(a => ({...a, is_up: false})),
    okNet).status, "unverified");
  const pending = { ...connectingStats.peerStats[0], peerId: "waiting" };
  assert.equal(evaluateMediaPath(activeRoom, { ...radminStats, peerStats: [lanPeer, pending] },
    adapters, okNet).status, "unverified");
  assert.equal(evaluateMediaPath(activeRoom, { ...radminStats, peerStats: [...radminStats.peerStats, pending] },
    adapters, okNet).status, "connecting");
  const alternative = evaluateMediaPath(activeRoom, radminStats,
    adapters.map(a => ({ ...a, is_radmin: false, vpn_name: "ZeroTier" })), okNet);
  assert.equal(alternative.label, "ZeroTier Verified");
  assert.equal(alternative.status, "verified_radmin");
  assert.equal(verifiedRes.status, "verified_radmin");
  assert.ok(verifiedRes.detail.includes("26.10.0.1:50000 -> 26.200.5.9:50001"));

  assert.equal(
    evaluateMediaPath(activeRoom, radminStats, adapters, {
      ok: false,
      kind: "radmin_down",
      reason: "Radmin 网卡下线",
    }).status,
    "network_changed",
  );

  const mdnsStats: VoiceStatsSnapshot = {
    ...radminStats,
    peerStats: [
      {
        ...radminStats.peerStats[0],
        selectedCandidatePair: {
          ...radminStats.peerStats[0].selectedCandidatePair!,
          localAddress: "abc.local:50000",
          remoteAddress: "192.168.1.50:50001",
        },
      },
    ],
  };
  const mdnsRes = evaluateMediaPath(activeRoom, mdnsStats, adapters, okNet);
  assert.equal(mdnsRes.status, "unverified");
  assert.ok(mdnsRes.detail.includes("mDNS"));
  assert.ok(mdnsRes.detail.includes("abc.local:50000 -> 192.168.1.50:50001"));

  const lanStats: VoiceStatsSnapshot = {
    ...radminStats,
    peerStats: [
      {
        ...radminStats.peerStats[0],
        selectedCandidatePair: {
          ...radminStats.peerStats[0].selectedCandidatePair!,
          localAddress: "192.168.1.10:50000",
          remoteAddress: "192.168.1.50:50001",
        },
      },
    ],
  };
  const lanRes = evaluateMediaPath(activeRoom, lanStats, adapters, okNet);
  assert.equal(lanRes.status, "unverified");
  assert.ok(lanRes.detail.includes("未命中本机 Radmin 网卡"));
  assert.ok(lanRes.detail.includes("192.168.1.10:50000 -> 192.168.1.50:50001"));
});

async function recoveryFixture(t: import("node:test").TestContext) {
  const { getGumCalls } = setupGlobals(0);
  const engine = new VoiceEngine({ onStats() {}, onLog() {}, sendSignalOverride: async () => {} });
  await engine.syncPeers("self", ["b", "c"], 1, null);
  t.after(() => engine.dispose());
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const [b, c] = FakePeerConnection.instances;
  c.iceConnectionState = "connected";
  c.oniceconnectionstatechange?.();
  b.iceConnectionState = "disconnected";
  b.oniceconnectionstatechange?.();
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { engine, b, c, advance, getGumCalls };
}

test("new peers get an eight-second connection deadline and connected peers cancel it", async t => {
  setupGlobals(0);
  const engine = new VoiceEngine({ onStats() {}, onLog() {}, sendSignalOverride: async () => {} });
  t.after(() => engine.dispose());
  await engine.ensureMicrophone(null);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  await engine.syncPeers("self", ["stalled", "healthy"], 1, null);
  const [stalled, healthy] = FakePeerConnection.instances;
  healthy.iceConnectionState = "completed";
  healthy.oniceconnectionstatechange?.();
  t.mock.timers.tick(7999);
  assert.equal(stalled.createOfferOptions.length, 0);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(stalled.createOfferOptions, [{ iceRestart: true }]);
  assert.equal(healthy.createOfferOptions.length, 0);
});

test("speaking ring follows the threshold, release delay and immediate mute", () => {
  assert.equal(speakingUntil(0, 0.06, false, 10), 0);
  const deadline = speakingUntil(0, 0.061, false, 10);
  assert.equal(deadline, 210);
  assert.equal(speakingUntil(deadline, 0, false, 209), deadline);
  assert.equal(speakingUntil(deadline, 0, false, 210), 0);
  assert.equal(speakingUntil(deadline, 1, true, 11), 0);
});

test("membership sounds skip initial rosters, coalesce changes and consume muted events", () => {
  const tracker = new MembershipSounds();
  const room = ids => ({ active: true, channel_id: "ch", host_instance_id: "host", local_peer_id: "me",
    peers: ids.map(peer_id => ({ peer_id })) });
  const roster = ["me", ...Array.from({ length: 9 }, (_, i) => String(i))];
  assert.deepEqual(tracker.update(room([]), true), ["self_join"]);
  assert.deepEqual(tracker.update(room(roster), true), []);
  assert.deepEqual(tracker.update(room(["me"]), true), ["peer_leave"]);
  assert.deepEqual(tracker.update(room(roster), true), ["peer_join"]);
  for (const flags of [[false, false, false], [true, true, false], [true, false, true]]) {
    const audible = soundEffectsAudible(...flags);
    assert.equal(audible, false);
    assert.deepEqual(tracker.update(room(["me"]), audible), []);
    assert.deepEqual(tracker.update(room(roster), audible), []);
    assert.deepEqual(tracker.update(room(roster), true), []);
  }
  assert.deepEqual(tracker.update({ ...room([]), active: false }, true), []);
  assert.deepEqual(tracker.update(room(roster), true), ["self_join"]);
});

test("disconnected ICE restarts after four seconds and cancels recovery on connection", async t => {
  const { b, advance } = await recoveryFixture(t);
  await advance(3999);
  assert.equal(b.createOfferOptions.length, 0);
  await advance(1);
  assert.deepEqual(b.createOfferOptions, [{ iceRestart: true }]);
  b.iceConnectionState = "completed";
  b.oniceconnectionstatechange?.();
  await advance(20000);
  assert.equal(FakePeerConnection.instances.length, 2);
});

test("exhausted ICE recovery rebuilds only the unhealthy peer with the existing microphone", async t => {
  const { b, c, advance, getGumCalls } = await recoveryFixture(t);
  await advance(4000);
  await b.setRemoteDescription({ type: "answer" });
  await advance(4000);
  assert.equal(b.createOfferOptions.length, 2);
  await advance(4000);
  assert.equal(b.connectionState, "closed");
  assert.equal(FakePeerConnection.instances.length, 3);
  assert.equal(c.iceConnectionState, "connected");
  assert.notEqual(c.connectionState, "closed");
  assert.equal(c.createOfferOptions.length, 0);
  assert.equal(getGumCalls(), 1);
});

test("manual recovery restores an exhausted peer rebuild budget", async t => {
  const { engine, c, advance } = await recoveryFixture(t);
  for (let i = 0; i < 30; i++) await advance(4000);
  assert.equal(FakePeerConnection.instances.length, 5);
  const exhausted = FakePeerConnection.instances[4];
  await engine.recoverUnhealthyPeers(true);
  assert.equal(exhausted.connectionState, "closed");
  assert.equal(FakePeerConnection.instances.length, 6);
  assert.notEqual(c.connectionState, "closed");
});

test("signaling outage keeps sessions and a new local identity consumes its early offer", async t => {
  const { engine, b, c, advance } = await recoveryFixture(t);
  engine.setSignalingReconnecting(true);
  await advance(20000);
  assert.equal(b.createOfferOptions.length, 0);
  assert.equal(FakePeerConnection.instances.length, 2);
  assert.notEqual(c.connectionState, "closed");
  await engine.handleSignal({ from: "b", to: "new-self", kind: "offer", generation: 1,
    data: { type: "offer", sdp: "fresh" } });
  assert.equal(b.remoteDescription, null);
  engine.setSignalingReconnecting(false);
  await engine.syncPeers("new-self", ["b", "c"], 0, null);
  assert.equal(FakePeerConnection.instances.length, 4);
  assert.equal(FakePeerConnection.instances[2].remoteDescription?.sdp, "fresh");
  assert.equal(b.connectionState, "closed");
  assert.equal(c.connectionState, "closed");
});

test("dual audio SDP scopes reused Opus payload IDs and preserves voice preferences and video", () => {
  const voice = "m=audio 9 RTP/AVP 111\r\na=rtpmap:111 opus/48000/2\r\n";
  const video = "m=video 9 RTP/AVP 111\r\na=rtpmap:111 VP8/90000\r\na=fmtp:111 stereo=0\r\n";
  const share = voice + "a=fmtp:111 stereo=0;maxaveragebitrate=32000\r\n";
  for (const lowLatency of [false,true]) {
    const result = mungeOpusLowLatencySdp(voice + video + share, lowLatency);
    const [first, middle, second] = result.split(/(?=^m=)/m);
    if (lowLatency) assert.match(first,/minptime=10;useinbandfec=1;stereo=0/);
    else assert.equal(first,voice);
    assert.equal(middle,video);
    for (const parameter of ["stereo=1","sprop-stereo=1","maxaveragebitrate=128000","useinbandfec=1"])
      assert.ok(second.includes(parameter));
    assert.ok(!second.includes("stereo=0"));
    assert.equal(mungeOpusLowLatencySdp(result,lowLatency),result);
  }
});

test("sharing adds one sender per capable peer and replaces only its track across joins and stops", async t => {
  const {fakeTrack} = setupGlobals(0);
  const engine = new VoiceEngine({onStats(){},onLog(){}});
  t.after(() => engine.dispose());
  engine.setShareMembers(["b","c"],[]);
  await engine.syncPeers("a",["b","legacy"],1,null);
  const [b,legacy] = FakePeerConnection.instances;
  b.connectionState = "connected";
  const micSender = b.senders[0];
  const track = () => Object.assign(new FakeTrack(), {kind:"audio"});
  const first = track(), second = track();
  await engine.setSharedAudioTrack(first);
  assert.equal(b.senders[1].track,first);
  assert.notEqual(b.senders[1].stream,micSender.stream);
  assert.equal(legacy.senders.length,1);
  await engine.syncPeers("a",["b","legacy","c"],2,null);
  const c = FakePeerConnection.instances[2];
  assert.equal(c.senders[1].track, first);
  await engine.setSharedAudioTrack(second);
  assert.equal(first.readyState,"ended");
  assert.equal(b.senders.length,2);
  assert.equal(c.senders[1].track,second);
  await engine.setSharedAudioTrack(null);
  assert.equal(second.readyState,"ended");
  assert.equal(c.senders[1].track,null);
  assert.equal(b.senders[1].track,null);
  assert.equal(b.senders[0], micSender);
  assert.equal(micSender.track, fakeTrack);
  assert.equal(fakeTrack.readyState,"live");
  assert.equal(b.connectionState,"connected");
  assert.equal(FakePeerConnection.instances.length,3);
});

test("glare reuses a remote share transceiver and routes a third audio MID to shared playback", async t => {
  const {fakeTrack} = setupGlobals(0);
  globalThis.document = {createElement: () => ({pause(){}, remove(){}})};
  t.after(() => { delete globalThis.document; });
  let received;
  t.mock.method(SharePlayback.prototype,"attach",async track => { received = track; });
  const engine = new VoiceEngine({onLog(){}, onStats(){}});
  t.after(() => engine.dispose());
  await engine.syncPeers("a",["b"],1,null);
  const [pc] = FakePeerConnection.instances;
  const local = Object.assign(new FakeTrack(),{kind:"audio"});
  const remote = Object.assign(new FakeTrack(),{kind:"audio"});
  const receiver = {track:remote};
  const reserved = {mid:"music",sender:{track:null, async replaceTrack(track){this.track = track;}},receiver,direction:"recvonly"};
  pc.getTransceivers = () => [{mid:"mic",sender:pc.senders[0],receiver},reserved];
  const sdp = ["mic","music","collision"].map(mid =>
    "m=audio 9 RTP/AVP 111\r\na=mid:" + mid + "\r\na=rtpmap:111 opus/48000/2\r\n").join("");
  pc.remoteDescription = {type:"offer",sdp};
  await engine.setSharedAudioTrack(local);
  assert.equal(reserved.sender.track,local);
  assert.equal(reserved.direction,"sendrecv");
  assert.equal(pc.senders.length,1);
  assert.equal(pc.senders[0].track,fakeTrack);
  await pc.ontrack({transceiver:{mid:"collision"},track:remote});
  assert.equal(received,remote);
  for (const enabled of [true,false]) {
    const [mic,...shared] = mungeOpusLowLatencySdp(sdp,enabled).split(/(?=^m=)/m);
    assert.equal(mic.includes("stereo=0"),enabled);
    assert.equal(shared.length,2);
    for (const section of shared) assert.match(section,/stereo=1;sprop-stereo=1;maxaveragebitrate=128000/);
  }
});

test("sender failure is isolated unless every capable peer fails", async t => {
  setupGlobals(0);
  const warnings = [];
  const engine = new VoiceEngine({onStats(){},onLog(level,_,message){if (level === "warn") warnings.push(message);}});
  t.after(() => engine.dispose());
  engine.setShareMembers(["b","c"],[]);
  await engine.syncPeers("a",["b","c","legacy"],1,null);
  const [bad,good,legacy] = FakePeerConnection.instances;
  const fail = () => {throw new Error("sender unavailable");};
  bad.addTrack = fail;
  const track = Object.assign(new FakeTrack(),{kind:"audio"});
  await engine.setSharedAudioTrack(track);
  assert.equal(good.senders[1].track,track);
  assert.equal(legacy.senders.length,1);
  assert.ok(warnings.some(message => message.includes("[b]")));
  good.senders[1].replaceTrack = fail;
  await assert.rejects(engine.setSharedAudioTrack(track),/invalid_share_request/);
  assert.ok(warnings.some(message => message.includes("[c]")));
});
