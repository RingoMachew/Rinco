import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AppSettings } from "../../session/types";

interface Props {
  settings: AppSettings;
  canPreview: boolean;
  preview: () => Promise<void>;
  setEnabled: (enabled: boolean) => void;
  onName: (name: string | null) => void;
}

export function SoundSettings({ settings, canPreview, preview, setEnabled, onName }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(err instanceof Error && !(err instanceof DOMException) ? err.message : failure); }
    finally { setBusy(false); }
  }
  const button = "rounded border border-border-subtle px-3 py-1.5 text-xs disabled:opacity-50";
  return <section className="space-y-3 text-sm">
    <label className="flex items-center gap-2 font-medium">
      <input type="checkbox" checked={settings.sound_effects_enabled} onChange={e => setEnabled(e.target.checked)} />
      Sound Effects
    </label>
    <label className="block text-xs">Upload Custom Join Sound
      <input type="file" accept="audio/*" disabled={busy} className="mt-1 block" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file) return;
        void run(async () => {
          if (file.size > 2 * 1024 * 1024) throw new Error("Choose a sound no larger than 2 MiB.");
          if (!/\.(wav|mp3)$/i.test(file.name)) throw new Error("Choose a PCM WAV or MP3 file.");
          const bytes = await file.arrayBuffer();
          try { await new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes.slice(0)); }
          catch { throw new Error("This audio file could not be decoded."); }
          const audioBase64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1]);
            reader.onerror = () => reject(new Error("Could not read the audio file."));
            reader.readAsDataURL(file);
          });
          onName(await invoke<string>("cmd_save_custom_sound", { name: file.name, audioBase64 }));
        }, "Could not save this sound. Choose a valid PCM WAV or MP3 file.");
      }} />
    </label>
    <p className="text-xs text-fg-muted">{settings.custom_join_sound_name ?? "Built-in join sound"} · PCM WAV or MP3, up to 2 MiB</p>
    <div className="flex gap-2">
      <button type="button" className={button} disabled={busy || !canPreview} onClick={() => void run(preview, "Could not play the test sound.")}>Test Sound</button>
      <button type="button" className={button} disabled={busy || !settings.custom_join_sound_name} onClick={() => void run(async () => {
        await invoke("cmd_clear_custom_sound");
        onName(null);
      }, "Could not reset the join sound.")}>Reset to Default</button>
    </div>
    {error && <p role="alert" className="text-danger-text">{error}</p>}
  </section>;
}
