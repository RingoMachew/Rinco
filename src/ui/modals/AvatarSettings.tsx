import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../i18n";
import { avatarUrl, type Avatar } from "../../session/useAvatars";
import { AvatarImage } from "../AvatarImage";
import { AvatarCropModal } from "./AvatarCropModal";
import { decodeAvatar, encodeAvatar, type Crop } from "../../session/avatarCrop";

export function AvatarSettings({ nickname, image, loadFailed, onChange }: { nickname: string; image: Avatar | null; loadFailed: boolean; onChange: (avatar: Avatar | null) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<HTMLImageElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"invalidAvatar" | "largeAvatar" | "avatarFailed" | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  async function choose(file: File) {
    setBusy(true); setError(null);
    try { setDraft(await decodeAvatar(file)); }
    catch { setError("invalidAvatar"); }
    finally { setBusy(false); }
  }

  async function change(crop?: Crop) {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      if (crop && draft) {
        const encoded = encodeAvatar(draft, crop);
        onChange(await invoke<Avatar>("cmd_save_avatar", {imageBase64:encoded}));
        setDraft(null);
      } else {
        await invoke("cmd_clear_avatar");
        onChange(null);
      }
    } catch (e) {
      setError(e instanceof Error && e.message === "largeAvatar" ? "largeAvatar" : "avatarFailed");
    } finally { setBusy(false); }
  }
  const src = image ? avatarUrl(image) : undefined;
  return <section className="space-y-2">
    <h3 className="text-sm font-semibold">{t("avatar")}</h3>
    <div className="flex items-center gap-3 text-sm">
      <span className="grid size-12 place-items-center rounded-full bg-elevated">
        <AvatarImage key={src} src={src} name={nickname} />
      </span>
      <input hidden ref={picker} type="file" accept="image/*" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void choose(file);
      }} />
      <button type="button" disabled={busy} className="rounded-md bg-elevated px-3 py-2" onClick={() => picker.current?.click()}>{t("uploadAvatar")}</button>
      <button type="button" disabled={busy || (!image && !loadFailed)} className="text-fg-secondary disabled:opacity-50" onClick={() => void change()}>{t("clearAvatar")}</button>
    </div>
    {draft && <AvatarCropModal image={draft} busy={busy} error={error ? t(error) : undefined} onCancel={() => { setDraft(null); setError(null); }} onSave={crop => void change(crop)}/>}
    {!draft && error && <p role="alert" className="text-xs text-danger-text">{t(error)}</p>}
  </section>;
}
