import type { RoomChat } from "../../session/useRoomChat";
import { useI18n } from "../../i18n";
import { IconActivity, IconHeadphones, IconHeadphonesOff, IconMessage, IconMic, IconMicOff, IconMusic, IconRefresh, IconVolume } from "../Icons";
import type { VoiceRoomViewProps } from "./VoiceRoomView";

type VoiceDockProps = Pick<VoiceRoomViewProps,
  "roomState" | "stats" | "muted" | "deafened" | "muteShortcut" | "inputDevices" | "outputDevices" |
  "inputDeviceLost" | "outputDeviceLost" |
  "inputGain" | "outputVolume" | "onRefreshDevices" | "onChangeInputGain" | "onChangeOutputVolume" |
  "selectedInputId" | "selectedOutputId" | "onToggleMute" | "onToggleDeafen" |
  "onChangeInputDevice" | "onChangeOutputDevice" | "onOpenDiagnostics"
> & { chat?: RoomChat; onToggleShare?: () => void; showShare: boolean; localSharing: boolean; shareListening: boolean };

const smallButton = "grid size-8 shrink-0 place-items-center rounded-lg border border-border-subtle bg-elevated text-fg-secondary hover:bg-highest hover:text-fg";
const circle = "relative grid size-11 shrink-0 place-items-center rounded-full border transition-colors";
const neutral = "border-border-strong bg-elevated text-fg hover:bg-highest";
const active = "border-accent-ring bg-accent text-accent-on hover:bg-accent-hover";
const danger = "border-danger-border bg-danger-surface text-danger-text hover:bg-danger/25";
const warn = "border-warn-border bg-warn-surface text-warn-text";
const badge = "absolute -right-1 -top-1 rounded-full border border-surface px-1 text-[10px] leading-4 tabular-nums";

function DeviceControl({ kind, devices, selected, level, onDevice, onLevel }: {
  kind: "input" | "output";
  devices: MediaDeviceInfo[];
  selected: string | null;
  level: number;
  onDevice: (id: string | null) => Promise<void>;
  onLevel: (value: number) => void;
}) {
  const { t } = useI18n();
  const input = kind === "input";
  const deviceLabel = t(input ? "microphone" : "speakerOutput");
  const levelLabel = t(input ? "micInputGain" : "masterOutputVolume");
  const percent = `${Math.round(level * 100)}%`;
  const Icon = input ? IconMic : IconVolume;
  return <div className="flex min-w-0 items-center gap-1.5 @xl:gap-2">
    <Icon size={15} className="shrink-0 text-fg-muted" />
    <select aria-label={deviceLabel} title={deviceLabel} value={selected ?? ""}
      onChange={event => void onDevice(event.target.value || null)}
      className="h-8 min-w-0 flex-1 truncate rounded-md border border-border-subtle bg-elevated px-1.5 text-xs text-fg">
      <option value="">{t("systemDefault")}</option>
      {devices.map(device => <option key={device.deviceId} value={device.deviceId}>
        {device.label || t(input ? "micId" : "outputId", { id: device.deviceId.slice(0, 6) })}
      </option>)}
    </select>
    <input type="range" aria-label={levelLabel} aria-valuetext={percent} title={levelLabel}
      min={0} max={2} step={0.05} value={level}
      onChange={event => onLevel(event.target.valueAsNumber)}
      className="w-[23%] min-w-8 max-w-24 shrink-0 accent-accent" />
    <span className="w-[4ch] shrink-0 text-right font-mono text-[11px] tabular-nums text-fg-secondary">{percent}</span>
  </div>;
}

