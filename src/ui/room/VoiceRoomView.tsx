import { useI18n } from "../../i18n";
import type { MemberReportEvent, MemberReportMetrics } from "../../session/types";
import { useSpeakingMembers } from "../../voice/speaking";
import { reportMetrics, metricSummary } from "../../session/memberReport";
import { ReportIssueModal } from "../modals/ReportIssueModal";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { NetworkAdapterInfo, NetworkStatusEvent, RoomStateSnapshot, VoiceStatsSnapshot } from "../../session/types";
import { evaluateMediaPath } from "../../voice/mediaPath";
import type { IceRestartFeedback } from "../../voice/webrtc";
import { IconAlert } from "../Icons";
import type { ThemeOption } from "../theme";
import { WaveformChart } from "../WaveformChart";
import { VoiceDock } from "./VoiceDock";
import { FriendRequests } from "../friends/FriendsView";
import type { FriendBypassProps } from "../friends/FriendBypassToggle";
import type { FriendsState } from "../../session/useFriends";

import { ChatPanel } from "./ChatPanel";
import { AudioSharePanel, type ShareControls } from "./AudioSharePanel";
import type { RoomChat } from "../../session/useRoomChat";
import { MemberCard } from "./MemberCard";
import { VoiceRoomHeader } from "./VoiceRoomHeader";

