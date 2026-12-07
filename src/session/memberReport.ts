import { translate, type AppLanguage } from "../i18n/translate.ts";
import type { MemberReportMetrics, VoiceStatsSnapshot } from "./types";

const iceStates = ["idle", "new", "checking", "connected", "completed", "disconnected", "failed", "closed"];
const pathStates = ["idle", "connecting", "verified_radmin", "unverified", "network_changed"];

export function sanitizeMetrics(m: MemberReportMetrics): MemberReportMetrics {
  const finite = (n: number | null) => typeof n === "number" && Number.isFinite(n);
  return {
    rtt_ms: finite(m.rtt_ms) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(m.rtt_ms!))) : null,
    packet_loss_pct: finite(m.packet_loss_pct) ? Math.min(100, Math.max(0, m.packet_loss_pct!)) : null,
    jitter_ms: finite(m.jitter_ms) ? Math.max(0, m.jitter_ms!) : null,
    ice_state: iceStates.includes(m.ice_state) ? m.ice_state : "unknown",
    media_path_status: pathStates.includes(m.media_path_status) ? m.media_path_status : "unknown",
  };
}

export function reportMetrics(stats: VoiceStatsSnapshot, rtt: number | null, path: string): MemberReportMetrics {
  let received = 0;
  let lost = 0;
  const jitters: number[] = [];
  for (const peer of stats.peerStats) {
    if (peer.packetsReceived != null) {
      received += peer.packetsReceived;
      lost += Math.max(0, peer.packetsLost);
    }
    if (peer.jitterMs != null) jitters.push(peer.jitterMs);
  }
  return sanitizeMetrics({ rtt_ms: rtt, packet_loss_pct: received + lost > 0 ? 100 * lost / (received + lost) : null,
    jitter_ms: jitters.length ? Math.max(...jitters) : null, ice_state: stats.iceConnectionState, media_path_status: path });
}

export function metricSummary(m: MemberReportMetrics, language: AppLanguage = "en") {
  const value = (n: number | null, unit: string) => n == null ? "—" : `${Number(n.toFixed(2))}${unit}`;
  return translate(language, "reportMetrics", {
    rtt: value(m.rtt_ms, " ms"), loss: value(m.packet_loss_pct, "%"), jitter: value(m.jitter_ms, " ms"),
    ice: m.ice_state, path: m.media_path_status,
  });
}
