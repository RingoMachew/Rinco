import { useI18n } from "../../i18n";
import { metricSummary } from "../../session/memberReport";
import { useMemo, useState } from "react";
import type { DiagnosticsViewProps } from "./DiagnosticsView";

type InspectorTab = "logs" | "anomalies" | "candidates" | "reports";

export function DiagnosticsInspector({
  reports, openReports, stats, logs, loggingEnabled, onSetLoggingEnabled, onClearLogs, monitorSummary, formatDuration,
}: Pick<DiagnosticsViewProps,
  "reports" | "openReports" | "stats" | "logs" | "loggingEnabled" | 
  "onSetLoggingEnabled" | "onClearLogs" | "monitorSummary" | "formatDuration"
>) {
  const { language, t } = useI18n();
  const [tab, setTab] = useState<InspectorTab>(openReports ? "reports" : "logs");
  const [levelFilter, setLevelFilter] = useState<"all" | "warn" | "error">("all");
  const filteredLogs = useMemo(() => {
    if (levelFilter === "all") return logs;
    return logs.filter((l) => l.level === levelFilter);
  }, [logs, levelFilter]);
  return (
    <section className="rounded-xl bg-surface border border-border-subtle overflow-hidden flex flex-col min-h-[220px]">
      <div className="px-4 py-2.5 border-b border-border-subtle flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {[
            { id: "reports" as const, label: t("reportsCount", { count: reports.length }) },
            { id: "logs" as const, label: t("liveLogsCount", { count: logs.length }) },
            {
              id: "anomalies" as const,
              label: t("anomaliesCount", { count: monitorSummary.anomalyCount }),
            },
            {
              id: "candidates" as const,
              label: t("iceCandidatesLocalRemote", { local: stats.localCandidates.length, remote: stats.remoteCandidates.length }),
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
                key={t(lvl)}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                className={`px-2 py-0.5 rounded text-[11px] capitalize ${
                  levelFilter === lvl
                    ? "bg-highest text-fg"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t(lvl)}
              </button>
            ))}
            <button
              type="button"
              onClick={() => onSetLoggingEnabled(!loggingEnabled)}
              className="ml-2 px-2 py-0.5 rounded bg-elevated border border-border-subtle text-[11px] text-fg-secondary hover:text-fg"
            >
              {t("logging")} {loggingEnabled ? t("on") : t("off")}
            </button>
            <button
              type="button"
              onClick={onClearLogs}
              className="px-2 py-0.5 rounded text-[11px] text-fg-muted hover:text-fg"
            >
              {t("clear")}
            </button>
          </div>
        )}
      </div>

      <div className="p-3 font-mono text-[11px] overflow-y-auto max-h-[240px] space-y-1">
        {tab === "logs" &&
          (filteredLogs.length === 0 ? (
            <div className="py-6 text-center font-sans text-fg-muted text-[12px]">
              {t("noLogEntriesMatchingCurrentFilter")}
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
              {t("noSessionAnomalies")}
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
          {reports.length === 0 && <p className="p-3 text-fg-muted">{t("noMemberReportsThisSession")}</p>}
          {reports.map(report => <article key={report.id} className="p-3 space-y-1">
            <strong>{report.from_nickname}</strong> · <time>{new Date(report.ts).toLocaleTimeString(language)}</time>
            {report.note && <p className="break-words">{report.note}</p>}
            <p className="text-fg-secondary">{metricSummary(report.metrics, language)}</p>
          </article>)}
        </div>}
        {tab === "candidates" && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1">
              <div className="text-fg-secondary font-sans font-medium text-[11px]">
                {t("localCandidatesCount", { count: stats.localCandidates.length })}
              </div>
              {stats.localCandidates.length === 0 ? (
                <div className="text-fg-muted">{t("noneGatheredYet")}</div>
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
                {t("remoteCandidatesCount", { count: stats.remoteCandidates.length })}
              </div>
              {stats.remoteCandidates.length === 0 ? (
                <div className="text-fg-muted">{t("noneReceivedYet")}</div>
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
  );
}
