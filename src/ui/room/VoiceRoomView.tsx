import { CopyChannelName } from "../CopyChannelName";
import { AvatarSettings } from "../modals/AvatarSettings";
import { formatChannelInviteBundle } from "../../session/channelInvite";
import { AvatarImage } from "../AvatarImage";
import { useI18n } from "../../i18n";
import type { MemberReportEvent, MemberReportMetrics } from "../../session/types";
import { useSpeakingMembers } from "../../voice/speaking";
import { reportMetrics, metricSummary } from "../../session/memberReport";
import { ReportIssueModal } from "../modals/ReportIssueModal";
import { useEffect, useMemo, useState } from "react";
import type {
  NetworkAdapterInfo,
  NetworkStatusEvent,
  PeerSummary,
  RoomStateSnapshot,
  VoiceStatsSnapshot,
} from "../../session/types";
import { evaluateMediaPath } from "../../voice/mediaPath";
import type { IceRestartFeedback } from "../../voice/webrtc";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconCrown,
  IconHash,
  IconHeadphonesOff,
  IconLock,
  IconLogOut,
  IconMessage,
  IconMic,
  IconMicOff,
  IconVolume,
} from "../Icons";
import type { ThemeOption } from "../theme";
import { WaveformChart } from "../WaveformChart";
import { VoiceDock } from "./VoiceDock";
import { FriendRequests } from "../friends/FriendsView";
import { FriendBypassToggle, type FriendBypassProps } from "../friends/FriendBypassToggle";
import type { FriendsState } from "../../session/useFriends";

import { ChatPanel } from "./ChatPanel";
import { AudioSharePanel, type ShareControls } from "./AudioSharePanel";
import type { RoomChat } from "../../session/useRoomChat";

interface VoiceRoomViewProps {
  shareControls: ShareControls;
  onBlockShare: (id: string, blocked: boolean) => void;
  channelPicture?: string;
  onPicture: (data: string | null) => Promise<void>;
  avatars: Map<string, string>;
  chat: RoomChat;
  friends: FriendsState;
  friendBypass: FriendBypassProps;
  latestReport?: MemberReportEvent;
  reportUnavailable: boolean;
  onSendReport: (note: string, metrics: MemberReportMetrics) => Promise<void>;
  onViewReports: () => void;
  onDismissReport: () => void;
  onTransferHost: () => void;
  transferPending: boolean;
  onShowCount: (show: boolean) => void;
  channelDisplayName?: string;
  roomState: RoomStateSnapshot;
  stats: VoiceStatsSnapshot;
  adapters: NetworkAdapterInfo[];
  networkStatus: NetworkStatusEvent;
  muted: boolean;
  deafened: boolean;
  muteShortcut: string;
  peerVolumes: Record<string, number>;
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  inputGain: number;
  outputVolume: number;
  onRefreshDevices: () => void;
  onChangeInputGain: (value: number) => void;
  onChangeOutputVolume: (value: number) => void;
  selectedInputId: string | null;
  selectedOutputId: string | null;
  iceRestartState: IceRestartFeedback;
  theme: ThemeOption;
  sampleInputAmplitude: () => number;
  sampleMemberAmplitude: (id: string, local: boolean) => number;
  sampleOutputAmplitude: () => number;
  onToggleMute: () => void;
  onToggleDeafen: () => void;
  onSetPeerVolume: (peerId: string, volume: number) => void;
  onSetMaxMembers: (n: number) => Promise<void>;
  onChangeInputDevice: (id: string | null) => Promise<void>;
  onChangeOutputDevice: (id: string | null) => Promise<void>;
  onLeaveRoom: () => Promise<void>;
  onOpenDiagnostics: () => void;
}

const CAPACITY_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10];

