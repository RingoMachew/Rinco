import type { PeerVoiceStats, SelectedCandidatePairStats } from "../session/types.ts";


export async function collectPeerStats(pc: RTCPeerConnection, peerId: string): Promise<PeerVoiceStats> {
  const report = await pc.getStats();
  const localMap = new Map<string, Record<string, unknown>>();
  const remoteMap = new Map<string, Record<string, unknown>>();
  const pairMap = new Map<string, Record<string, unknown>>();
  let selectedPairId: string | null = null;
  let bytesSent = 0;
  let bytesReceived = 0;
  let packetsSent = 0;
  let packetsLost = 0;
  let packetsReceived: number | null = null;
  let jitterMs: number | null = null;
  let jitterBufferDelaySec = 0;
  let jitterBufferEmittedCount = 0;

  report.forEach((stat) => {
    const raw = stat as unknown as Record<string, unknown>;
    if (stat.type === "local-candidate") {
      localMap.set(stat.id, raw);
    } else if (stat.type === "remote-candidate") {
      remoteMap.set(stat.id, raw);
    } else if (stat.type === "candidate-pair") {
      pairMap.set(stat.id, raw);
    } else if (stat.type === "transport" && typeof raw.selectedCandidatePairId === "string") {
      selectedPairId = raw.selectedCandidatePairId;
    } else if (stat.type === "outbound-rtp" && raw.kind === "audio") {
      bytesSent += Number(raw.bytesSent ?? 0);
      packetsSent += Number(raw.packetsSent ?? 0);
    } else if (stat.type === "inbound-rtp" && raw.kind === "audio") {
      bytesReceived += Number(raw.bytesReceived ?? 0);
      if (typeof raw.packetsReceived === "number") packetsReceived = (packetsReceived ?? 0) + raw.packetsReceived;
      if (typeof raw.jitter === "number") jitterMs = Math.max(jitterMs ?? 0, raw.jitter * 1000);
      packetsLost += Number(raw.packetsLost ?? 0);
      if (typeof raw.jitterBufferDelay === "number") {
        jitterBufferDelaySec += raw.jitterBufferDelay;
      }
      if (typeof raw.jitterBufferEmittedCount === "number") {
        jitterBufferEmittedCount += raw.jitterBufferEmittedCount;
      }
    }
  });

  const jitterBufferDelayMs =
    jitterBufferEmittedCount > 0
      ? Math.round((jitterBufferDelaySec / jitterBufferEmittedCount) * 10000) / 10
      : null;

  if (!selectedPairId) {
    for (const [id, pair] of pairMap.entries()) {
      if (pair.nominated && pair.state === "succeeded") {
        selectedPairId = id;
        break;
      }
    }
  }

  let selectedCandidatePair: SelectedCandidatePairStats | null = null;
  if (selectedPairId && pairMap.has(selectedPairId)) {
    const pair = pairMap.get(selectedPairId)!;
    const local = localMap.get(String(pair.localCandidateId ?? "")) ?? {};
    const remote = remoteMap.get(String(pair.remoteCandidateId ?? "")) ?? {};
    selectedCandidatePair = {
      id: selectedPairId,
      state: String(pair.state ?? "unknown"),
      nominated: Boolean(pair.nominated),
      localCandidateType: String(local.candidateType ?? "?"),
      localProtocol: String(local.protocol ?? "?"),
      localAddress: `${String(local.address ?? local.ip ?? "?")}:${String(local.port ?? "?")}`,
      remoteCandidateType: String(remote.candidateType ?? "?"),
      remoteProtocol: String(remote.protocol ?? "?"),
      remoteAddress: `${String(remote.address ?? remote.ip ?? "?")}:${String(remote.port ?? "?")}`,
      currentRoundTripTimeMs:
        typeof pair.currentRoundTripTime === "number"
          ? Math.round(pair.currentRoundTripTime * 1000)
          : null,
    };
  }

  return {
    peerId,
    connectionState: pc.connectionState,
    iceConnectionState: pc.iceConnectionState,
    rttMs: selectedCandidatePair?.currentRoundTripTimeMs ?? null,
    jitterBufferDelayMs,
    jitterMs,
    packetsReceived,
    bytesSent,
    bytesReceived,
    packetsSent,
    packetsLost,
    selectedCandidatePair,
  };
}
