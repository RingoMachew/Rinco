import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../i18n";
import type { AudioCaptureTarget, AppAudioCapture } from "../../voice/appAudioCapture";

export function AppCaptureControls({capture, sharing, disabled, stop}: {
  capture: AppAudioCapture; sharing: boolean; disabled: boolean; stop(): void;
}) {
  const {t} = useI18n();
  const [visible, setTargets] = useState<AudioCaptureTarget[]>([]);
  const target = capture.target;
  const targets = target && !visible.some(item => item.pid === target.pid) ? [target, ...visible] : visible;
  const [pid, setPid] = useState(capture.target?.pid ?? 0);
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    invoke<AudioCaptureTarget[]>("cmd_list_audio_capture_targets").then(items => {
      if (live) {
        setTargets(items);
        setPid(previous => items.some(item => item.pid === previous) ? previous : 0);
      }
    }).catch(() => { if (live) { setFailed(true); setTargets([]); setPid(0); } });
    return () => { live = false; };
  }, [refresh]);
  const active = capture.active || sharing;
  const selected = target ?? visible.find(item => item.pid === pid);
  const button = "rounded border border-border-subtle bg-elevated px-2 py-1 hover:bg-highest disabled:opacity-40";
  return <div className="space-y-2">
    <p className="text-fg-secondary">{t("appCaptureHint")}</p>
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label={t("captureTarget")} className={button + " min-w-0 max-w-full"}
        disabled={active || disabled} value={selected?.pid ?? 0} onChange={e => setPid(Number(e.target.value))}>
        <option value={0}>{t("captureTarget")}</option>
        {targets.map(app => <option key={app.pid} value={app.pid}>{app.title} · {app.name}</option>)}
      </select>
      <button className={button} disabled={active} onClick={() => setRefresh(n => n+1)}>{t("refresh")}</button>
      <button className={button} disabled={!active && (!selected || disabled)}
        onClick={() => active ? stop() : selected && void capture.start(selected)}>{t(active ? "stopShare" : "startAppShare")}</button>
    </div>
    {failed && <p role="alert">{t("app_audio_capture_failed")}</p>}
  </div>;
}
