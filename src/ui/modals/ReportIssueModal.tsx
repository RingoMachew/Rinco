import { useState } from "react";
import type { MemberReportMetrics } from "../../session/types";
import { metricSummary } from "../../session/memberReport";

export function ReportIssueModal({ metrics, unavailable, onSend, onClose }: {
  metrics: MemberReportMetrics; unavailable: boolean;
  onSend: (note: string, metrics: MemberReportMetrics) => Promise<void>; onClose: () => void;
}) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4">
    <form role="dialog" aria-modal="true" aria-labelledby="report-title"
      className="w-full max-w-md rounded-xl border border-border-subtle bg-elevated p-5 space-y-4 text-sm"
      onKeyDown={e => { if (e.key === "Escape") onClose(); }}
      onSubmit={async e => {
        e.preventDefault();
        try { await onSend(note, metrics); onClose(); } catch (err) { setError(String(err)); }
      }}>
      <h2 id="report-title" className="text-lg font-semibold">Report Issue</h2>
      <div className="flex flex-wrap gap-2">{["Audio cutting out", "High latency", "Cannot hear peer"].map(issue =>
        <button type="button" key={issue} onClick={() => setNote(issue)}
          className="rounded-full border border-border-subtle px-2 py-1 hover:bg-highest">{issue}</button>)}</div>
      <label className="block">Note (optional)
        <textarea className="mt-1 w-full rounded bg-base p-2" autoFocus maxLength={160} value={note}
          onChange={e => setNote(e.target.value)} />
      </label>
      <p className="text-xs text-fg-secondary">{metricSummary(metrics)}</p>
      {error && <p role="alert">{error}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" onClick={onClose}>Cancel</button>
        <button disabled={unavailable} className="rounded bg-accent px-3 py-2 text-accent-on disabled:opacity-50">Send to Host</button>
      </div>
      {unavailable && <p role="status" className="text-xs">Please allow 15 seconds between reports.</p>}
    </form>
  </div>;
}
