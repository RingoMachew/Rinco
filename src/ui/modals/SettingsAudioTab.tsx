import { useI18n } from "../../i18n";
import { SoundSettings } from "./SoundSettings";
import { IconRefresh } from "../Icons";
import type { SettingsModalProps } from "./SettingsModal";


export function SettingsAudioTab({
  settings,
  inputDevices,
  outputDevices,
  onUpdateSettings,
  canPreview,
  preview,
  onSoundName,
  onChangeInputDevice,
  onChangeOutputDevice,
  onChangeInputGain,
  onChangeOutputVolume,
  onRefreshDevices,
}: Pick<SettingsModalProps,
  "settings" |
  "inputDevices" |
  "outputDevices" |
  "onUpdateSettings" |
  "canPreview" |
  "preview" |
  "onSoundName" |
  "onChangeInputDevice" |
  "onChangeOutputDevice" |
  "onChangeInputGain" |
  "onChangeOutputVolume" |
  "onRefreshDevices"
>) {
  const { t } = useI18n();
  return (
    <>
      <SoundSettings settings={settings} canPreview={canPreview} preview={preview} onName={onSoundName}
        setEnabled={enabled => void onUpdateSettings({ sound_effects_enabled: enabled })} />
      <div className="flex items-center justify-between">
        <h3 className="text-[14px] font-semibold text-fg">
          {t("audioDevicesGain")}
        </h3>
        <button
          type="button"
          onClick={() => void onRefreshDevices()}
          className="inline-flex items-center gap-1 text-[11px] text-fg-secondary hover:text-fg"
        >
          <IconRefresh size={12} />
          <span>{t("refresh")}</span>
        </button>
      </div>

      <label className="block space-y-1.5">
        <span className="text-[12px] text-fg-secondary">{t("inputDevice")}</span>
        <select
          value={settings.input_device_id ?? ""}
          onChange={async (e) => {
            const val = e.target.value || null;
            await onUpdateSettings({ input_device_id: val });
            await onChangeInputDevice(val);
          }}
          className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
        >
          <option value="">{t("systemDefaultMicrophone")}</option>
          {inputDevices.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || t("micId", { id: d.deviceId.slice(0, 8) })}
            </option>
          ))}
        </select>
      </label>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-fg-secondary">{t("inputGain")}</span>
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
        <span className="text-[12px] text-fg-secondary">{t("outputDevice")}</span>
        <select
          value={settings.output_device_id ?? ""}
          onChange={async (e) => {
            const val = e.target.value || null;
            await onUpdateSettings({ output_device_id: val });
            await onChangeOutputDevice(val);
          }}
          className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
        >
          <option value="">{t("systemDefaultSpeaker")}</option>
          {outputDevices.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || t("outputId", { id: d.deviceId.slice(0, 8) })}
            </option>
          ))}
        </select>
      </label>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-fg-secondary">{t("outputVolume")}</span>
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
            {t("unmuteMicrophoneAutomaticallyOnJoin")}
          </div>
          <div className="text-[11px] text-fg-muted">
            {t("keepOffIfYouPreferJoining")}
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
          {t("audioProcessing")}
        </h4>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {[
            {
              key: "echo_cancellation" as const,
              label: t("echoCancellationAec"),
              val: settings.echo_cancellation,
            },
            {
              key: "noise_suppression" as const,
              label: t("noiseSuppressionNs"),
              val: settings.noise_suppression,
            },
            {
              key: "auto_gain_control" as const,
              label: t("autoGainControlAgc"),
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
              {t("opusLowLatency10msFec")}
            </div>
            <div className="text-[11px] text-fg-muted">
              {t("injectsMinptime10Useinbandfec1Stereo")}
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
            <span className="text-fg-secondary">{t("playoutDelayHint")}</span>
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
  );
}
