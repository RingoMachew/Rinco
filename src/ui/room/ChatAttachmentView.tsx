import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useI18n } from "../../i18n";
import type { ChatAttachmentMeta } from "../../session/types";
import type { ChatTransfers } from "../../session/chatAttachments";

export type AttachmentActions = { download: () => Promise<void> };

export function ChatAttachmentView({ meta, transfers, ref: actions }: {
  meta: ChatAttachmentMeta; transfers: ChatTransfers; ref?: Ref<AttachmentActions>;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  const [url, setUrl] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const downloadJob = useRef<AbortController | null>(null);
  const temporary = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (meta.kind !== "image" || !seen) return;
    const job = new AbortController();
    let src = "";
    setError("");
    void transfers.fetch(meta, job.signal).then(blob => {
      if (!job.signal.aborted) { src = URL.createObjectURL(blob); setUrl(src); }
    }).catch(err => { if (!job.signal.aborted) setError(String(err)); });
    return () => { job.abort(); if (src) URL.revokeObjectURL(src); setUrl(""); setExpanded(false); };
  }, [meta, transfers, seen]);
  useEffect(() => () => {
    downloadJob.current?.abort();
    downloadJob.current = null;
    for (const [src, timer] of temporary.current) {
      clearTimeout(timer);
      URL.revokeObjectURL(src);
    }
    temporary.current.clear();
    setLoading(false);
  }, [meta, transfers]);
  useEffect(() => { if (expanded) dialog.current?.showModal(); }, [expanded]);

  async function download() {
    if (downloadJob.current) return;
    const job = new AbortController();
    downloadJob.current = job;
    setLoading(true);
    setError("");
    try {
      let href = url;
      if (!href) {
        const blob = await transfers.fetch(meta, job.signal);
        if (job.signal.aborted) return;
        href = URL.createObjectURL(blob);
        const timer = setTimeout(() => {
          temporary.current.delete(href);
          URL.revokeObjectURL(href);
        }, 60_000);
        temporary.current.set(href, timer);
      }
      const link = document.createElement("a");
      link.href = href; link.download = meta.name; link.click();
    } catch (err) { if (!job.signal.aborted) setError(String(err)); }
    finally { if (downloadJob.current === job) { downloadJob.current = null; setLoading(false); } }
  }
  useImperativeHandle(actions, () => ({ download }));
  const save = <button type="button" disabled={loading} onClick={download} className="text-accent">{t("chatDownload")}</button>;
  return <div ref={ref} className="mt-1 rounded-lg border border-border-subtle bg-elevated p-2 text-xs">
    {url && <button type="button" aria-label={t("chatPreview")} onClick={() => setExpanded(true)}>
      <img src={url} alt={meta.name} className="max-h-32 rounded-lg object-contain" />
    </button>}
    <div className="flex items-center gap-2">
      <span className="min-w-0 flex-1 truncate" title={meta.name}>{meta.name}</span>
      <span>{meta.size < 1024 ? meta.size + " B" : meta.size < 1048576 ? Math.ceil(meta.size/1024) + " KiB" : (meta.size/1048576).toFixed(1) + " MiB"}</span>
      {save}
    </div>
    {error && <p role="status">{t(error === "attachment_expired" ? "chatAttachmentExpired" : "chatAttachmentFailed")}</p>}
    {expanded && <dialog ref={dialog} aria-label={t("chatPreview")} onClose={() => setExpanded(false)}
      className="m-auto max-w-[95vw] rounded-xl bg-surface p-3 text-fg backdrop:bg-black/70">
      <img src={url} alt={meta.name} className="max-h-[78vh] max-w-full object-contain" />
      <div className="mt-2 flex justify-end gap-4">{save}<button onClick={() => setExpanded(false)}>{t("close")}</button></div>
    </dialog>}
  </div>;
}
