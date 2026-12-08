import { channelDot, dotColor } from "./channelDot";
import { AvatarImage } from "../AvatarImage";
import { useContextMenu } from "../ContextMenu";
import { useI18n } from "../../i18n";
import { useEffect, useState } from "react";
import type { LocalChannelItem, NetworkAdapterInfo, FriendRecord, RoomStateSnapshot } from "../../session/types";
import {
  IconActivity,
  IconBolt,
  IconHash,
  IconPalette,
  IconRefresh,
  IconSettings,
  IconUsers,
} from "../Icons";
import { THEME_OPTIONS, type RincoThemeId } from "../theme";

export type ActiveNavView =
  | { kind: "channels" }
  | { kind: "friends"; focusedFriendFp?: string; focusSequence?: number }
  | { kind: "quick-call" }
  | { kind: "channel"; channelId: string }
  | { kind: "diagnostics" };

interface SidebarProps {
  friendRequestCount: number;
  activeView: ActiveNavView;
  onSelectView: (view: ActiveNavView) => void;
  onConfirmChannelDelete: (id: string) => void;
  adapters: NetworkAdapterInfo[];
  selectedIp: string;
  onRefreshAdapters: () => void;
  roomState: RoomStateSnapshot;
  channels: LocalChannelItem[];
  friends: FriendRecord[];
  avatarSrc?: string;
  onOpenAppearance: () => void;
  channelImages: ReadonlyMap<string, string>;
  rttMs: number | null;
  restartStatus: string;
  disconnectedChannelId?: string;
  anomalyCount: number;
  nickname: string;
  onSaveNickname: (next: string) => void;
  themeId: RincoThemeId;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

const navClass = (active: boolean) => "flex flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] font-medium " +
  (active ? "bg-highest text-fg" : "text-fg-secondary hover:bg-elevated");

export function Sidebar({
  friendRequestCount,
  activeView,
  onSelectView,
  onConfirmChannelDelete,
  adapters,
  selectedIp,
  onRefreshAdapters,
  roomState,
  channels,
  friends, avatarSrc, onOpenAppearance,
  anomalyCount, channelImages, rttMs, restartStatus, disconnectedChannelId,
  nickname,
  onSaveNickname,
  themeId,
  onCycleTheme,
  onOpenSettings,
}: SidebarProps) {
  const { t } = useI18n();
  const openMenu = useContextMenu();
  const [query, setQuery] = useState("");
  const [channelsOpen, setChannelsOpen] = useState(true);
  const [friendsOpen, setFriendsOpen] = useState(false);
  const [friendQuery, setFriendQuery] = useState("");
  const friendTerm = friendQuery.trim().toLowerCase();
  const term = query.trim().toLowerCase();
  const visible = channels.filter(ch => ch.name.toLowerCase().includes(term) || ch.channelId.toLowerCase().includes(term));
  const [editingNick, setEditingNick] = useState(false);
  const [nickInput, setNickInput] = useState(nickname);

  useEffect(() => {
    setNickInput(nickname);
  }, [nickname]);

  const activeAdapter =
    adapters.find((a) => a.ip === selectedIp) ??
    adapters.find((a) => a.is_radmin || a.vpn_name) ??
    adapters[0] ??
    null;

  const commitNickname = () => {
    setEditingNick(false);
    const cleaned = nickInput.trim().slice(0, 24);
    if (cleaned !== nickname) {
      onSaveNickname(cleaned);
    }
  };

  const currentThemeLabel =
    t(THEME_OPTIONS.find(option => option.id === themeId)?.label ?? "midnight");

  const isQuickCallActive = activeView.kind === "quick-call";
  const isDiagnosticsActive = activeView.kind === "diagnostics";

  return (
    <aside className="w-[224px] shrink-0 h-full bg-surface border-r border-border-subtle flex flex-col justify-between select-none">
      <div className="flex flex-col min-h-0 flex-1">
        <div className="px-4 pt-4 pb-3 border-b border-border-subtle space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <button aria-label={t("editAvatar")} onClick={onOpenAppearance} className="grid size-8 shrink-0 place-items-center rounded-full bg-highest">
          <AvatarImage key={avatarSrc} src={avatarSrc} name={nickname || t("guest")} />
        </button>
        <div className="min-w-0 flex-1">
          {editingNick ? (
            <input
              autoFocus
              type="text"
              value={nickInput}
              maxLength={24}
              onChange={(e) => setNickInput(e.target.value)}
              onBlur={commitNickname}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitNickname();
                if (e.key === "Escape") {
                  setNickInput(nickname);
                  setEditingNick(false);
                }
              }}
              className="w-full px-2 py-1 text-[12px] rounded bg-elevated border border-accent text-fg focus:outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditingNick(true)}
              title={t("clickToEditNickname")}
              className="w-full flex items-center gap-2 px-1.5 py-1 rounded-md hover:bg-elevated transition-colors text-left"
            >
              <span className="text-[12px] font-medium text-fg truncate">
                {nickname || t("guest")}
              </span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onCycleTheme}
            title={t("switchThemeName", { name: currentThemeLabel })}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-secondary hover:text-fg hover:bg-elevated transition-colors"
          >
            <IconPalette size={15} />
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            title={t("settings")}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-secondary hover:text-fg hover:bg-elevated transition-colors"
          >
            <IconSettings size={15} />
          </button>
        </div>
      </div>
          <div className="flex items-center gap-1">
          <div
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-elevated border border-border-subtle text-[11px] text-fg-secondary w-full truncate"
            title={
              activeAdapter
                ? `${activeAdapter.name} (${activeAdapter.ip})`
                : t("noNetworkAdapterDetected")
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                activeAdapter?.is_up ? "bg-online" : "bg-warn"
              }`}
            />
            <span className="font-mono tabular-nums truncate">
              {activeAdapter
                ? `${activeAdapter.vpn_name ?? (activeAdapter.is_radmin ? "Radmin" : "LAN")} · ${activeAdapter.ip}`
                : t("noAdapterLabel")}
            </span>
          </div>
          <button type="button" onClick={onRefreshAdapters} title={t("refreshAdapters")}
            aria-label={t("refreshAdapters")} className="shrink-0 rounded p-1.5 text-fg-muted hover:bg-elevated hover:text-fg">
            <IconRefresh size={14} />
          </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5">
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => onSelectView({ kind: "quick-call" })}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                isQuickCallActive
                  ? "bg-highest text-fg"
                  : "text-fg-secondary hover:bg-elevated hover:text-fg"
              }`}
            >
              <span className="flex items-center gap-2">
                <IconBolt size={15} className={isQuickCallActive ? "text-accent-ring" : ""} />
                <span>{t("quickCall")}</span>
              </span>
              {roomState.active && roomState.mode === "ephemeral" && (
                <span className="w-2 h-2 rounded-full bg-online" />
              )}
            </button>
            <div className="flex gap-1">
              <button className={navClass(activeView.kind === "channels")} onClick={() => onSelectView({kind:"channels"})}>
                <IconHash size={15}/><span>{t("persistentChannels")}</span></button>
              <button aria-label={t("channelShortcuts")} aria-expanded={channelsOpen} className="px-2" onClick={() => setChannelsOpen(!channelsOpen)}>{channelsOpen ? "▾" : "▸"}</button>
            </div>
            {channelsOpen && <div className="pl-3 space-y-1">
            <input type="search" aria-label={t("searchChannels")} placeholder={t("searchChannels")}
              value={query} onChange={e => setQuery(e.target.value)}
              className="w-full rounded-md border border-border-subtle bg-base px-2.5 py-1.5 text-xs" />
            {visible.length === 0 ? (
              <p className="px-2.5 text-xs text-fg-muted">{t("noMatchingChannels")}</p>
            ) : (
              visible.map((ch) => {
                const isSelected =
                  activeView.kind === "channel" &&
                  activeView.channelId === ch.channelId;
                const isHostingOrJoined =
                  roomState.active &&
                  roomState.mode === "persistent" &&
                  roomState.channel_id === ch.channelId;

                const disconnected = disconnectedChannelId === ch.channelId;
                const dot = channelDot(isHostingOrJoined || disconnected, rttMs, !!roomState.signaling_reconnecting, restartStatus, disconnected);
                const title = t(dot) + (isHostingOrJoined && rttMs != null ? ` · ${Math.round(rttMs)} ms` : "");
                const image = channelImages.get(ch.channelId);
                const enter = () => onSelectView({ kind: "channel", channelId: ch.channelId });
                return (
                  <button
                    key={ch.channelId}
                    type="button"
                    onClick={enter}
                    onContextMenu={event => openMenu(event, [
                      { label: t("contextEnterChannel"), action: enter },
                      { label: t("contextCopyChannelId"), action: () => navigator.clipboard.writeText(ch.channelId) },
                      { label: t("copyChannelName"), action: () => navigator.clipboard.writeText(ch.name) },
                      { separator: true },
                      { label: t("deleteChannel"), danger: true, disabled: isHostingOrJoined,
                        action: () => onConfirmChannelDelete(ch.channelId) },
                    ])}
                    className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-left transition-colors ${
                      isSelected
                        ? "bg-highest text-fg"
                        : "text-fg-secondary hover:bg-elevated hover:text-fg"
                    }`}
                  >
                    <div className="min-w-0 flex items-center gap-2">
                      {image && <img src={image} alt="" className="size-5 shrink-0 rounded-full object-cover"/>}
                      <span className="truncate text-[13px] font-medium">{ch.name}</span>
                      {isHostingOrJoined && (roomState.role === "host" || roomState.show_member_count !== false) &&
                        <small className="shrink-0 tabular-nums">{roomState.peers.length}/{roomState.max_members}</small>}
                    </div>
                    <span title={title} aria-label={title} className={`size-2 shrink-0 rounded-full ${dotColor[dot]}`}/>
                  </button>
                );
              })
            )}
            </div>}
            <div className="flex gap-1">
              <button className={navClass(activeView.kind === "friends")} onClick={() => onSelectView({kind:"friends"})}>
                <IconUsers size={15}/><span>{t("friends")}</span>{friendRequestCount > 0 && <span className="ml-auto text-accent">{friendRequestCount}</span>}</button>
              <button aria-label={t("friendShortcuts")} aria-expanded={friendsOpen} className="px-2" onClick={() => setFriendsOpen(!friendsOpen)}>{friendsOpen ? "▾" : "▸"}</button>
            </div>
            {friendsOpen && <div className="pl-3 space-y-1">
              <input type="search" aria-label={t("searchFriends")} placeholder={t("searchFriends")} value={friendQuery}
                className="w-full rounded-md border border-border-subtle bg-base px-2.5 py-1.5 text-xs" onChange={e => setFriendQuery(e.target.value)}/>
              {friends.filter(f => f.note.toLowerCase().includes(friendTerm) || f.nickname.toLowerCase().includes(friendTerm) ||
                f.device_fp.toLowerCase().startsWith(friendTerm)).map(f => <button key={f.device_fp} className="block w-full truncate rounded px-2 py-1 text-left text-xs hover:bg-elevated"
                  onClick={() => onSelectView({kind:"friends", focusedFriendFp:f.device_fp, focusSequence:activeView.kind === "friends" ? (activeView.focusSequence ?? 0) + 1 : 1})}>
                  {f.note || f.nickname || f.device_fp.slice(0,12)}</button>)}
            </div>}
          </div>

          <div className="space-y-1">
            <div className="px-2.5 pb-1">
              <span className="text-[11px] font-semibold tracking-wider text-fg-muted uppercase">
                {t("system")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onSelectView({ kind: "diagnostics" })}
              className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                isDiagnosticsActive
                  ? "bg-highest text-fg"
                  : "text-fg-secondary hover:bg-elevated hover:text-fg"
              }`}
            >
              <span className="flex items-center gap-2">
                <IconActivity
                  size={15}
                  className={isDiagnosticsActive ? "text-accent-ring" : ""}
                />
                <span>{t("diagnostics")}</span>
              </span>
              {anomalyCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-warn-surface border border-warn-border text-warn-text text-[10px] font-mono tabular-nums">
                  {anomalyCount}
                </span>
              )}
            </button>
          </div>
        </nav>
      </div>

      <footer className="border-t border-border-subtle p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <img src="/rinco-icon.png" alt="Rinco" className="w-6 h-6 rounded-md object-cover" />
              <span className="text-[15px] font-semibold tracking-tight text-fg">
                Rinco
              </span>
            </div>
            {roomState.active && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-online-subtle text-online-text text-[10px] font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-online animate-pulse" />
                {t("live")}
              </span>
            )}
          </div>
      </footer>
    </aside>
  );
}
