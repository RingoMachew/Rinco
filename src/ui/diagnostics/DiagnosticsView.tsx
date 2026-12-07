import { metricSummary } from "../../session/memberReport";
import { useMemo, useState } from "react";
import type {
  LogEvent,
  MemberReportEvent,
  RoomStateSnapshot,
  VoiceStatsSnapshot,
} from "../../session/types";
import type { MonitorSummary } from "../../voice/useCallMonitor";
import type { IceRestartFeedback } from "../../voice/webrtc";
import { IconCheck, IconDownload, IconRefresh } from "../Icons";

type InspectorTab = "logs" | "anomalies" | "candidates" | "reports";

interface DiagnosticsViewProps {
  onBackToRoom: () => void;
  reports: MemberReportEvent[];
  openReports: boolean;
  shortcutToggleCount: number;
  roomState: RoomStateSnapshot;
  stats: VoiceStatsSnapshot;
  logs: LogEvent[];
  loggingEnabled: boolean;
  onSetLoggingEnabled: (v: boolean) => void;
  onClearLogs: () => void;
  monitorEnabled: boolean;
  onSetMonitorEnabled: (v: boolean) => void;
  monitorIntervalSec: number;
  onSetMonitorIntervalSec: (sec: number) => void;
  monitorSummary: MonitorSummary;
  formatDuration: (sec: number) => string;
  buildMarkdownReport: () => string;
  iceRestartState: IceRestartFeedback;
  onRestartIce: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  return (
    <button type="button" aria-label={label} className="shrink-0 rounded px-2 py-1 text-[11px] text-fg-secondary hover:bg-highest"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setFeedback("Copied");
        } catch {
          setFeedback("Copy failed");
        }
      }}
      onBlur={() => setFeedback("")}>
      {feedback || label}
    </button>
  );
}

