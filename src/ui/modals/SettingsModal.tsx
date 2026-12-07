import { useEffect, useState } from "react";
import { SoundSettings } from "./SoundSettings";
import type {
  AppSettings,
  CertModeSetting,
  NetworkAdapterInfo,
} from "../../session/types";
import {
  IconClose,
  IconKeyboard,
  IconRefresh,
  IconShield,
  IconSliders,
} from "../Icons";
import { THEME_OPTIONS, type RincoThemeId } from "../theme";

type SettingsTab = "audio" | "appearance" | "network";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  adapters: NetworkAdapterInfo[];
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  themeId: RincoThemeId;
  onSelectTheme: (id: RincoThemeId) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  canPreview: boolean;
  preview: () => Promise<void>;
  onSoundName: (name: string | null) => void;
  shortcutToggleCount: number;
  onApplyShortcut: (shortcut: string) => Promise<string>;
  onChangeInputDevice: (id: string | null) => Promise<void>;
  onChangeOutputDevice: (id: string | null) => Promise<void>;
  onChangeInputGain: (gain: number) => void;
  onChangeOutputVolume: (vol: number) => void;
  onRefreshAdapters: () => Promise<NetworkAdapterInfo[]>;
  onRefreshDevices: () => Promise<void>;
}

export function SettingsModal({
  open,
  onClose,
  settings,
  adapters,
  inputDevices,
  outputDevices,
  themeId,
  onSelectTheme,
  onUpdateSettings,
  canPreview, preview, onSoundName,
  shortcutToggleCount,
  onApplyShortcut,
  onChangeInputDevice,
  onChangeOutputDevice,
  onChangeInputGain,
  onChangeOutputVolume,
  onRefreshAdapters,
  onRefreshDevices,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>("audio");
  const [shortcutDraft, setShortcutDraft] = useState(settings.mute_shortcut);
  const [shortcutFeedback, setShortcutFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    setShortcutDraft(settings.mute_shortcut);
  }, [settings.mute_shortcut]);

  if (!open) return null;

  const handleShortcutSave = async () => {
    setShortcutFeedback(null);
    try {
      const reg = await onApplyShortcut(shortcutDraft.trim());
      setShortcutFeedback({ ok: true, message: `Registered: ${reg}` });
    } catch (err) {
      setShortcutDraft(settings.mute_shortcut);
      setShortcutFeedback({ ok: false, message: String(err) });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div className="w-full max-w-[740px] h-[560px] rounded-xl bg-surface border border-border-strong shadow-2xl flex flex-col overflow-hidden">
        <div className="h-13 px-5 border-b border-border-subtle flex items-center justify-between shrink-0">
          <h2 className="text-[15px] font-semibold text-fg">Settings</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-elevated"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="flex-1 flex min-h-0">
          <nav className="w-[184px] shrink-0 border-r border-border-subtle p-3 space-y-1 bg-base/40">
            {[
              { id: "audio" as const, label: "Audio", icon: IconSliders },
              {
                id: "appearance" as const,
                label: "Shortcuts & Theme",
                icon: IconKeyboard,
              },
              {
                id: "network" as const,
                label: "Network & Security",
                icon: IconShield,
              },
            ].map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                    active
                      ? "bg-highest text-fg"
                      : "text-fg-secondary hover:bg-elevated hover:text-fg"
                  }`}
                >
                  <Icon size={15} className={active ? "text-accent-ring" : ""} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {tab === "audio" && (
              <>
                <SoundSettings settings={settings} canPreview={canPreview} preview={preview} onName={onSoundName}
                  setEnabled={enabled => void onUpdateSettings({ sound_effects_enabled: enabled })} />
                <div className="flex items-center justify-between">
                  <h3 className="text-[14px] font-semibold text-fg">
                    Audio Devices &amp; Gain
                  </h3>
                  <button
                    type="button"
                    onClick={() => void onRefreshDevices()}
                    className="inline-flex items-center gap-1 text-[11px] text-fg-secondary hover:text-fg"
                  >
                    <IconRefresh size={12} />
                    <span>Refresh</span>
                  </button>
                </div>

                <label className="block space-y-1.5">
                  <span className="text-[12px] text-fg-secondary">Input Device</span>
                  <select
                    value={settings.input_device_id ?? ""}
                    onChange={async (e) => {
                      const val = e.target.value || null;
                      await onUpdateSettings({ input_device_id: val });
                      await onChangeInputDevice(val);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
                  >
                    <option value="">System Default Microphone</option>
                    {inputDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Mic (${d.deviceId.slice(0, 8)})`}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-fg-secondary">Input Gain</span>
                    <span className="font-mono tabular-nums text-fg">
                      {Math.round(settings.input_gain * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={settings.input_gain}
                    onChange={(e) => {
                      const g = Number(e.target.value);
                      onChangeInputGain(g);
                      void onUpdateSettings({ input_gain: g });
                    }}
                    className="w-full accent-accent cursor-pointer"
                  />
                </div>

                <label className="block space-y-1.5">
                  <span className="text-[12px] text-fg-secondary">Output Device</span>
                  <select
                    value={settings.output_device_id ?? ""}
                    onChange={async (e) => {
                      const val = e.target.value || null;
                      await onUpdateSettings({ output_device_id: val });
                      await onChangeOutputDevice(val);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
                  >
                    <option value="">System Default Speaker</option>
                    {outputDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Output (${d.deviceId.slice(0, 8)})`}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-fg-secondary">Output Volume</span>
                    <span className="font-mono tabular-nums text-fg">
                      {Math.round(settings.output_volume * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={settings.output_volume}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      onChangeOutputVolume(v);
                      void onUpdateSettings({ output_volume: v });
                    }}
                    className="w-full accent-accent cursor-pointer"
                  />
                </div>

                <label className="flex items-center justify-between gap-4 px-3.5 py-3 rounded-lg bg-elevated border border-border-subtle cursor-pointer">
                  <div>
                    <div className="text-[13px] font-medium text-fg">
                      Unmute microphone automatically on join
                    </div>
                    <div className="text-[11px] text-fg-muted">
                      Keep off if you prefer joining rooms muted by default.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.default_unmuted_on_join}
                    onChange={(e) =>
                      void onUpdateSettings({
                        default_unmuted_on_join: e.target.checked,
                      })
                    }
                    className="accent-accent w-4 h-4"
                  />
                </label>

                <div className="pt-2 border-t border-border-subtle space-y-3">
                  <h4 className="text-[13px] font-semibold text-fg">
                    3A Processing &amp; Low-Latency Tuning
                  </h4>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {[
                      {
                        key: "echo_cancellation" as const,
                        label: "Echo Cancellation (AEC)",
                        val: settings.echo_cancellation,
                      },
                      {
                        key: "noise_suppression" as const,
                        label: "Noise Suppression (NS)",
                        val: settings.noise_suppression,
                      },
                      {
                        key: "auto_gain_control" as const,
                        label: "Auto Gain Control (AGC)",
                        val: settings.auto_gain_control,
                      },
                    ].map((item) => (
                      <label
                        key={item.key}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-elevated border border-border-subtle cursor-pointer"
                      >
                        <span className="text-[11px] font-medium text-fg">
                          {item.label}
                        </span>
                        <input
                          type="checkbox"
                          checked={item.val}
                          onChange={(e) =>
                            void onUpdateSettings({ [item.key]: e.target.checked })
                          }
                          className="accent-accent w-4 h-4 shrink-0"
                        />
                      </label>
                    ))}
                  </div>

                  <label className="flex items-center justify-between gap-4 px-3.5 py-2.5 rounded-lg bg-elevated border border-border-subtle cursor-pointer">
                    <div>
                      <div className="text-[12px] font-medium text-fg">
                        Opus Low Latency (10ms + FEC)
                      </div>
                      <div className="text-[11px] text-fg-muted">
                        Injects minptime=10;useinbandfec=1;stereo=0 into Opus SDP.
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.opus_low_latency}
                      onChange={(e) =>
                        void onUpdateSettings({ opus_low_latency: e.target.checked })
                      }
                      className="accent-accent w-4 h-4"
                    />
                  </label>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="text-fg-secondary">Playout Delay Hint</span>
                      <span className="font-mono tabular-nums text-fg">
                        {settings.playout_delay_ms} ms
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      step={5}
                      value={settings.playout_delay_ms}
                      onChange={(e) =>
                        void onUpdateSettings({
                          playout_delay_ms: Number(e.target.value),
                        })
                      }
                      className="w-full accent-accent cursor-pointer"
                    />
                  </div>
                </div>
              </>
            )}

            {tab === "appearance" && (
              <>
                <div className="space-y-2.5">
                  <h3 className="text-[14px] font-semibold text-fg">
                    Global Mute Shortcut
                  </h3>
                  <p className="text-[12px] text-fg-secondary">
                    Works globally while gaming (e.g. Ctrl+Shift+M, Alt+M).
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={shortcutDraft}
                      onChange={(e) => setShortcutDraft(e.target.value)}
                      placeholder="Ctrl+Shift+M"
                      className="flex-1 px-3 py-2 rounded-lg bg-elevated border border-border-subtle font-mono text-[13px] text-fg focus:outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={() => void handleShortcutSave()}
                      className="px-3.5 py-2 rounded-lg bg-accent hover:bg-accent-hover text-accent-on text-[12px] font-medium"
                    >
                      Apply
                    </button>
                  </div>
                  <p className="text-[11px] text-fg-muted">Triggered: {shortcutToggleCount} times</p>
                  {shortcutFeedback && (
                    <div
                      className={`px-3 py-2 rounded-lg text-[11px] font-mono border ${
                        shortcutFeedback.ok
                          ? "bg-online-subtle/40 border-online/40 text-online-text"
                          : "bg-danger-surface border-danger-border text-danger-text"
                      }`}
                    >
                      {shortcutFeedback.message}
                    </div>
                  )}
                </div>

                <section className="space-y-2.5 pt-2 border-t border-border-subtle">
                  <h3 className="text-[14px] font-semibold text-fg">Desktop &amp; Privacy</h3>
                  {([
                    ["minimize_to_tray_on_close", "Minimize to system tray on close"],
                    ["auto_mute_on_lock", "Auto-mute microphone on lock or sleep"],
                  ] as const).map(([key, label]) => (
                    <label key={key} className="flex items-center justify-between gap-3 text-sm text-fg">
                      {label}
                      <input type="checkbox" className="accent-accent w-4 h-4" checked={settings[key]}
                        onChange={e => void onUpdateSettings({ [key]: e.target.checked })} />
                    </label>
                  ))}
                </section>

                <div className="space-y-2.5 pt-2 border-t border-border-subtle">
                  <h3 className="text-[14px] font-semibold text-fg">
                    Appearance Theme
                  </h3>
                  <div className="grid grid-cols-2 gap-3">
                    {THEME_OPTIONS.map((opt) => {
                      const active = opt.id === themeId;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onSelectTheme(opt.id)}
                          className={`p-3 rounded-xl border text-left flex items-center gap-3 transition-colors ${
                            active
                              ? "bg-highest border-accent"
                              : "bg-elevated border-border-subtle hover:border-border-strong"
                          }`}
                        >
                          <span
                            className="w-8 h-8 rounded-full border border-border-strong flex items-center justify-center shrink-0"
                            style={{ backgroundColor: opt.swatchBg }}
                          >
                            <span
                              className="w-3 h-3 rounded-full"
                              style={{ backgroundColor: opt.swatchAccent }}
                            />
                          </span>
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-fg">
                              {opt.label}
                            </div>
                            <div className="text-[11px] text-fg-muted truncate">
                              {opt.description}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {tab === "network" && (
              <>
                <div className="flex items-center justify-between">
                  <h3 className="text-[14px] font-semibold text-fg">
                    Network Interface &amp; Security
                  </h3>
                  <button
                    type="button"
                    onClick={() => void onRefreshAdapters()}
                    className="inline-flex items-center gap-1 text-[11px] text-fg-secondary hover:text-fg"
                  >
                    <IconRefresh size={12} />
                    <span>Refresh</span>
                  </button>
                </div>

                <label className="block space-y-1.5">
                  <span className="text-[12px] text-fg-secondary">
                    Preferred Listening Interface (Host)
                  </span>
                  <select
                    value={settings.preferred_interface_ip ?? ""}
                    onChange={(e) =>
                      void onUpdateSettings({
                        preferred_interface_ip: e.target.value || null,
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle font-mono text-[12px] text-fg"
                  >
                    <option value="">Auto-select (Prefer VPN adapters)</option>
                    {adapters.map((a) => (
                      <option key={`${a.name}-${a.ip}`} value={a.ip}>
                        {a.vpn_name ? `[${a.vpn_name}] ` : a.is_radmin ? "[Radmin] " : ""}
                        {a.ip} — {a.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1.5">
                  <span className="text-[12px] text-fg-secondary">
                    TLS Certificate Mode
                  </span>
                  <select
                    value={settings.cert_mode}
                    onChange={(e) =>
                      void onUpdateSettings({
                        cert_mode: e.target.value as CertModeSetting,
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
                  >
                    <option value="persistent_device">
                      Persistent Device Certificate (recommended for reconnect)
                    </option>
                    <option value="ephemeral">
                      Ephemeral Per-Room Certificate (one-time fingerprint)
                    </option>
                  </select>
                </label>

                <label className="flex items-center justify-between gap-4 px-3.5 py-3 rounded-lg bg-elevated border border-border-subtle cursor-pointer">
                  <div>
                    <div className="text-[13px] font-medium text-fg">
                      Strict Subnet Only
                    </div>
                    <div className="text-[11px] text-fg-muted">
                      Only allow peers from the same VPN / LAN subnet to connect.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.strict_subnet_only}
                    onChange={(e) =>
                      void onUpdateSettings({
                        strict_subnet_only: e.target.checked,
                      })
                    }
                    className="accent-accent w-4 h-4"
                  />
                </label>
              </>
            )}
          </div>
        </div>

        <div className="h-13 px-5 border-t border-border-subtle bg-base/40 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-accent hover:bg-accent-hover text-accent-on text-[13px] font-medium"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
