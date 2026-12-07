import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { RoomStateSnapshot, VoiceStatsSnapshot } from "../session/types";

export interface MonitorSample {
  ts: string;
  elapsed_sec: number;
  role: string;
  wss_active: boolean;
  wss_rtt_ms: number | null;
  peer_count: number;
  connection_state: string;
  ice_connection_state: string;
  muted: boolean;
  bytes_sent: number;
  bytes_received: number;
  bytes_sent_delta: number;
  bytes_received_delta: number;
  packets_sent: number;
  packets_lost: number;
  rtc_rtt_ms: number | null;
  candidate_pair: string | null;
  anomalies: string[];
}

export interface MonitorSummary {
  recording: boolean;
  sessionId: string;
  logPath: string | null;
  elapsedSec: number;
  sampleCount: number;
  anomalyCount: number;
  recentAnomalies: Array<{ ts: string; elapsedSec: number; flags: string[] }>;
  minRtcRttMs: number | null;
  maxRtcRttMs: number | null;
  avgRtcRttMs: number | null;
  lastSample: MonitorSample | null;
}

const INITIAL_SUMMARY: MonitorSummary = {
  recording: false,
  sessionId: "",
  logPath: null,
  elapsedSec: 0,
  sampleCount: 0,
  anomalyCount: 0,
  recentAnomalies: [],
  minRtcRttMs: null,
  maxRtcRttMs: null,
  avgRtcRttMs: null,
  lastSample: null,
};

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function useCallMonitor(
  roomState: RoomStateSnapshot,
  stats: VoiceStatsSnapshot,
  muted: boolean,
  stressAudio = false,
) {
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [intervalSec, setIntervalSec] = useState(10);
  const [summary, setSummary] = useState<MonitorSummary>(INITIAL_SUMMARY);

  const latestRef = useRef({ roomState, stats, muted });
  latestRef.current = { roomState, stats, muted };

  const trackerRef = useRef<{
    sessionId: string;
    startedAtMs: number;
    multiPeerSinceMs: number | null;
    prevBytesSent: number;
    prevBytesReceived: number;
    rttSum: number;
    rttCount: number;
    minRtt: number | null;
    maxRtt: number | null;
    sampleCount: number;
    anomalyCount: number;
    recentAnomalies: Array<{ ts: string; elapsedSec: number; flags: string[] }>;
    logPath: string | null;
  }>({
    sessionId: "",
    startedAtMs: 0,
    multiPeerSinceMs: null,
    prevBytesSent: 0,
    prevBytesReceived: 0,
    rttSum: 0,
    rttCount: 0,
    minRtt: null,
    maxRtt: null,
    sampleCount: 0,
    anomalyCount: 0,
    recentAnomalies: [],
    logPath: null,
  });

  const resetTracker = useCallback((channelId: string) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const shortCh = channelId ? channelId.slice(0, 8) : "session";
    const sessionId = `${shortCh}_${stamp}`;
    trackerRef.current = {
      sessionId,
      startedAtMs: Date.now(),
      multiPeerSinceMs: null,
      prevBytesSent: 0,
      prevBytesReceived: 0,
      rttSum: 0,
      rttCount: 0,
      minRtt: null,
      maxRtt: null,
      sampleCount: 0,
      anomalyCount: 0,
      recentAnomalies: [],
      logPath: null,
    };
    setSummary({
      ...INITIAL_SUMMARY,
      recording: true,
      sessionId,
    });
  }, []);

  const recordSample = useCallback(async () => {
    const { roomState: rs, stats: st, muted: isMuted } = latestRef.current;
    const t = trackerRef.current;
    if (!t.sessionId) return;

    const now = new Date();
    const elapsedSec = Math.max(0, Math.round((now.getTime() - t.startedAtMs) / 1000));
    const bytesSentDelta = Math.max(0, st.bytesSent - t.prevBytesSent);
    const bytesReceivedDelta = Math.max(0, st.bytesReceived - t.prevBytesReceived);
    t.prevBytesSent = st.bytesSent;
    t.prevBytesReceived = st.bytesReceived;

    const anomalies: string[] = [];
    if (!rs.active) {
      anomalies.push("WSS_INACTIVE");
    }
    if (rs.peers.length > 1) {
      if (t.multiPeerSinceMs === null) {
        t.multiPeerSinceMs = now.getTime();
      }
      const inGracePeriod = now.getTime() - t.multiPeerSinceMs < 5000;

      if (st.iceConnectionState === "disconnected" || st.iceConnectionState === "failed") {
        anomalies.push(`ICE_${st.iceConnectionState.toUpperCase()}`);
      } else if (st.connectionState !== "connected") {
        const isInitialConnecting =
          st.connectionState === "new" || st.connectionState === "connecting";
        if (!inGracePeriod || !isInitialConnecting) {
          anomalies.push(`RTC_${st.connectionState.toUpperCase()}`);
        }
      } else if (t.sampleCount > 0 && bytesReceivedDelta === 0) {
        anomalies.push("MEDIA_RX_STALLED");
      }
    } else {
      t.multiPeerSinceMs = null;
    }

    const rtcRtt = st.selectedCandidatePair?.currentRoundTripTimeMs ?? null;
    if (rtcRtt !== null) {
      t.rttSum += rtcRtt;
      t.rttCount += 1;
      t.minRtt = t.minRtt === null ? rtcRtt : Math.min(t.minRtt, rtcRtt);
      t.maxRtt = t.maxRtt === null ? rtcRtt : Math.max(t.maxRtt, rtcRtt);
    }

    const pairDesc = st.selectedCandidatePair
      ? `${st.selectedCandidatePair.localCandidateType}(${st.selectedCandidatePair.localAddress}) -> ${st.selectedCandidatePair.remoteCandidateType}(${st.selectedCandidatePair.remoteAddress})`
      : null;

    const sample: MonitorSample = {
      ts: now.toISOString(),
      elapsed_sec: elapsedSec,
      role: rs.role,
      wss_active: rs.active,
      wss_rtt_ms: rs.last_rtt_ms,
      peer_count: rs.peers.length,
      connection_state: st.connectionState,
      ice_connection_state: st.iceConnectionState,
      muted: isMuted,
      bytes_sent: st.bytesSent,
      bytes_received: st.bytesReceived,
      bytes_sent_delta: bytesSentDelta,
      bytes_received_delta: bytesReceivedDelta,
      packets_sent: st.packetsSent,
      packets_lost: st.packetsLost,
      rtc_rtt_ms: rtcRtt,
      candidate_pair: pairDesc,
      anomalies,
      ...(stressAudio && {
        signaling_reconnecting: rs.signaling_reconnecting,
        peer_metrics: st.peerStats.map(peer => ({
          peer_id: peer.peerId, ice_state: peer.iceConnectionState,
          jitter_ms: peer.jitterMs ?? null, packets_lost: peer.packetsLost,
          rtc_rtt_ms: peer.rttMs,
        })),
      }),
    };

    t.sampleCount += 1;
    if (anomalies.length > 0) {
      t.anomalyCount += 1;
      t.recentAnomalies = [
        { ts: now.toTimeString().slice(0, 8), elapsedSec, flags: anomalies },
        ...t.recentAnomalies,
      ].slice(0, 20);
    }

    try {
      const path = await invoke<string>("cmd_append_monitor_log", {
        sessionId: t.sessionId,
        jsonLine: JSON.stringify(sample),
      });
      t.logPath = path;
    } catch {
      // Keep in-memory summary even if disk append fails once
    }

    setSummary({
      recording: true,
      sessionId: t.sessionId,
      logPath: t.logPath,
      elapsedSec,
      sampleCount: t.sampleCount,
      anomalyCount: t.anomalyCount,
      recentAnomalies: t.recentAnomalies,
      minRtcRttMs: t.minRtt,
      maxRtcRttMs: t.maxRtt,
      avgRtcRttMs: t.rttCount > 0 ? Math.round(t.rttSum / t.rttCount) : null,
      lastSample: sample,
    });
  }, [stressAudio]);

  useEffect(() => {
    if (!autoEnabled || !roomState.active) {
      setSummary((prev) => (prev.recording ? { ...prev, recording: false } : prev));
      return;
    }

    resetTracker(roomState.channel_id);
    void recordSample();

    const timer = window.setInterval(() => {
      void recordSample();
    }, intervalSec * 1000);

    return () => {
      window.clearInterval(timer);
      setSummary((prev) => ({ ...prev, recording: false }));
    };
  }, [autoEnabled, roomState.active, roomState.channel_id, intervalSec, resetTracker, recordSample]);

  const buildMarkdownReport = useCallback(() => {
    const last = summary.lastSample;
    return [
      `### 30 分钟通话自动监视报告 (${summary.sessionId || "N/A"})`,
      `- **监视时长**：${formatDuration(summary.elapsedSec)}（采样 ${summary.sampleCount} 次，每 ${intervalSec}s 一次）`,
      `- **异常次数**：${summary.anomalyCount}`,
      `- **WebRTC RTT (min / avg / max)**：${summary.minRtcRttMs ?? "--"} / ${summary.avgRtcRttMs ?? "--"} / ${summary.maxRtcRttMs ?? "--"} ms`,
      `- **累计收发**：发送 ${last?.bytes_sent ?? 0} B / 接收 ${last?.bytes_received ?? 0} B / 丢包 ${last?.packets_lost ?? 0}`,
      `- **最近候选路径**：${last?.candidate_pair ?? "N/A"}`,
      `- **JSONL 原始日志**：\`${summary.logPath ?? "未落盘"}\``,
      summary.recentAnomalies.length > 0
        ? `- **最近异常记录**：\n${summary.recentAnomalies
            .map((a) => `  - [${a.ts} @ ${formatDuration(a.elapsedSec)}] ${a.flags.join(", ")}`)
            .join("\n")}`
        : "- **异常记录**：全程无异常",
    ].join("\n");
  }, [summary, intervalSec]);

  return {
    autoEnabled,
    setAutoEnabled,
    intervalSec,
    setIntervalSec,
    summary,
    formatDuration,
    buildMarkdownReport,
  };
}