export interface VoiceRoomViewProps {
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
  onTransferHost: (peerId?: string) => void;
  onOpenAudioSettings: () => void;
  onViewFriend: (fingerprint: string) => void;
  transferPending: boolean;
  onShowCount: (show: boolean) => void;
  channelDisplayName?: string;
  roomState: RoomStateSnapshot;
  stats: VoiceStatsSnapshot;
  adapters: NetworkAdapterInfo[];
  networkStatus: NetworkStatusEvent;
  muted: boolean;
  deafened: boolean;
  inputDeviceLost: boolean;
  outputDeviceLost: boolean;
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
  sampleShareAmplitude: () => number;
  onToggleMute: () => void;
  onToggleDeafen: () => void;
  onSetPeerVolume: (peerId: string, volume: number) => void;
  onSetMaxMembers: (n: number) => Promise<void>;
  onChangeInputDevice: (id: string | null) => Promise<void>;
  onChangeOutputDevice: (id: string | null) => Promise<void>;
  onLeaveRoom: () => Promise<void>;
  onOpenDiagnostics: () => void;
}
export function VoiceRoomView({
  avatars, chat, friends, friendBypass,
  shareControls, onBlockShare,
  latestReport, reportUnavailable, onSendReport, onViewReports, onDismissReport,
  channelDisplayName, channelPicture, onPicture, onShowCount,
  transferPending,
  onTransferHost,
  onOpenAudioSettings,
  onViewFriend,
  roomState,
  stats,
  adapters,
  networkStatus,
  muted,
  deafened,
  inputDeviceLost,
  outputDeviceLost,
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
  sampleShareAmplitude,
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
  const [mentionRequest, setMentionRequest] = useState<{ peerId: string; host: string } | null>(null);
  const clearMention = useCallback(() => setMentionRequest(null), []);
  useEffect(() => {
    setMentionRequest(current => chat.chatOpen && current?.host === roomState.host_instance_id ? current : null);
  }, [chat.chatOpen, roomState.host_instance_id]);
  const supportsShare = roomState.role === "host" || !!roomState.audio_share;
  const shareListening = supportsShare && shareControls.shareListening;
  const localSharing = supportsShare && (shareControls.player.sharing || shareControls.appCapture.active);
  const showShareWave = shareListening || localSharing;
  const hasRemoteShare = roomState.audio_share?.active_sharers.some(share => share.peer_id !== roomState.local_peer_id);
  const supportsChat = roomState.role === "host" || roomState.peers.some(p => p.role === "host" && p.capabilities?.includes("room_chat_v1"));
  const mentionMember = (peerId: string) => {
    setMentionRequest({ peerId, host: roomState.host_instance_id });
    chat.open();
  };
  const speaking = useSpeakingMembers(roomState, muted, sampleMemberAmplitude);
  useEffect(() => { setReportOpen(false); }, [
    roomState.host_instance_id, roomState.channel_id, roomState.local_peer_id, roomState.active,
  ]);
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

  const remotePeers = roomState.peers.filter(p => p.peer_id !== roomState.local_peer_id);
  const mediaPath = useMemo(
    () => evaluateMediaPath(roomState, stats, adapters, networkStatus, language),
    [roomState, stats, adapters, networkStatus, language],
  );

  const hasRemotePeers = roomState.peers.length > 1;
  return (
    <div className="h-full flex flex-col min-h-0">
      <VoiceRoomHeader {...{roomState, channelDisplayName, onSetMaxMembers, onLeaveRoom,
        onTransferHost, transferPending, mediaPath, primaryRtt, channelPicture, onPicture, onShowCount, friendBypass}}
        onTogglePath={() => setShowPathDetail(value => !value)} onReport={() => setReportOpen(true)} />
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
            <div className="min-w-0 break-words">
              {remotePeers.length === 0 || !networkStatus.ok ? (
                <><strong>{mediaPath.label}:</strong> {mediaPath.detail}</>
              ) : remotePeers.map(peer => {
                const stat = peerStatsMap.get(peer.peer_id);
                const path = evaluateMediaPath({ ...roomState, peers: [peer] },
                  { ...stats, peerStats: stat ? [stat] : [] }, adapters, networkStatus, language);
                return <div key={peer.peer_id}><strong>{peer.nickname || peer.peer_id}</strong> · {path.label} · {path.detail}</div>;
              })}
            </div>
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
              {roomState.peers.map(peer => <MemberCard key={roomState.host_instance_id + ":" + peer.peer_id} peer={peer}
                pStats={peerStatsMap.get(peer.peer_id)} isSpeaking={speaking.has(peer.peer_id)}
                onMention={supportsChat ? mentionMember : undefined}
                {...{primaryRtt, roomState, friends, avatars, muted, deafened, muteShortcut,
                  peerVolumes, onBlockShare, onSetPeerVolume, onToggleMute, onToggleDeafen,
                  onOpenAudioSettings, onViewFriend, onTransferHost, transferPending}} />)}
            </div>
          </div>

          <div className="shrink-0 px-5 pb-3">
            <div className={`grid grid-cols-1 gap-3 max-w-5xl mx-auto ${showShareWave ? "md:grid-cols-3" : "md:grid-cols-2"}`}>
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
              {showShareWave && <WaveformChart
                title={t("shareAudio6s")}
                sampleFn={sampleShareAmplitude}
                active={roomState.active}
                inactiveState={localSharing ? null : deafened ? "muted" : !hasRemoteShare ? "disconnected" : null}
              />}
            </div>
          </div>

          {showShare && supportsShare && <AudioSharePanel key={roomState.host_instance_id}
            room={roomState} friends={friends} controls={shareControls} />}
          <VoiceDock
            roomState={roomState}
            stats={stats}
            chat={supportsChat ? chat : undefined}
            onToggleShare={supportsShare ? () => setShowShare(value => !value) : undefined}
            showShare={showShare}
            localSharing={localSharing}
            shareListening={shareListening}
            muted={muted}
            deafened={deafened}
            inputDeviceLost={inputDeviceLost}
            outputDeviceLost={outputDeviceLost}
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
          mentionPeerId={mentionRequest?.host === roomState.host_instance_id ? mentionRequest.peerId : undefined}
          onMentionHandled={clearMention}
          peers={roomState.peers} avatars={avatars} friends={friends.byFingerprint} reconnecting={roomState.signaling_reconnecting === true} />}
      </div>
    </div>
  );
}