export function VoiceRoomView({
  avatars, chat, friends, friendBypass,
  shareControls, onBlockShare,
  latestReport, reportUnavailable, onSendReport, onViewReports, onDismissReport,
  channelDisplayName, channelPicture, onPicture, onShowCount,
  transferPending,
  onTransferHost,
  roomState,
  stats,
  adapters,
  networkStatus,
  muted,
  deafened,
  muteShortcut,
  peerVolumes,
  inputDevices,
  outputDevices,
  inputGain,
  outputVolume,
  onChangeInputGain,
  onChangeOutputVolume,
  onRefreshDevices,
  selectedInputId,
  selectedOutputId,
  iceRestartState,
  theme,
  sampleInputAmplitude,
  sampleMemberAmplitude,
  sampleOutputAmplitude,
  onToggleMute,
  onToggleDeafen,
  onSetPeerVolume,
  onSetMaxMembers,
  onChangeInputDevice,
  onChangeOutputDevice,
  onLeaveRoom,
  onOpenDiagnostics,
}: VoiceRoomViewProps) {
  const { language, t } = useI18n();
  const [reportOpen, setReportOpen] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const supportsShare = roomState.role === "host" || !!roomState.audio_share;
  const sharingCount = roomState.audio_share?.active_sharers.length ?? 0;
  const speaking = useSpeakingMembers(roomState, muted, sampleMemberAmplitude);
  useEffect(() => { setReportOpen(false); }, [
    roomState.host_instance_id, roomState.channel_id, roomState.local_peer_id, roomState.active,
  ]);
  const [copied, setCopied] = useState(false);
  const supportsChat = roomState.role === "host" || roomState.peers.some(p => p.role === "host" && p.capabilities?.includes("room_chat_v1"));
  const [showPathDetail, setShowPathDetail] = useState(false);

  const peerStatsMap = useMemo(() => {
    const map = new Map<string, VoiceStatsSnapshot["peerStats"][number]>();
    for (const p of stats.peerStats) {
      map.set(p.peerId, p);
    }
    return map;
  }, [stats.peerStats]);

  const primaryRtt =
    stats.selectedCandidatePair?.currentRoundTripTimeMs ?? roomState.last_rtt_ms;

  const mediaPath = useMemo(
    () => evaluateMediaPath(roomState, stats, adapters, networkStatus, language),
    [roomState, stats, adapters, networkStatus, language],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopyInvite = async () => {
    if (!roomState.invite_code) return;
    await navigator.clipboard.writeText(roomState.mode === "persistent"
      ? formatChannelInviteBundle(roomState.channel_id, roomState.invite_code) : roomState.invite_code);
    setCopied(true);
  };

  const titleLabel =
    channelDisplayName || roomState.channel_id || t("voiceRoom");
  const isPersistent = roomState.mode === "persistent";
  const hasRemotePeers = roomState.peers.length > 1;

  const pathBadgeStyle =
    mediaPath.status === "verified_radmin"
      ? "bg-online-subtle text-online-text"
      : mediaPath.status === "unverified"
        ? "bg-warn-surface text-warn-text border border-warn-border"
        : mediaPath.status === "network_changed"
          ? "bg-danger-surface text-danger-text border border-danger-border"
          : "bg-elevated text-fg-secondary border border-border-subtle";

  const pathDotColor =
    mediaPath.status === "verified_radmin"
      ? "bg-online"
      : mediaPath.status === "unverified"
        ? "bg-warn"
        : mediaPath.status === "network_changed"
          ? "bg-danger"
          : "bg-fg-muted";

  const pathBadgeText =
    mediaPath.status === "verified_radmin"
      ? mediaPath.label
      : mediaPath.status === "unverified"
        ? t("pathUnverified")
        : mediaPath.status === "connecting"
          ? t("connecting")
          : mediaPath.status === "network_changed"
            ? t("networkChanged")
            : t("waiting");

  return (
    <div className="h-full flex flex-col min-h-0">
      <header className="h-14 shrink-0 px-5 border-b border-border-subtle bg-base flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {isPersistent && <IconHash size={15} className="text-fg-muted shrink-0" />}
          <h1 className="text-[15px] font-semibold text-fg truncate font-mono">
            {titleLabel}
          </h1>
          {isPersistent && <CopyChannelName name={titleLabel}/>}

          {roomState.role === "host" ? (
            <label
              title={t("adjustRoomCapacity210")}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-elevated border border-border-subtle text-[11px] font-mono tabular-nums text-fg-secondary shrink-0"
            >
              <span>{roomState.peers.length} /</span>
              <select
                aria-label={t("maxRoomMembers")}
                value={roomState.max_members}
                onChange={(e) => void onSetMaxMembers(Number(e.target.value))}
                className="bg-transparent text-fg font-mono focus:outline-none cursor-pointer"
              >
                {CAPACITY_OPTIONS.map((n) => (
                  <option
                    key={n}
                    value={n}
                    disabled={n < roomState.peers.length}
                    className="bg-surface text-fg"
                  >
                    {n}
                  </option>
                ))}
              </select>
            </label>
          ) : roomState.show_member_count !== false && (
            <span className="px-2 py-0.5 rounded-full bg-elevated border border-border-subtle text-[11px] font-mono tabular-nums text-fg-secondary shrink-0">
              {roomState.peers.length} / {roomState.max_members}
            </span>
          )}

          {isPersistent && (
            <span className="px-2 py-0.5 rounded-full bg-elevated border border-border-subtle text-[11px] text-fg-secondary shrink-0">
              {t("persistent")}
            </span>
          )}

          {roomState.password_protected && (
            <span
              title={t("passwordProtectedRoom")}
              className="text-fg-muted inline-flex items-center"
            >
              <IconLock size={13} />
            </span>
          )}

          <button
            type="button"
            onClick={() => setShowPathDetail((v) => !v)}
            title={mediaPath.detail}
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums shrink-0 transition-opacity hover:opacity-90 ${pathBadgeStyle}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${pathDotColor}`} />
            {primaryRtt !== null ? `${Math.round(primaryRtt)} ms` : "-- ms"} · {pathBadgeText}
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {roomState.active && roomState.role === "peer" && <button type="button"
            className="rounded-lg border border-border-subtle px-3 py-1.5 text-xs" onClick={() => setReportOpen(true)}>{t("reportIssue")}</button>}
          {roomState.invite_code && (
            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-elevated hover:bg-highest border border-border-subtle text-[12px] font-medium text-fg transition-colors"
            >
              {copied ? <IconCheck size={13} className="text-online" /> : <IconCopy size={13} />}
              <span>{copied ? t("copied") : t(roomState.mode === "persistent" ? "copyChannelInvite" : "copyInvite")}</span>
            </button>
          )}

          {roomState.role === "host" && (
            <button
              type="button"
              onClick={onTransferHost}
              disabled={roomState.peers.length < 2 || transferPending}
              className="px-2.5 py-1.5 rounded-lg text-[12px] font-medium text-fg-secondary hover:text-fg hover:bg-elevated transition-colors"
              title={roomState.peers.length < 2 ? t("anotherMemberMustBeOnline") : t("transferThisRoomToAnotherMember")}
            >
              {t("transferHost")}
            </button>
          )}

          {supportsShare && <button type="button" aria-expanded={showShare} aria-controls="audio-share-panel"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle px-2 py-1.5 text-xs"
            onClick={() => setShowShare(value => !value)}>{t("shareAudio")}
            {sharingCount > 0 && <span className="rounded-full bg-online-subtle px-1.5 text-online-text">{sharingCount}</span>}
          </button>}
          {supportsChat && <button type="button" onClick={chat.toggle} aria-expanded={chat.chatOpen}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle px-2 py-1.5 text-xs text-fg">
            <IconMessage size={14} />{t("roomChat")}
            {chat.unreadCount > 0 && <span className="rounded-full bg-highest px-1.5">{chat.unreadCount}</span>}
          </button>}

          <button
            type="button"
            onClick={() => void onLeaveRoom()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-danger-surface hover:bg-danger/25 border border-danger-border text-danger-text text-[12px] font-medium transition-colors"
          >
            <IconLogOut size={13} />
            <span>{t("leave")}</span>
          </button>
        </div>
      </header>
      {showShare && supportsShare && <AudioSharePanel key={roomState.host_instance_id} room={roomState} friends={friends} controls={shareControls}/>}
      {isPersistent && roomState.role === "host" && <div className="flex flex-wrap items-center gap-4 border-b border-border-subtle px-5 py-2 text-xs">
        <AvatarSettings channel src={channelPicture} onSave={onPicture}/>
        <label className="flex items-center gap-2"><input type="checkbox" checked={roomState.show_member_count !== false}
          onChange={e => onShowCount(e.target.checked)}/>{t("showMemberCount")}</label>
      </div>}
      {roomState.role === "host" && <div className="border-b border-border-subtle px-5 py-2">
        <FriendBypassToggle {...friendBypass} />
      </div>}
      <FriendRequests model={friends} />

      {reportOpen && roomState.active && roomState.role === "peer" && <ReportIssueModal
        metrics={reportMetrics(stats, primaryRtt, mediaPath.status)} unavailable={reportUnavailable}
        onSend={onSendReport} onClose={() => setReportOpen(false)}/>}
      {roomState.role === "host" && latestReport && <aside role="status"
        className="flex items-center justify-between gap-3 border-b border-warn-border bg-warn-surface px-5 py-2 text-xs text-warn-text">
        <div className="min-w-0 break-words"><strong>{latestReport.from_nickname}</strong> · {latestReport.note || t("issueReported")}
          <div>{metricSummary(latestReport.metrics, language)}</div></div>
        <button className="shrink-0" onClick={onViewReports}>{t("viewInDiagnostics")}</button>
        <button onClick={onDismissReport}>{t("dismiss")}</button>
      </aside>}
      {showPathDetail && (
        <div
          className={`px-5 py-2 border-b text-[12px] flex items-center justify-between gap-3 shrink-0 ${
            mediaPath.status === "unverified"
              ? "bg-warn-surface border-warn-border text-warn-text"
              : "bg-elevated border-border-subtle text-fg-secondary"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <IconAlert size={14} className="shrink-0" />
            <span className="truncate">
              <strong>{mediaPath.label}:</strong> {mediaPath.detail}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowPathDetail(false)}
            className="text-[11px] opacity-75 hover:opacity-100 shrink-0"
          >
            {t("hide")}
          </button>
        </div>
      )}

      {iceRestartState.status !== "idle" && iceRestartState.message && (
        <div className="px-5 py-1.5 bg-elevated border-b border-border-subtle text-[11px] text-fg-secondary font-mono">
          {t("iceRecovery", { status: t(iceRestartState.status),
            message: iceRestartState.peerId
              ? t(iceRestartState.status === "restarting" ? "iceReconnecting" : iceRestartState.status === "succeeded" ? "iceRestored" : "iceFailed", { peer: iceRestartState.peerId })
              : t("recoveryExhausted") })}
        </div>
      )}

      <div className="relative flex-1 flex min-h-0 overflow-hidden">
        <div className="flex-1 flex flex-col min-h-0 min-w-0">
          <div className="flex-1 overflow-y-auto p-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5 max-w-5xl mx-auto">
              {roomState.peers.map((peer: PeerSummary) => {
                const isSelf = peer.peer_id === roomState.local_peer_id;
                const isHost = peer.role === "host";
                const pStats = peerStatsMap.get(peer.peer_id);
                const rtt = isSelf ? primaryRtt : pStats?.rttMs ?? null;
                const vol = peerVolumes[peer.peer_id] ?? 1.0;
                const friend = !isSelf && peer.device_fp ? friends.byFingerprint.get(peer.device_fp) : undefined;
                const displayName = friend?.note || peer.nickname || peer.peer_id.slice(0, 8);
                const image = avatars.get(peer.avatar_hash ?? "");
                const canRequest = !isSelf && !friend && /^[0-9a-f]{64}$/.test(peer.device_fp ?? "") &&
                  peer.device_fp !== friends.myCard?.device_fp && peer.capabilities.includes("friends_v1");
                const isMicMuted = isSelf ? muted : peer.is_mic_muted;
                const isDeaf = isSelf ? deafened : peer.is_deafened;
                const isConnected = isSelf || pStats?.connectionState === "connected";

                return (
                  <div
                    key={peer.peer_id}
                    className="rounded-xl bg-surface border border-border-subtle p-4 flex flex-col justify-between gap-4 hover:border-border-strong transition-colors"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-10 h-10 rounded-full flex items-center justify-center text-[14px] font-semibold uppercase shrink-0 border-2 transition-shadow duration-150 ${
                            !isMicMuted && !peer.is_mic_muted && speaking.has(peer.peer_id)
                              ? "ring-2 ring-online shadow-[0_0_12px_var(--color-online)]" : ""
                          } ${
                            !isMicMuted && isConnected
                              ? "border-online bg-online-subtle/40 text-fg"
                              : "border-border-strong bg-elevated text-fg-secondary"
                          }`}
                        >
                          <AvatarImage key={image} src={image} name={displayName} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[13px] font-semibold text-fg truncate">
                              {displayName}
                            </span>
                            {friend && <span className="rounded bg-online-subtle px-1.5 text-[10px] text-online-text">{t("friendBadge")}</span>}
                            {isSelf && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-elevated text-fg-muted">
                                {t("you")}
                              </span>
                            )}
                            {isHost && (
                              <span
                                title={t("roomHost")}
                                className="text-warn inline-flex items-center"
                              >
                                <IconCrown size={13} />
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-fg-muted font-mono truncate">
                            {friend?.note && peer.nickname && <span>{peer.nickname} · </span>}
                            {isSelf
                              ? roomState.listen_addr || t("local")
                              : pStats?.connectionState || "connecting"}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-col items-end gap-1.5 shrink-0">
                        <span className="font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded bg-elevated border border-border-subtle text-fg-secondary">
                          {rtt !== null ? `${Math.round(rtt)} ms` : "-- ms"}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {isMicMuted ? (
                            <IconMicOff size={13} className="text-danger" />
                          ) : (
                            <IconMic size={13} className="text-online" />
                          )}
                          {isDeaf && (
                            <IconHeadphonesOff size={13} className="text-warn" />
                          )}
                        </div>
                      </div>
                    </div>

                    {canRequest && <button className="self-start rounded border border-border-subtle px-2 py-1 text-xs hover:bg-elevated disabled:opacity-50"
                      disabled={roomState.signaling_reconnecting || friends.pendingOutgoingPeerIds.has(peer.peer_id)}
                      onClick={() => void friends.sendFriendRequest(peer.peer_id)}>
                      {t(friends.pendingOutgoingPeerIds.has(peer.peer_id) ? "friendPending" : "addFriend")}
                    </button>}
                    {roomState.role === "host" && !isSelf && <button type="button"
                      className="self-start rounded border border-border-subtle px-2 py-1 text-xs hover:bg-elevated"
                      onClick={() => onBlockShare(peer.peer_id, !roomState.audio_share?.blocked_peer_ids.includes(peer.peer_id))}>
                      {t(roomState.audio_share?.blocked_peer_ids.includes(peer.peer_id) ? "allowShare" : "blockShare")}
                    </button>}
                    {!isSelf ? (
                      <div className="flex items-center gap-2 pt-1 border-t border-border-subtle">
                        <IconVolume size={13} className="text-fg-muted shrink-0" />
                        <input
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          value={vol}
                          onChange={(e) =>
                            onSetPeerVolume(peer.peer_id, Number(e.target.value))
                          }
                          aria-label={t("volumeForName", { name: displayName })}
                          className="flex-1 accent-accent h-1 cursor-pointer"
                        />
                        <span className="font-mono text-[11px] tabular-nums text-fg-muted w-9 text-right">
                          {Math.round(vol * 100)}%
                        </span>
                      </div>
                    ) : (
                      <div className="pt-1 border-t border-border-subtle flex items-center justify-between text-[11px] text-fg-muted">
                        <span>{isMicMuted ? t("microphoneMuted") : t("voiceActive")}</span>
                        <span className="font-mono">{muteShortcut}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="shrink-0 px-5 pb-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-w-5xl mx-auto">
              <WaveformChart
                title={t("localMicInput6s")}
                sampleFn={sampleInputAmplitude}
                active={roomState.active}
                inactiveState={muted ? "muted" : null}
                strokeColor={theme.waveInputStroke}
                fillColor={theme.waveInputFill}
              />
              <WaveformChart
                title={t("remoteVoiceOutput6s")}
                sampleFn={sampleOutputAmplitude}
                active={roomState.active && hasRemotePeers && !deafened}
                inactiveState={
                  deafened ? "muted" : !hasRemotePeers ? "disconnected" : null
                }
                strokeColor={theme.waveOutputStroke}
                fillColor={theme.waveOutputFill}
              />
            </div>
          </div>

          <VoiceDock
            roomState={roomState}
            stats={stats}
            muted={muted}
            deafened={deafened}
            muteShortcut={muteShortcut}
            inputDevices={inputDevices}
            outputDevices={outputDevices}
            inputGain={inputGain}
            outputVolume={outputVolume}
            onRefreshDevices={onRefreshDevices}
            onChangeInputGain={onChangeInputGain}
            onChangeOutputVolume={onChangeOutputVolume}
            selectedInputId={selectedInputId}
            selectedOutputId={selectedOutputId}
            onToggleMute={onToggleMute}
            onToggleDeafen={onToggleDeafen}
            onChangeInputDevice={onChangeInputDevice}
            onChangeOutputDevice={onChangeOutputDevice}
            onOpenDiagnostics={onOpenDiagnostics}
          />
        </div>

        {supportsChat && chat.chatOpen && <ChatPanel key={roomState.host_instance_id} chat={chat}
          peers={roomState.peers} avatars={avatars} friends={friends.byFingerprint} reconnecting={roomState.signaling_reconnecting === true} />}
      </div>
    </div>
  );
}
