import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";

export type CloseChoice = "quit" | "minimize";

export function CloseConfirmModal({ onDismiss, onRemember }: {
  onDismiss: () => void;
  onRemember: (choice: CloseChoice) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const quitButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    quitButton.current?.focus();
  }, []);

  async function confirm(action: CloseChoice) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await invoke("cmd_confirm_close", { action, remember });
      if (remember) onRemember(action);
      onDismiss();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="close-title" onCancel={e => {
    e.preventDefault();
    if (!pending.current) onDismiss();
  }} className="m-auto max-w-md rounded-xl border border-border-subtle bg-elevated p-6 text-fg shadow-xl backdrop:bg-black/55">
    <form className="space-y-4" onSubmit={e => { e.preventDefault(); void confirm("quit"); }}>
      <h2 id="close-title" className="text-lg font-semibold">{t("closeQuestion")}</h2>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
        {t("rememberClose")}
      </label>
      {failed && <p role="alert">{t("closeFailed")}</p>}
      <div className="flex flex-wrap gap-3">
        <button type="submit" ref={quitButton} disabled={busy} className="rounded-lg bg-accent px-3 py-2 text-accent-on">{t("quitRinco")}</button>
        <button type="button" disabled={busy} onClick={() => void confirm("minimize")}>{t("hideToTray")}</button>
        <button type="button" disabled={busy} onClick={onDismiss}>{t("cancel")}</button>
      </div>
    </form>
  </dialog>;
}
