import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AppSettings } from "../session/types";

const DEFAULT_SETTINGS: AppSettings = {
  allow_friends_password_bypass: false,
  language: "en",
  sound_effects_enabled: true,
  custom_join_sound_name: null,
  preferred_interface_ip: null,
  input_device_id: null,
  output_device_id: null,
  mute_shortcut: "Ctrl+Shift+M",
  cert_mode: "persistent_device",
  input_gain: 1.0,
  output_volume: 1.0,
  default_unmuted_on_join: true,
  minimize_to_tray_on_close: true,
  close_action: "ask",
  auto_mute_on_lock: true,
  max_room_members: 10,
  nickname: "",
  strict_subnet_only: true,
  echo_cancellation: true,
  noise_suppression: true,
  auto_gain_control: true,
  opus_low_latency: true,
  playout_delay_ms: 20,
};

function sanitizeSettings(raw: Partial<AppSettings>): AppSettings {
  const merged: AppSettings = { ...DEFAULT_SETTINGS, ...raw };
  const inputGain = Number.isFinite(merged.input_gain)
    ? Math.min(2.0, Math.max(0.0, merged.input_gain))
    : 1.0;
  const outputVolume = Number.isFinite(merged.output_volume)
    ? Math.min(2.0, Math.max(0.0, merged.output_volume))
    : 1.0;
  const maxMembers = Number.isFinite(merged.max_room_members)
    ? Math.min(10, Math.max(2, Math.round(merged.max_room_members)))
    : 10;
  const nickname = String(merged.nickname ?? "").trim().slice(0, 24);
  return {
    ...merged,
    language: merged.language === "zh-CN" ? "zh-CN" : "en",
    input_gain: inputGain,
    output_volume: outputVolume,
    default_unmuted_on_join: Boolean(merged.default_unmuted_on_join),
    max_room_members: maxMembers,
    nickname,
    strict_subnet_only:
      raw.strict_subnet_only === undefined ? true : Boolean(merged.strict_subnet_only),
    echo_cancellation:
      raw.echo_cancellation === undefined ? true : Boolean(merged.echo_cancellation),
    noise_suppression:
      raw.noise_suppression === undefined ? true : Boolean(merged.noise_suppression),
    auto_gain_control:
      raw.auto_gain_control === undefined ? true : Boolean(merged.auto_gain_control),
    opus_low_latency:
      raw.opus_low_latency === undefined ? true : Boolean(merged.opus_low_latency),
    playout_delay_ms: Number.isFinite(merged.playout_delay_ms)
      ? Math.min(200, Math.max(0, Math.round(merged.playout_delay_ms)))
      : 20,
  };
}

export function useSettings(
  onMuteToggleShortcut?: (fromShortcut: boolean) => void,
  onLog?: (level: "info" | "warn" | "error", source: string, msg: string) => void,
) {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void invoke<AppSettings>("cmd_load_settings")
      .then((res) => {
        if (active) {
          setSettings(sanitizeSettings(res));
          setLoaded(true);
        }
      })
      .catch((err) => {
        onLog?.("warn", "settings", `读取配置失败，使用默认值: ${String(err)}`);
        if (active) setLoaded(true);
      });

    return () => {
      active = false;
    };
  }, [onLog]);

  useEffect(() => {
    if (!onMuteToggleShortcut) return;
    const unlistenPromise = listen<string>("desktop://mute-toggle", ({ payload }) => {
      onMuteToggleShortcut(payload !== "tray");
    });
    return () => {
      void unlistenPromise.then((u) => u());
    };
  }, [onMuteToggleShortcut]);

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>, requireSaved = false) => {
      const next = sanitizeSettings({ ...settings, ...patch });
      setSettings(next);
      try {
        await invoke("cmd_save_settings", { settings: next });
      } catch (err) {
        onLog?.("error", "settings", `保存配置失败: ${String(err)}`);
        if (requireSaved) {
          setSettings(prev => {
            const rollback = { ...prev };
            for (const key of Object.keys(patch) as (keyof AppSettings)[]) {
              if (prev[key] === next[key]) Object.assign(rollback, { [key]: settings[key] });
            }
            return rollback;
          });
          throw err;
        }
      }
      return next;
    },
    [settings, onLog],
  );

  const applyMuteShortcut = useCallback(
    async (shortcut: string) => {
      const registered = await invoke<string>("cmd_set_mute_shortcut", {
        shortcut,
      });
      setSettings((prev) => ({ ...prev, mute_shortcut: registered }));
      onLog?.("info", "desktop", `全局静音快捷键已更新为: ${registered}`);
      return registered;
    },
    [onLog],
  );

  return {
    settings,
    rememberCloseAction: (action: AppSettings["close_action"]) => setSettings(prev => ({ ...prev, close_action: action })),
    setCustomSoundName: (name: string | null) => setSettings(prev => ({ ...prev, custom_join_sound_name: name })),
    loaded,
    updateSettings,
    applyMuteShortcut,
  };
}
