import { CopyChannelName } from "../CopyChannelName";
import { formatChannelInviteBundle } from "../../session/channelInvite";
import { useI18n } from "../../i18n";
import { useEffect, useState } from "react";
import { evaluateMediaPath } from "../../voice/mediaPath";
import { IconCheck, IconCopy, IconHash, IconLock, IconLogOut, IconMessage } from "../Icons";

import type { VoiceRoomViewProps } from "./VoiceRoomView";

const CAPACITY_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10];

type HeaderProps = Pick<VoiceRoomViewProps,
  "roomState" | "chat" | "channelDisplayName" | "onSetMaxMembers" | "onLeaveRoom" |
  "onTransferHost" | "transferPending"
> & {
  mediaPath: ReturnType<typeof evaluateMediaPath>;
  primaryRtt: number | null;
  showShare: boolean;
  supportsChat: boolean;
  onToggleShare: () => void;
  onTogglePath: () => void;
  onReport: () => void;
};

export function VoiceRoomHeader({
  roomState, chat, channelDisplayName, onSetMaxMembers, onLeaveRoom, onTransferHost,
  transferPending, mediaPath, primaryRtt, showShare, supportsChat, onToggleShare, onTogglePath, onReport,
}: HeaderProps) {
  const { t } = useI18n();
  const supportsShare = roomState.role === "host" || !!roomState.audio_share;
  const sharingCount = roomState.audio_share?.active_sharers.length ?? 0;
  const [copied, setCopied] = useState(false);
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
          onClick={onTogglePath}
          title={mediaPath.detail}
          className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums shrink-0 transition-opacity hover:opacity-90 ${pathBadgeStyle}`}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${pathDotColor}`} />
          {primaryRtt !== null ? `${Math.round(primaryRtt)} ms` : "-- ms"} · {pathBadgeText}
        </button>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {roomState.active && roomState.role === "peer" && <button type="button"
          className="rounded-lg border border-border-subtle px-3 py-1.5 text-xs" onClick={onReport}>{t("reportIssue")}</button>}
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
            onClick={() => onTransferHost()}
            disabled={roomState.peers.length < 2 || transferPending}
            className="px-2.5 py-1.5 rounded-lg text-[12px] font-medium text-fg-secondary hover:text-fg hover:bg-elevated transition-colors"
            title={roomState.peers.length < 2 ? t("anotherMemberMustBeOnline") : t("transferThisRoomToAnotherMember")}
          >
            {t("transferHost")}
          </button>
        )}

        {supportsShare && <button type="button" aria-expanded={showShare} aria-controls="audio-share-panel"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle px-2 py-1.5 text-xs"
          onClick={onToggleShare}>{t("shareAudio")}
          {sharingCount > 0 && <span className="rounded-full bg-online-subtle px-1.5 text-online-text">{sharingCount}</span>}
        </button>}
        {supportsChat && <button type="button" onClick={chat.toggle} aria-expanded={chat.chatOpen}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle px-2 py-1.5 text-xs text-fg">
          <IconMessage size={14} />{t("roomChat")}
          {chat.unreadCount > 0 && <span className={chat.unreadMentions ? "rounded-full bg-accent px-1.5 text-accent-on" : "rounded-full bg-highest px-1.5"}>{chat.unreadMentions > 0 && "@ "}{chat.unreadCount}</span>}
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
  );
}
