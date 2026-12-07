import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../i18n";
import { avatarUrl, type Avatar } from "../../session/useAvatars";
import { AvatarImage } from "../AvatarImage";
import { cropAvatar } from "../../session/avatarCrop";

export function AvatarSettings({ nickname }: { nickname: string }) {
  const { t } = useI18n();
  const [image, setImage] = useState<Avatar | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<"invalidAvatar" | "largeAvatar" | "avatarFailed" | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    void invoke<Avatar | null>("cmd_load_avatar").then(img => {
      if (live) setImage(img);
    }).catch(() => { if (live) { setLoadFailed(true); setError("avatarFailed"); } })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, []);

  async function change(file?: File) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (file) {
        let encoded;
        try { encoded = await cropAvatar(file); }
        catch (e) {
          setError(e instanceof Error && e.message === "largeAvatar" ? "largeAvatar" : "invalidAvatar");
          return;
        }
        setImage(await invoke<Avatar>("cmd_save_avatar", { imageBase64: encoded }));
      } else {
        await invoke("cmd_clear_avatar");
        setImage(null);
      }
      setLoadFailed(false);
    } catch { setError("avatarFailed"); }
    finally { setBusy(false); }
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
        if (file) void change(file);
      }} />
      <button type="button" disabled={busy} className="rounded-md bg-elevated px-3 py-2" onClick={() => picker.current?.click()}>{t("uploadAvatar")}</button>
      <button type="button" disabled={busy || (!image && !loadFailed)} className="text-fg-secondary disabled:opacity-50" onClick={() => void change()}>{t("clearAvatar")}</button>
    </div>
    {error && <p role="alert" className="text-xs text-danger-text">{t(error)}</p>}
  </section>;
}
