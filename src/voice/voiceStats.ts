import type { PeerVoiceStats, VoiceStatsSnapshot } from "../session/types.ts";
import { PeerSession } from "./peerSession.ts";
export async function collectVoiceStats(
  sessions: ReadonlyMap<string, PeerSession>,
  onStats: (stats: VoiceStatsSnapshot) => void,
): Promise<VoiceStatsSnapshot> {
  const empty: VoiceStatsSnapshot = {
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

  if (sessions.size === 0) {
    onStats(empty);
    return empty;
  }

  const peerStats: PeerVoiceStats[] = [];
  let bytesSent = 0;
  let bytesReceived = 0;
  let packetsSent = 0;
  let packetsLost = 0;
  const jitterValues: number[] = [];
  const localCandidates: string[] = [];
  const remoteCandidates: string[] = [];

  for (const session of sessions.values()) {
    const ps = await session.collectStats();
    if (sessions.get(ps.peerId) !== session) continue;
    peerStats.push(ps);
    bytesSent += ps.bytesSent;
    bytesReceived += ps.bytesReceived;
    packetsSent += ps.packetsSent;
    packetsLost += ps.packetsLost;
    if (ps.jitterBufferDelayMs !== null) {
      jitterValues.push(ps.jitterBufferDelayMs);
    }
    localCandidates.push(...session.localCandidates);
    remoteCandidates.push(...session.remoteCandidates);
  }

  const primary = peerStats[0];
  const firstSession = primary && sessions.get(primary.peerId);
  if (!firstSession) {
    onStats(empty);
    return empty;
  }
  const allConnected = peerStats.every(
    (p) => p.iceConnectionState === "connected" || p.iceConnectionState === "completed",
  );
  const anyFailed = peerStats.some((p) => p.iceConnectionState === "failed");

  const avgJitter =
    jitterValues.length > 0
      ? Math.round((jitterValues.reduce((a, b) => a + b, 0) / jitterValues.length) * 10) / 10
      : null;

  const snapshot: VoiceStatsSnapshot = {
    connectionState: allConnected ? "connected" : anyFailed ? "failed" : primary.connectionState,
    iceConnectionState: allConnected
      ? "connected"
      : anyFailed
        ? "failed"
        : primary.iceConnectionState,
    iceGatheringState: firstSession.pc.iceGatheringState,
    signalingState: firstSession.pc.signalingState,
    selectedCandidatePair: primary.selectedCandidatePair,
    bytesSent,
    bytesReceived,
    packetsSent,
    packetsLost,
    jitterBufferDelayMs: avgJitter,
    localCandidates: localCandidates.slice(-20),
    remoteCandidates: remoteCandidates.slice(-20),
    peerStats,
  };

  onStats(snapshot);
  return snapshot;
}
