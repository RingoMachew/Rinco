import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { en } from "../i18n/en";
import type { useI18n } from "../i18n";
import type { useSession } from "../session/useSession";
import type { AppSettings, LocalChannelItem } from "../session/types";
import type { useStressConfig } from "../session/useStressConfig";
import type { useAvatars } from "../session/useAvatars";
import { useChannelPictures } from "../session/useChannelPictures";
import type { ActiveNavView } from "./layout/Sidebar";
const CHANNELS_STORAGE_KEY = "rinco.local_channels.v1";

function loadLocalChannels(): LocalChannelItem[] {
  try {
    const raw = window.localStorage.getItem(CHANNELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // ignore storage errors
  }
  return [];
}

function saveLocalChannels(list: LocalChannelItem[]): void {
  try {
    window.localStorage.setItem(CHANNELS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

function parsePortFromListenAddr(listenAddr: string | null | undefined): number {
  if (!listenAddr) return 0;
  const idx = listenAddr.lastIndexOf(":");
  if (idx < 0) return 0;
  const port = Number.parseInt(listenAddr.slice(idx + 1), 10);
  return Number.isFinite(port) && port > 0 && port <= 65535 ? port : 0;
}

export function useLocalChannels(
  session: ReturnType<typeof useSession>, settings: AppSettings,
  stress: ReturnType<typeof useStressConfig>["config"], avatars: ReturnType<typeof useAvatars>,
  t: ReturnType<typeof useI18n>["t"], setActiveView: Dispatch<SetStateAction<ActiveNavView>>,
) {
  const { adapters, roomState, recentRooms, removeRecentRoom, setError, startHost, joinRoom } = session;
  const [localChannels, setLocalChannels] = useState<LocalChannelItem[]>(() =>
    loadLocalChannels(),
  );
  const savedChannels = useRef(localChannels);
  useEffect(() => {
    if (savedChannels.current !== localChannels) saveLocalChannels(localChannels);
    savedChannels.current = localChannels;
  }, [localChannels]);
  useEffect(() => {
    const name = roomState.channel_name?.trim();
    if (!roomState.active || roomState.mode !== "persistent") return;
    const channelId = roomState.channel_id;
    setLocalChannels(previous => {
      const existing = previous.find(c => c.channelId === channelId);
      const channelName = name || existing?.name || channelId;
      const inviteCode = roomState.invite_code || existing?.inviteCode;
      const lastPort = parsePortFromListenAddr(roomState.listen_addr) || existing?.lastPort || 0;
      const addr = roomState.listen_addr ?? "";
      const lastHostIp = addr.slice(0, addr.includes(":") ? addr.lastIndexOf(":") : addr.length) || existing?.lastHostIp || "";
      if (existing?.name === channelName && existing.inviteCode === inviteCode &&
          existing.passwordProtected === roomState.password_protected && existing.lastHostIp === lastHostIp && existing.lastPort === lastPort && existing.showMemberCount === (roomState.show_member_count ?? true)) return previous;
      const updated = { ...existing, passwordProtected: roomState.password_protected, showMemberCount: roomState.show_member_count ?? true, channelId, name: channelName, lastHostIp, lastPort, inviteCode };
      return existing ? previous.map(c => c.channelId === channelId ? updated : c) : [...previous, updated];
    });
  }, [roomState.active, roomState.mode, roomState.channel_id, roomState.channel_name, roomState.invite_code, roomState.listen_addr, roomState.show_member_count, roomState.password_protected]);
  const draftPasswords = useRef(new Map<string, string>());
  const latestChannels = useRef(localChannels);
  latestChannels.current = localChannels;
  const selectedIp = useMemo(() => {
    if (
      settings.preferred_interface_ip &&
      adapters.some((a) => a.ip === settings.preferred_interface_ip)
    ) {
      return settings.preferred_interface_ip;
    }
    return (
      adapters.find((a) => (a.is_radmin || a.vpn_name) && a.is_up)?.ip ??
      adapters.find((a) => a.is_up)?.ip ??
      adapters[0]?.ip ??
      ""
    );
  }, [adapters, settings.preferred_interface_ip]);

  const mergedChannels = useMemo(() => {
    const map = new Map<string, LocalChannelItem>();
    for (const ch of localChannels) {
      map.set(ch.channelId, ch);
    }
    for (const r of recentRooms) {
      if (r.mode === "persistent") {
        map.set(r.channel_id, {
          channelId: r.channel_id,
          ...map.get(r.channel_id),
          name: map.get(r.channel_id)?.name ?? r.channel_id,
          lastHostIp: r.host,
          lastPort: r.port,
          inviteCode: r.invite_code,
        });
      }
    }
    return Array.from(map.values());
  }, [localChannels, recentRooms]);

  const pictureError = useCallback(() => setError(t("avatarFailed")), [setError, t]);
  const pictures = useChannelPictures(mergedChannels, roomState, avatars, pictureError);

  const handleStartQuickHost = async (password: string, port: number) => {
    if (!selectedIp) {
      setError(en.noAdapterHint);
      return;
    }
    await startHost(
      selectedIp,
      port,
      settings.cert_mode,
      "ephemeral",
      settings.max_room_members,
      settings.nickname || stress?.nickname || undefined,
      password || undefined,
      settings.strict_subnet_only,
    );
    setActiveView({ kind: "quick-call" });
  };

  const handleJoinInvite = async (inviteCode: string, password: string, showGlobalError = true) => {
    const snap = await joinRoom(
      inviteCode,
      settings.nickname || stress?.nickname || undefined,
      password || undefined,
      showGlobalError,
    );
    if (snap.mode === "persistent") {
      setActiveView({ kind: "channel", channelId: snap.channel_id });
    } else {
      setActiveView({ kind: "quick-call" });
    }
  };

  const handleCreatePersistentChannel = async (
    name: string,
    password: string,
    startImmediately: boolean,
    port: number,
    maxMembers = settings.max_room_members,
    showMemberCount = true,
    picture: string | null = null,
  ) => {
    if (startImmediately) {
      if (!selectedIp) {
        throw new Error(en.noAdapter);
      }
      const snap = await startHost(
        selectedIp,
        port,
        settings.cert_mode,
        "persistent",
        maxMembers,
        settings.nickname || stress?.nickname || undefined,
        password || undefined,
        settings.strict_subnet_only,
        undefined,
        name,
        false, showMemberCount,
      );
      const item: LocalChannelItem = {
        channelId: snap.channel_id,
        name: snap.channel_name || name,
        listenPort: port, maxMembers, showMemberCount, passwordProtected: Boolean(password.trim()),
        lastHostIp: selectedIp,
        lastPort: parsePortFromListenAddr(snap.listen_addr),
        inviteCode: snap.invite_code ?? undefined,
      };
      setLocalChannels(previous => [item, ...previous.filter(c => c.channelId !== item.channelId)]);
      if (picture) await pictures.change(item.channelId, picture);
      setActiveView({ kind: "channel", channelId: item.channelId });
    } else {
      const id = `ch_${crypto.randomUUID().replace(/-/g, "").slice(-16)}`;
      const item: LocalChannelItem = {
        channelId: id,
        name,
        listenPort: port, maxMembers, showMemberCount, passwordProtected: Boolean(password.trim()),
        lastHostIp: selectedIp || "",
        lastPort: 0,
      };
      if (picture) await pictures.change(id, picture);
      if (password) draftPasswords.current.set(id, password);
      setLocalChannels(previous => [item, ...previous]);
      setActiveView({ kind: "channel", channelId: id });
    }
  };

  const handleStartChannelAsHost = async (
    channel: LocalChannelItem,
    password: string,
  ) => {
    if (!selectedIp) {
      setError(en.noAdapter);
      return;
    }
    const snap = await startHost(
      selectedIp,
      channel.listenPort ?? 0,
      settings.cert_mode,
      "persistent",
      channel.maxMembers ?? settings.max_room_members,
      settings.nickname || stress?.nickname || undefined,
      password || undefined,
      settings.strict_subnet_only,
      /^ch_[0-9a-f]{16}$/i.test(channel.channelId) ? channel.channelId : undefined,
      channel.name, true, channel.showMemberCount ?? true,
    );
    draftPasswords.current.delete(channel.channelId);
    setLocalChannels(previous => [{
      ...channel, passwordProtected: snap.password_protected, channelId: snap.channel_id, name: snap.channel_name || channel.name,
      lastHostIp: selectedIp, lastPort: parsePortFromListenAddr(snap.listen_addr),
      inviteCode: snap.invite_code ?? channel.inviteCode,
    }, ...previous.filter(c => c.channelId !== channel.channelId && c.channelId !== snap.channel_id)]);
    setActiveView({ kind: "channel", channelId: snap.channel_id });
  };

  const handleReconnectChannel = async (
    channel: LocalChannelItem,
    password: string,
  ) => {
    if (!channel.inviteCode) {
      throw new Error(en.missingChannelInvite);
    }
    await joinRoom(
      channel.inviteCode,
      settings.nickname || stress?.nickname || undefined,
      password || undefined,
    );
  };

  const deleteChannel = async (id: string) => {
    if (!(await removeRecentRoom(id))) return;
    const remaining = latestChannels.current.filter(channel => channel.channelId !== id);
    try { window.localStorage.setItem(CHANNELS_STORAGE_KEY, JSON.stringify(remaining)); }
    catch { setError(en.removeChannelFailed); return; }
    draftPasswords.current.delete(id);
    setLocalChannels(remaining);
    setActiveView(view => view.kind === "channel" && view.channelId === id ? { kind: "channels" } : view);
  };
  return {
    selectedIp, mergedChannels, pictures, draftPasswords, handleStartQuickHost, handleJoinInvite,
    handleCreatePersistentChannel, handleStartChannelAsHost, handleReconnectChannel, deleteChannel,
  };
}
