import { useI18n, type TranslationKey } from "../../i18n";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppSettings } from "../../session/types";

class SoundError extends Error {
  constructor(readonly key: TranslationKey) { super(key); }
}

interface Props {
  settings: AppSettings;
  canPreview: boolean;
  preview: () => Promise<void>;
  setEnabled: (enabled: boolean) => void;
  onName: (name: string | null) => void;
}

export function SoundSettings({ settings, canPreview, preview, setEnabled, onName }: Props) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  async function run(action: () => Promise<void>, failure: TranslationKey) {
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (err) { setError(err instanceof SoundError ? err.key : failure); }
    finally { setBusy(false); }
  }
  const button = "rounded border border-border-subtle px-3 py-1.5 text-xs disabled:opacity-50";
  return <section className="space-y-3 text-sm">
    <label className="flex items-center gap-2 font-medium">
      <input type="checkbox" checked={settings.sound_effects_enabled} onChange={e => setEnabled(e.target.checked)} />
      {t("soundEffects")}
    </label>
    <label className="inline-flex cursor-pointer rounded border border-border-subtle px-3 py-1.5 text-xs focus-within:ring-2">{t("uploadCustomJoinSound")}
      <input type="file" accept="audio/*" disabled={busy} className="sr-only" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file) return;
        void run(async () => {
          if (file.size > 2 * 1024 * 1024) throw new SoundError("soundTooLarge");
          if (!/\.(wav|mp3)$/i.test(file.name)) throw new SoundError("invalidSoundFormat");
          const bytes = await file.arrayBuffer();
          try { await new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes.slice(0)); }
          catch { throw new SoundError("invalidSoundData"); }
          const audioBase64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1]);
            reader.onerror = () => reject(new SoundError("couldNotReadTheAudioFile"));
            reader.readAsDataURL(file);
          });
          onName(await invoke<string>("cmd_save_custom_sound", { name: file.name, audioBase64 }));
        }, "soundSaveFailed");
      }} />
    </label>
    <p className="text-xs text-fg-muted">{settings.custom_join_sound_name ?? t("builtInJoinSound")} {t("pcmWavOrMp3UpTo")}</p>
    <div className="flex gap-2">
      <button type="button" className={button} disabled={busy || !canPreview} onClick={() => void run(preview, "couldNotPlayTheTestSound")}>{t("testSound")}</button>
      <button type="button" className={button} disabled={busy || !settings.custom_join_sound_name} onClick={() => void run(async () => {
        await invoke("cmd_clear_custom_sound");
        onName(null);
      }, "couldNotResetTheJoinSound")}>{t("resetToDefault")}</button>
    </div>
    {error && <p role="alert" className="text-danger-text">{t(error)}</p>}
  </section>;
}