export function DiagnosticsView({
  onBackToRoom,
  reports, openReports,
  shortcutToggleCount,
  roomState,
  stats,
  logs,
  loggingEnabled,
  onSetLoggingEnabled,
  onClearLogs,
  monitorEnabled,
  onSetMonitorEnabled,
  monitorIntervalSec,
  onSetMonitorIntervalSec,
  monitorSummary,
  formatDuration,
  buildMarkdownReport,
  iceRestartState,
  onRestartIce,
}: DiagnosticsViewProps) {
  const [tab, setTab] = useState<InspectorTab>(openReports ? "reports" : "logs");
  const [levelFilter, setLevelFilter] = useState<"all" | "warn" | "error">("all");
  const [exported, setExported] = useState(false);

  const peerNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of roomState.peers) {
      m.set(p.peer_id, p.nickname || p.peer_id.slice(0, 8));
    }
    return m;
  }, [roomState.peers]);

  const filteredLogs = useMemo(() => {
    if (levelFilter === "all") return logs;
    return logs.filter((l) => l.level === levelFilter);
  }, [logs, levelFilter]);

  const primaryRtt =
    stats.selectedCandidatePair?.currentRoundTripTimeMs ?? roomState.last_rtt_ms;

  const lossPct =
    stats.packetsSent > 0
      ? ((stats.packetsLost / Math.max(1, stats.packetsSent + stats.packetsLost)) * 100).toFixed(2)
      : "0.00";

  const handleExport = async () => {
    const md = buildMarkdownReport();
    await navigator.clipboard.writeText(md);
    setExported(true);
    window.setTimeout(() => setExported(false), 1800);
  };

  return (
    <div className="h-full flex flex-col min-h-0">
      <header className="h-14 shrink-0 px-5 border-b border-border-subtle bg-base flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-[15px] font-semibold text-fg truncate">
            Monitoring &amp; Diagnostics
          </h1>
          <span
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums ${
              monitorSummary.recording
                ? "bg-online-subtle text-online-text"
                : "bg-elevated text-fg-muted border border-border-subtle"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                monitorSummary.recording ? "bg-online animate-pulse" : "bg-fg-muted"
              }`}
            />
            {monitorSummary.recording
              ? `Recording · ${formatDuration(monitorSummary.elapsedSec)}`
              : "Idle"}
          </span>
          <span className="hidden md:inline-flex items-center px-2 py-0.5 rounded-full bg-elevated border border-border-subtle text-[11px] font-mono text-fg-secondary">
            WSS: {roomState.active ? "Connected" : "Idle"} · ICE: {stats.iceConnectionState}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {roomState.active && <button type="button" onClick={onBackToRoom}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-on">Back to Voice Room</button>}
          <select
            value={monitorIntervalSec}
            onChange={(e) => onSetMonitorIntervalSec(Number(e.target.value))}
            title="Sampling interval"
            className="px-2 py-1.5 rounded-lg bg-elevated border border-border-subtle font-mono text-[11px] text-fg"
          >
            {[5, 10, 15, 30].map((s) => (
              <option key={s} value={s}>
                {s}s
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={!roomState.active}
            onClick={() => void onRestartIce()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-highest disabled:opacity-45 border border-border-subtle text-[12px] text-fg transition-colors"
          >
            <IconRefresh
              size={13}
              className={iceRestartState.status === "restarting" ? "animate-spin" : ""}
            />
            <span>Recover connections</span>
          </button>

          <button
            type="button"
            onClick={() => onSetMonitorEnabled(!monitorEnabled)}
            className="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-highest border border-border-subtle text-[12px] text-fg transition-colors"
          >
            {monitorEnabled ? "Stop Monitor" : "Start Monitor"}
          </button>

          <button
            type="button"
            onClick={() => void handleExport()}
            title="Copy Markdown diagnostic report"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-highest border border-border-subtle text-[12px] text-fg transition-colors"
          >
            {exported ? (
              <IconCheck size={13} className="text-online" />
            ) : (
              <IconDownload size={13} />
            )}
            <span>{exported ? "Copied" : "Export"}</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        <section className="rounded-xl border border-border-subtle bg-surface px-4 py-3">
          <h2 className="text-[13px] font-semibold">Active Room &amp; TLS Identity</h2>
          {roomState.active ? (
            <dl className="mt-3 grid gap-3 text-[12px] sm:grid-cols-3">
              {[
                ["Channel ID", roomState.channel_id],
                ["Host Instance", roomState.host_instance_id],
                ["Listen Addr", roomState.listen_addr],
                ["TLS Fingerprint (SHA-256)", roomState.fingerprint],
                ["Invite Code", roomState.invite_code],
              ].map(([label, value], index) => (
                <div key={label} className={index >= 3 ? "sm:col-span-3" : "min-w-0"}>
                  <dt className="text-[11px] text-fg-muted">{label}</dt>
                  <dd className="flex items-center justify-between gap-2">
                    <code className="select-text break-all">{value || "--"}</code>
                    {index >= 3 && value && <CopyButton key={value} label={index === 3 ? "Copy Fingerprint" : "Copy Invite"} value={value} />}
                  </dd>
                </div>
              ))}
            </dl>
          ) : <p className="mt-1 text-[12px] text-fg-muted">No active room</p>}
        </section>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-xl bg-surface border border-border-subtle p-3.5 space-y-1">
            <div className="text-[11px] text-fg-secondary">RTC Latency</div>
            <div className="font-mono text-[20px] font-semibold tabular-nums text-fg">
              {primaryRtt !== null ? `${Math.round(primaryRtt)} ms` : "-- ms"}
            </div>
            <div className="font-mono text-[11px] text-fg-muted tabular-nums">
              Min {monitorSummary.minRtcRttMs ?? "--"} · Avg{" "}
              {monitorSummary.avgRtcRttMs ?? "--"} · Max{" "}
              {monitorSummary.maxRtcRttMs ?? "--"}
            </div>
          </div>

          <div className="rounded-xl bg-surface border border-border-subtle p-3.5 space-y-1">
            <div className="text-[11px] text-fg-secondary">Packet Loss &amp; Jitter</div>
            <div className="font-mono text-[20px] font-semibold tabular-nums text-fg">
              {lossPct}%
            </div>
            <div className="font-mono text-[11px] text-fg-muted tabular-nums">
              {stats.packetsLost} lost · Jitter{" "}
              {stats.jitterBufferDelayMs !== null
                ? `${stats.jitterBufferDelayMs.toFixed(1)} ms`
                : "--"}
            </div>
          </div>

          <div className="rounded-xl bg-surface border border-border-subtle p-3.5 space-y-1">
            <div className="text-[11px] text-fg-secondary">Traffic</div>
            <div className="font-mono text-[20px] font-semibold tabular-nums text-fg">
              {formatBytes(stats.bytesSent + stats.bytesReceived)}
            </div>
            <div className="font-mono text-[11px] text-fg-muted tabular-nums">
              ↑ {formatBytes(stats.bytesSent)} · ↓ {formatBytes(stats.bytesReceived)}
            </div>
            <div className="font-mono text-[11px] text-fg-muted">
              Last Δ: {monitorSummary.lastSample
                ? `↑ ${formatBytes(monitorSummary.lastSample.bytes_sent_delta)} · ↓ ${formatBytes(monitorSummary.lastSample.bytes_received_delta)}`
                : "--"}
            </div>
          </div>

          <div className="rounded-xl bg-surface border border-border-subtle p-3.5 space-y-1">
            <div className="text-[11px] text-fg-secondary">Session Health</div>
            <div className="font-mono text-[20px] font-semibold tabular-nums text-fg">
              {monitorSummary.sampleCount} samples
            </div>
            <div
              className={`font-mono text-[11px] tabular-nums ${
                monitorSummary.anomalyCount > 0 ? "text-warn-text" : "text-online-text"
              }`}
            >
              {monitorSummary.anomalyCount > 0
                ? `${monitorSummary.anomalyCount} anomalies detected`
                : "No anomalies detected"}
            </div>
            <div className="text-[11px] text-fg-secondary">Shortcut triggers: {shortcutToggleCount}</div>
            {monitorSummary.logPath && (
              <div className="flex min-w-0 items-center gap-1 text-[11px] text-fg-muted">
                <span className="min-w-0 truncate font-mono" title={monitorSummary.logPath}>{monitorSummary.logPath}</span>
                <CopyButton key={monitorSummary.logPath} label="Copy Path" value={monitorSummary.logPath} />
              </div>
            )}
          </div>
        </div>

        <section className="rounded-xl bg-surface border border-border-subtle overflow-hidden">
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-fg">
              Peer Connections (Mesh)
            </h2>
            <span className="font-mono text-[11px] text-fg-muted">
              Gathering: {stats.iceGatheringState} · Signaling: {stats.signalingState}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border-subtle text-[11px] text-fg-muted bg-base/40">
                  <th className="px-4 py-2 font-medium">Peer</th>
                  <th className="px-3 py-2 font-medium">State</th>
                  <th className="px-3 py-2 font-medium">Selected Path</th>
                  <th className="px-3 py-2 font-medium text-right">RTT</th>
                  <th className="px-3 py-2 font-medium text-right">Jitter</th>
                  <th className="px-3 py-2 font-medium text-right">Loss</th>
                  <th className="px-4 py-2 font-medium text-right">Traffic</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle text-[12px] font-mono tabular-nums">
                {stats.peerStats.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-6 text-center font-sans text-fg-muted"
                    >
                      {roomState.active
                        ? "No remote peer connections active yet."
                        : "Join or host a room to inspect live WebRTC mesh metrics."}
                    </td>
                  </tr>
                ) : (
                  stats.peerStats.map((ps) => {
                    const pair = ps.selectedCandidatePair;
                    const pathText = pair
                      ? `${pair.localAddress} ↔ ${pair.remoteAddress} · ${pair.localCandidateType}/${pair.localProtocol}`
                      : "Pending candidate pair";
                    const ok = ps.connectionState === "connected";
                    return (
                      <tr key={ps.peerId} className="hover:bg-elevated/60">
                        <td className="px-4 py-2.5 font-sans text-fg font-medium">
                          {peerNameMap.get(ps.peerId) ?? ps.peerId.slice(0, 8)}
                        </td>
                        <td className="px-3 py-2.5">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] ${
                              ok
                                ? "bg-online-subtle text-online-text"
                                : "bg-warn-surface text-warn-text border border-warn-border"
                            }`}
                          >
                            {ps.connectionState}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-fg-secondary text-[11px]">
                          {pathText}
                        </td>
                        <td className="px-3 py-2.5 text-right text-fg">
                          {ps.rttMs !== null ? `${Math.round(ps.rttMs)} ms` : "--"}
                        </td>
                        <td className="px-3 py-2.5 text-right text-fg-secondary">
                          {ps.jitterBufferDelayMs !== null
                            ? `${ps.jitterBufferDelayMs.toFixed(1)} ms`
                            : "--"}
                        </td>
                        <td className="px-3 py-2.5 text-right text-fg-secondary">
                          {ps.packetsLost}
                        </td>
                        <td className="px-4 py-2.5 text-right text-fg-secondary text-[11px]">
                          ↑ {formatBytes(ps.bytesSent)} / ↓ {formatBytes(ps.bytesReceived)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl bg-surface border border-border-subtle overflow-hidden flex flex-col min-h-[220px]">
          <div className="px-4 py-2.5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {[
                { id: "reports" as const, label: `Reports (${reports.length})` },
                { id: "logs" as const, label: `Live Logs (${logs.length})` },
                {
                  id: "anomalies" as const,
                  label: `Anomalies (${monitorSummary.anomalyCount})`,
                },
                {
                  id: "candidates" as const,
                  label: `ICE Candidates (${stats.localCandidates.length}/${stats.remoteCandidates.length})`,
                },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-1 rounded-md text-[12px] font-medium transition-colors ${
                    tab === t.id
                      ? "bg-highest text-fg"
                      : "text-fg-secondary hover:text-fg hover:bg-elevated"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {tab === "logs" && (
              <div className="flex items-center gap-1.5">
                {(["all", "warn", "error"] as const).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setLevelFilter(lvl)}
                    className={`px-2 py-0.5 rounded text-[11px] capitalize ${
                      levelFilter === lvl
                        ? "bg-highest text-fg"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    {lvl}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => onSetLoggingEnabled(!loggingEnabled)}
                  className="ml-2 px-2 py-0.5 rounded bg-elevated border border-border-subtle text-[11px] text-fg-secondary hover:text-fg"
                >
                  Logging: {loggingEnabled ? "On" : "Off"}
                </button>
                <button
                  type="button"
                  onClick={onClearLogs}
                  className="px-2 py-0.5 rounded text-[11px] text-fg-muted hover:text-fg"
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="p-3 font-mono text-[11px] overflow-y-auto max-h-[240px] space-y-1">
            {tab === "logs" &&
              (filteredLogs.length === 0 ? (
                <div className="py-6 text-center font-sans text-fg-muted text-[12px]">
                  No log entries matching current filter.
                </div>
              ) : (
                filteredLogs.map((l, idx) => (
                  <div
                    key={`${l.ts}-${idx}`}
                    className="flex items-start gap-2.5 px-2 py-1 rounded hover:bg-elevated/60"
                  >
                    <span className="text-fg-muted shrink-0 tabular-nums">
                      [{l.ts}]
                    </span>
                    <span
                      className={`uppercase font-semibold w-11 shrink-0 ${
                        l.level === "error"
                          ? "text-danger-text"
                          : l.level === "warn"
                            ? "text-warn-text"
                            : "text-online-text"
                      }`}
                    >
                      {l.level}
                    </span>
                    <span className="text-accent-ring w-16 shrink-0 truncate">
                      {l.source}
                    </span>
                    <span className="text-fg break-all">{l.message}</span>
                  </div>
                ))
              ))}

            {tab === "anomalies" &&
              (monitorSummary.recentAnomalies.length === 0 ? (
                <div className="py-6 text-center font-sans text-fg-muted text-[12px]">
                  No anomalies recorded in the current session.
                </div>
              ) : (
                monitorSummary.recentAnomalies.map((a, idx) => (
                  <div
                    key={`${a.ts}-${idx}`}
                    className="flex items-center justify-between px-2.5 py-1.5 rounded bg-warn-surface/60 border border-warn-border text-warn-text"
                  >
                    <span>
                      [{a.ts} @ {formatDuration(a.elapsedSec)}]
                    </span>
                    <span>{a.flags.join(", ")}</span>
                  </div>
                ))
              ))}

            {tab === "reports" && <div className="divide-y divide-border-subtle text-xs">
              {reports.length === 0 && <p className="p-3 text-fg-muted">No member reports this session.</p>}
              {reports.map(report => <article key={report.id} className="p-3 space-y-1">
                <strong>{report.from_nickname}</strong> · <time>{new Date(report.ts).toLocaleTimeString()}</time>
                {report.note && <p className="break-words">{report.note}</p>}
                <p className="text-fg-secondary">{metricSummary(report.metrics)}</p>
              </article>)}
            </div>}
            {tab === "candidates" && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <div className="text-fg-secondary font-sans font-medium text-[11px]">
                    Local Candidates ({stats.localCandidates.length})
                  </div>
                  {stats.localCandidates.length === 0 ? (
                    <div className="text-fg-muted">None gathered yet.</div>
                  ) : (
                    stats.localCandidates.map((c, i) => (
                      <div
                        key={`loc-${i}`}
                        className="p-1.5 rounded bg-elevated text-fg-secondary break-all"
                      >
                        {c}
                      </div>
                    ))
                  )}
                </div>
                <div className="space-y-1">
                  <div className="text-fg-secondary font-sans font-medium text-[11px]">
                    Remote Candidates ({stats.remoteCandidates.length})
                  </div>
                  {stats.remoteCandidates.length === 0 ? (
                    <div className="text-fg-muted">None received yet.</div>
                  ) : (
                    stats.remoteCandidates.map((c, i) => (
                      <div
                        key={`rem-${i}`}
                        className="p-1.5 rounded bg-elevated text-fg-secondary break-all"
                      >
                        {c}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
