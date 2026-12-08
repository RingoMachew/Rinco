import { AvatarImage } from "../AvatarImage";
import { useContextMenu, type ContextMenuItem } from "../ContextMenu";
import { useI18n } from "../../i18n";
import type { PeerSummary, VoiceStatsSnapshot } from "../../session/types";
import { IconCrown, IconHeadphonesOff, IconMic, IconMicOff, IconVolume } from "../Icons";

import type { VoiceRoomViewProps } from "./VoiceRoomView";

type MemberCardProps = Pick<VoiceRoomViewProps,
  "roomState" | "friends" | "avatars" | "muted" | "deafened" | "muteShortcut" |
  "peerVolumes" | "onBlockShare" | "onSetPeerVolume" | "onToggleMute" | "onToggleDeafen" |
  "onOpenAudioSettings" | "onViewFriend" | "onTransferHost" | "transferPending"
> & {
  peer: PeerSummary;
  pStats?: VoiceStatsSnapshot["peerStats"][number];
  primaryRtt: number | null;
  isSpeaking: boolean;
  onMention?: (peerId: string) => void;
};

export function MemberCard({
  peer, pStats, primaryRtt, isSpeaking, roomState, friends, avatars, muted,
  deafened, muteShortcut, peerVolumes, onBlockShare, onSetPeerVolume,
  onToggleMute, onToggleDeafen, onOpenAudioSettings, onViewFriend, onTransferHost, transferPending, onMention,
}: MemberCardProps) {
  const { t } = useI18n();
  const openMenu = useContextMenu();
  const isSelf = peer.peer_id === roomState.local_peer_id;
  const isHost = peer.role === "host";
  const rtt = isSelf ? primaryRtt : pStats?.rttMs ?? null;
  const vol = peerVolumes[peer.peer_id] ?? 1.0;
  const friend = !isSelf && peer.device_fp ? friends.byFingerprint.get(peer.device_fp) : undefined;
  const displayName = friend?.note || peer.nickname || peer.peer_id;
  const image = avatars.get(peer.avatar_hash ?? "");
  const canRequest = !isSelf && !friend && /^[0-9a-f]{64}$/.test(peer.device_fp ?? "") &&
    peer.device_fp !== friends.myCard?.device_fp && peer.capabilities.includes("friends_v1");
  const isMicMuted = isSelf ? muted : peer.is_mic_muted;
  const isDeaf = isSelf ? deafened : peer.is_deafened;
  const isConnected = isSelf || pStats?.connectionState === "connected";
  const shareBlocked = !!roomState.audio_share?.blocked_peer_ids.includes(peer.peer_id);
  const requestPending = friends.pendingOutgoingPeerIds.has(peer.peer_id);
  const requestDisabled = roomState.signaling_reconnecting || requestPending;
  const requestFriend = () => { void friends.sendFriendRequest(peer.peer_id); };
  const changeVolume = (volume: number) => onSetPeerVolume(peer.peer_id, volume);
  const toggleShareBlocked = () => onBlockShare(peer.peer_id, !shareBlocked);
  const shareLabel = t(shareBlocked ? "allowShare" : "blockShare");
  const friendLabel = t(requestPending ? "friendPending" : "addFriend");

  function menuItems(): ContextMenuItem[] {
    if (isSelf) return [
      { label: t(muted ? "contextUnmuteMic" : "contextMuteMic"), action: onToggleMute },
      { label: t(deafened ? "contextUndeafen" : "contextDeafen"), action: onToggleDeafen },
      { label: t("contextAudioSettings"), action: onOpenAudioSettings },
    ];
    const items: ContextMenuItem[] = [
      { label: t(vol === 0 ? "contextUnmuteMember" : "contextMuteMember"), action: () => friends.toggleRoomMute(peer.peer_id) },
      { label: t("contextResetVolume"), disabled: vol === 1, action: () => changeVolume(1) },
      { label: t("contextMentionMember"), disabled: !onMention, action: () => onMention?.(peer.peer_id) },
    ];
    if (friend && peer.device_fp) {
      const fingerprint = peer.device_fp;
      items.push({ label: t("contextViewFriend"), action: () => onViewFriend(fingerprint) });
    } else if (canRequest) {
      items.push({ label: friendLabel, disabled: requestDisabled, action: requestFriend });
    }
    if (roomState.role === "host") {
      items.push({ separator: true }, { label: shareLabel, action: toggleShareBlocked },
        { label: t("contextTransferHost"), action: () => onTransferHost(peer.peer_id),
          disabled: roomState.signaling_reconnecting || transferPending || !peer.capabilities.includes("host_handover_v1") });
    }
    return items;
  }

  return (
    <div
      tabIndex={-1}
      onContextMenu={event => openMenu(event, menuItems())}
      className="rounded-xl bg-surface border border-border-subtle p-4 flex flex-col justify-between gap-4 hover:border-border-strong transition-colors"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-10 h-10 rounded-full flex items-center justify-center text-[14px] font-semibold uppercase shrink-0 border-2 transition-shadow duration-150 ${
              !isMicMuted && !peer.is_mic_muted && isSpeaking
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
        disabled={requestDisabled}
        onClick={requestFriend}>
        {friendLabel}
      </button>}
      {roomState.role === "host" && !isSelf && <button type="button"
        className="self-start rounded border border-border-subtle px-2 py-1 text-xs hover:bg-elevated"
        onClick={toggleShareBlocked}>
        {shareLabel}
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
            onChange={e => changeVolume(Number(e.target.value))}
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
}