export function VoiceDock({
  roomState, stats, muted, deafened, muteShortcut, inputDevices, outputDevices, inputGain, outputVolume,
  onChangeInputGain, onChangeOutputVolume, onRefreshDevices, selectedInputId, selectedOutputId,
  onToggleMute, onToggleDeafen, onChangeInputDevice, onChangeOutputDevice, onOpenDiagnostics,
  chat, onToggleShare, showShare, localSharing, shareListening, inputDeviceLost, outputDeviceLost,
}: VoiceDockProps) {
  const { t } = useI18n();
  const alone = roomState.peers.length === 1;
  const sharingCount = roomState.audio_share?.active_sharers.length ?? 0;
  const shareHighlighted = showShare || localSharing || shareListening;
  const noMic = inputDeviceLost || inputDevices.length === 0;
  const noSpeaker = outputDeviceLost || outputDevices.length === 0;
  const micLabel = t("toggleMicrophoneShortcut", { shortcut: muteShortcut });
  const deafenLabel = t("toggleSpeakerDeafen");
  return (
    <footer className="@container shrink-0 space-y-2 border-t border-border-subtle bg-surface/90 px-3 py-2 backdrop-blur-sm">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 @xl:gap-4">
        <DeviceControl kind="input" devices={inputDevices} selected={selectedInputId} level={inputGain}
          onDevice={onChangeInputDevice} onLevel={onChangeInputGain} />
        <DeviceControl kind="output" devices={outputDevices} selected={selectedOutputId} level={outputVolume}
          onDevice={onChangeOutputDevice} onLevel={onChangeOutputVolume} />
        <button type="button" className={smallButton} aria-label={t("refreshDevices")}
          title={t("refreshDevices")} onClick={onRefreshDevices}><IconRefresh size={15} /></button>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`size-2 shrink-0 rounded-full ${stats.connectionState === "connected" || alone ? "bg-online" : "bg-warn"}`} />
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-fg">{t(roomState.role === "host" ? "hostingRoom" : "connected")}</div>
            <div className="truncate font-mono text-[11px] text-fg-muted">
              {alone ? t("waitingForPeers") : `ICE: ${stats.iceConnectionState}`}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 @xl:gap-3">
          <button type="button" aria-label={micLabel} title={micLabel} aria-pressed={muted} onClick={onToggleMute}
            className={`${circle} ${noMic ? warn : muted ? danger : active}`}>
            {muted ? <IconMicOff size={19} /> : <IconMic size={19} />}
          </button>
          <button type="button" aria-label={deafenLabel} title={deafenLabel} aria-pressed={deafened} onClick={onToggleDeafen}
            className={`${circle} ${noSpeaker ? warn : deafened ? danger : active}`}>
            {deafened ? <IconHeadphonesOff size={19} /> : <IconHeadphones size={19} />}
          </button>
          {onToggleShare && <button type="button" aria-label={t("shareAudio")} title={t("shareAudio")}
            aria-description={sharingCount > 0 ? t("shareAudioCount", { count: sharingCount }) : undefined}
            aria-expanded={showShare} aria-controls="audio-share-panel" onClick={onToggleShare}
            className={`${circle} ${shareHighlighted ? active : neutral}`}>
            <IconMusic size={19} />
            {sharingCount > 0 && <span className={`${badge} bg-online-subtle text-online-text`}>{sharingCount}</span>}
          </button>}
          {chat && <button type="button" aria-label={t("roomChat")} title={t("roomChat")}
            aria-description={chat.unreadCount > 0
              ? t(chat.unreadMentions ? "chatUnreadWithMentions" : "chatUnreadMessages", { count: chat.unreadCount })
              : undefined}
            aria-expanded={chat.chatOpen} aria-controls="room-chat-panel" onClick={chat.toggle}
            className={`${circle} ${chat.chatOpen ? active : neutral}`}>
            <IconMessage size={19} />
            {chat.unreadCount > 0 && <span className={`${badge} ${chat.unreadMentions ? "bg-accent text-accent-on" : "bg-highest text-fg"}`}>
              {chat.unreadMentions > 0 && "@"}{chat.unreadCount}
            </span>}
          </button>}
        </div>
        <button type="button" className={`${smallButton} justify-self-end`} aria-label={t("openMonitoringDiagnostics")}
          title={t("openMonitoringDiagnostics")} onClick={onOpenDiagnostics}><IconActivity size={15} /></button>
      </div>
    </footer>
  );
}
