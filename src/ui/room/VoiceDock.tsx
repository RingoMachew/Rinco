import { useI18n } from "../../i18n";
import { useState } from "react";
import type { RoomStateSnapshot, VoiceStatsSnapshot } from "../../session/types";
import {
  IconActivity,
  IconHeadphones,
  IconHeadphonesOff,
  IconMic,
  IconMicOff,
  IconSliders,
} from "../Icons";

interface VoiceDockProps {
  roomState: RoomStateSnapshot;
  stats: VoiceStatsSnapshot;
  muted: boolean;
  deafened: boolean;
  muteShortcut: string;
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  inputGain: number;
  outputVolume: number;
  onRefreshDevices: () => void;
  onChangeInputGain: (value: number) => void;
  onChangeOutputVolume: (value: number) => void;
  selectedInputId: string | null;
  selectedOutputId: string | null;
  onToggleMute: () => void;
  onToggleDeafen: () => void;
  onChangeInputDevice: (id: string | null) => Promise<void>;
  onChangeOutputDevice: (id: string | null) => Promise<void>;
  onOpenDiagnostics: () => void;
}

export function VoiceDock({
  roomState,
  stats,
  muted,
  deafened,
  muteShortcut,
  inputDevices,
  outputDevices,
  inputGain,
  outputVolume,
  onChangeInputGain,
  onChangeOutputVolume,
  onRefreshDevices,
  selectedInputId,
  selectedOutputId,
  onToggleMute,
  onToggleDeafen,
  onChangeInputDevice,
  onChangeOutputDevice,
  onOpenDiagnostics,
}: VoiceDockProps) {
  const { t } = useI18n();
  const [showDeviceMenu, setShowDeviceMenu] = useState(false);

  return (
    <footer className="h-[72px] shrink-0 px-5 border-t border-border-subtle bg-surface/90 backdrop-blur-sm flex items-center justify-between gap-4 relative">
      <div className="flex items-center gap-2.5 min-w-0 w-44">
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            stats.connectionState === "connected" || roomState.peers.length === 1
              ? "bg-online"
              : "bg-warn"
          }`}
        />
        <div className="min-w-0">
          <div className="text-[12px] font-medium text-fg truncate">
            {roomState.role === "host" ? t("hostingRoom") : t("connected")}
          </div>
          <div className="text-[11px] text-fg-muted font-mono truncate">
            {roomState.peers.length === 1
              ? t("waitingForPeers")
              : `ICE: ${stats.iceConnectionState}`}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex flex-col items-center">
          <button
            type="button"
            onClick={onToggleMute}
            title={t("toggleMicrophoneShortcut", { shortcut: muteShortcut })}
            className={`w-11 h-11 rounded-full inline-flex items-center justify-center border transition-all ${
              muted
                ? "bg-danger-surface border-danger-border text-danger-text hover:bg-danger/25"
                : "bg-accent border-accent-ring text-accent-on hover:bg-accent-hover"
            }`}
          >
            {muted ? <IconMicOff size={19} /> : <IconMic size={19} />}
          </button>
          <span className="text-[10px] font-mono text-fg-muted mt-0.5">
            {muteShortcut}
          </span>
        </div>

        <div className="flex flex-col items-center">
          <button
            type="button"
            onClick={onToggleDeafen}
            title={t("toggleSpeakerDeafen")}
            className={`w-11 h-11 rounded-full inline-flex items-center justify-center border transition-all ${
              deafened
                ? "bg-warn-surface border-warn-border text-warn-text"
                : "bg-elevated border-border-strong text-fg hover:bg-highest"
            }`}
          >
            {deafened ? (
              <IconHeadphonesOff size={19} />
            ) : (
              <IconHeadphones size={19} />
            )}
          </button>
          <span className="text-[10px] text-fg-muted mt-0.5">
            {deafened ? t("deafened") : t("audio")}
          </span>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 w-44">
        <button
          type="button"
          onClick={() => setShowDeviceMenu((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-highest border border-border-subtle text-[12px] text-fg-secondary hover:text-fg transition-colors"
          title={t("quickAudioDeviceSelector")}
        >
          <IconSliders size={14} />
          <span>{t("devices")}</span>
        </button>

        <button
          type="button"
          onClick={onOpenDiagnostics}
          className="w-8 h-8 rounded-lg inline-flex items-center justify-center bg-elevated hover:bg-highest border border-border-subtle text-fg-secondary hover:text-fg transition-colors"
          title={t("openMonitoringDiagnostics")}
        >
          <IconActivity size={15} />
        </button>
      </div>

      {showDeviceMenu && (
        <div className="absolute right-5 bottom-[78px] z-30 w-72 rounded-xl bg-surface border border-border-strong shadow-2xl p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-fg">
              {t("quickAudioDevices")}
            </span>
            <button type="button" onClick={onRefreshDevices}
              className="ml-auto mr-2 text-[11px] text-fg-secondary hover:text-fg">{t("refreshDevices")}</button>
            <button
              type="button"
              onClick={() => setShowDeviceMenu(false)}
              className="text-[11px] text-fg-muted hover:text-fg"
            >
              {t("close")}
            </button>
          </div>
          <label className="block space-y-1">
            <span className="text-[11px] text-fg-secondary">{t("microphone")}</span>
            <select
              value={selectedInputId ?? ""}
              onChange={(e) => void onChangeInputDevice(e.target.value || null)}
              className="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-border-subtle text-[12px] text-fg"
            >
              <option value="">{t("systemDefault")}</option>
              {inputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || t("micId", { id: d.deviceId.slice(0, 6) })}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] text-fg-secondary">{t("speakerOutput")}</span>
            <select
              value={selectedOutputId ?? ""}
              onChange={(e) => void onChangeOutputDevice(e.target.value || null)}
              className="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-border-subtle text-[12px] text-fg"
            >
              <option value="">{t("systemDefault")}</option>
              {outputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || t("outputId", { id: d.deviceId.slice(0, 6) })}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1 text-[11px] text-fg-secondary">
            <span className="flex justify-between">{t("micInputGain")}<span className="font-mono">{Math.round(inputGain * 100)}%</span></span>
            <input type="range" min={0} max={2} step={0.05} value={inputGain}
              onChange={(event) => onChangeInputGain(event.target.valueAsNumber)} className="w-full accent-accent" />
          </label>
          <label className="block space-y-1 text-[11px] text-fg-secondary">
            <span className="flex justify-between">{t("masterOutputVolume")}<span className="font-mono">{Math.round(outputVolume * 100)}%</span></span>
            <input type="range" min={0} max={2} step={0.05} value={outputVolume}
              onChange={(event) => onChangeOutputVolume(event.target.valueAsNumber)} className="w-full accent-accent" />
          </label>
        </div>
      )}
    </footer>
  );
}
