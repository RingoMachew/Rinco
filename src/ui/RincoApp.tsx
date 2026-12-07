import { en } from "../i18n/en";
import { localizeMessage } from "../i18n/translate";
import { I18nProvider, useI18n } from "../i18n";
import { soundEffectsAudible, useSoundEffects } from "../voice/soundEffects";
import { HandoverModal } from "./modals/HandoverModal";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toFriendlyError } from "../session/errorTranslator";
import { useChannelPictures } from "../session/useChannelPictures";
import { useAvatars } from "../session/useAvatars";
import { useSession } from "../session/useSession";
import { useStressConfig } from "../session/useStressConfig";
import { invoke } from "@tauri-apps/api/core";
import { useRoomChat } from "../session/useRoomChat";
import { useFriends } from "../session/useFriends";
import { FriendsView } from "./friends/FriendsView";
import { useSettings } from "../settings/useSettings";
import { useCallMonitor } from "../voice/useCallMonitor";
import { useVoice } from "../voice/useVoice";
import { DiagnosticsView } from "./diagnostics/DiagnosticsView";
import { DormantChannelView } from "./home/DormantChannelView";
import { QuickCallView } from "./home/QuickCallView";
import { IconAlert, IconClose, IconRefresh } from "./Icons";
import {
  Sidebar,
  type ActiveNavView,
  type LocalChannelItem,
} from "./layout/Sidebar";
import { ChannelsView } from "./home/ChannelsView";
import { avatarUrl, type Avatar } from "../session/useAvatars";
import { OutputDeviceLostModal } from "./modals/OutputDeviceLostModal";
import { SettingsModal } from "./modals/SettingsModal";
import { VoiceRoomView } from "./room/VoiceRoomView";
import {
  applyTheme,
  getThemeOption,
  loadSavedTheme,
  THEME_OPTIONS,
  type RincoThemeId,
} from "./theme";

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

export function RincoApp() {
  const {
    adapters,
    roomState,
    recentRooms, removeRecentRoom, reports, sendMemberReport, reportUnavailable,
    logs,
    loggingEnabled,
    setLoggingEnabled,
    clearLogs,
    unexpectedDisconnect, disconnectedChannelId,
    networkStatus,
    networkAlert,
    busy,
    error,
    setError,
    appendLog,
    refreshAdapters,
    startHost,
    joinRoom,
    stopRoom,
    retrySignaling,
    handoverState, requestHandover, acceptHandover, rejectHandover, completeHandoverJoin, dismissHandover,
    setMaxMembers,
    setAudioSharePolicy, setPeerAudioShareBlocked, stopPeerAudioShare,
    updateNickname,
  } = useSession();

  const avatars = useAvatars(roomState);
  const toggleMuteRef = useRef<(fromShortcut: boolean) => void>(() => {});
  const handleShortcutToggle = useCallback((fromShortcut: boolean) => {
    toggleMuteRef.current(fromShortcut);
  }, []);

  const { config: stress, password: stressPassword } = useStressConfig();
  const { loaded, settings, updateSettings, applyMuteShortcut, setCustomSoundName } = useSettings(
    handleShortcutToggle,
    appendLog,
  );

  const { language, t } = useI18n(settings.language);
  const audioOptions = useMemo(
    () => ({
      echoCancellation: settings.echo_cancellation,
      noiseSuppression: settings.noise_suppression,
      autoGainControl: settings.auto_gain_control,
      opusLowLatency: settings.opus_low_latency,
      playoutDelayMs: settings.playout_delay_ms,
    }),
    [
      settings.echo_cancellation,
      settings.noise_suppression,
      settings.auto_gain_control,
      settings.opus_low_latency,
      settings.playout_delay_ms,
    ],
  );

  const {
    muted,
    deafened,
    peerVolumes,
    shortcutToggleCount,
    player, appCapture, stopAudioShare, shareMix, shareError, setPeerShareVolume, setPeerShareMuted,
    inputDevices,
    outputDevices,
    inputDeviceLost,
    outputDeviceLost,
    stats,
    iceRestartState,
    sampleInputAmplitude,
    sampleMemberAmplitude,
    sampleOutputAmplitude,
    refreshDevices,
    toggleMute,
    toggleDeafen,
    setPeerVolume,
    changeInputDevice,
    changeOutputDevice,
    resolveOutputDeviceLoss,
    changeInputGain,
    changeOutputVolume,
    recoverPeers,
    deafenNextJoin,
  } = useVoice(
    roomState,
    settings.input_device_id,
    settings.output_device_id,
    settings.input_gain,
    settings.output_volume,
    settings.default_unmuted_on_join,
    appendLog,
    audioOptions,
    networkStatus.ok,
    settings.auto_mute_on_lock,
    stress?.syntheticAudio,
    stress?.toneHz,
    handoverState.migrationHost,
  );

  const friends = useFriends(roomState, loaded, t, peerVolumes, setPeerVolume);
  const [savingBypass, setSavingBypass] = useState(false);
  const bypassInFlight = useRef(false);
  const friendBypass = {
    enabled: !!settings.allow_friends_password_bypass,
    busy: savingBypass || !loaded,
    onChange: async (enabled: boolean) => {
      if (bypassInFlight.current || !loaded) return;
      bypassInFlight.current = true;
      setSavingBypass(true);
      try {
        await updateSettings({ allow_friends_password_bypass: enabled }, true);
        if (roomState.active && roomState.role === "host")
          await invoke("cmd_set_friends_bypass", { enabled });
      } catch (err) { friends.onError(err); }
      finally { bypassInFlight.current = false; setSavingBypass(false); }
    },
  };
  const soundsAudible = loaded && settings.output_volume > 0 && (roomState.active
    ? !outputDeviceLost && soundEffectsAudible(settings.sound_effects_enabled, deafened, Boolean(stress?.syntheticAudio))
    : settings.sound_effects_enabled);
  const previewSound = useSoundEffects(roomState, soundsAudible, settings.custom_join_sound_name,
    settings.output_device_id, settings.output_volume);
  const retryConnections = async () => {
    await Promise.all([retrySignaling(), recoverPeers()]);
  };

  toggleMuteRef.current = toggleMute;

  const {
    autoEnabled: monitorEnabled,
    setAutoEnabled: setMonitorEnabled,
    intervalSec: monitorIntervalSec,
    setIntervalSec: setMonitorIntervalSec,
    summary: monitorSummary,
    formatDuration,
    buildMarkdownReport,
  } = useCallMonitor(roomState, stats, muted, stress?.syntheticAudio);

  const [themeId, setThemeId] = useState<RincoThemeId>(() => loadSavedTheme());
  const [activeView, setActiveView] = useState<ActiveNavView>({
    kind: "quick-call",
  });
  const [leaveHost, setLeaveHost] = useState<string | null>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const autoJoinStarted = useRef(false);
  useEffect(() => {
    if (!loaded || !stress?.autoJoinInvite || autoJoinStarted.current) return;
    autoJoinStarted.current = true;
    deafenNextJoin.current = stress.autoDeafen;
    const joining = joinRoom(stress.autoJoinInvite, stress.nickname ?? undefined, stressPassword.current ?? undefined);
    stressPassword.current = null;
    void joining.then(snap => {
      if (snap.mode === "persistent") setActiveView({ kind: "channel", channelId: snap.channel_id });
    }).catch(() => { deafenNextJoin.current = false; }); // useSession surfaces the join error.
  }, [loaded, stress, joinRoom, stressPassword, deafenNextJoin]);
  useEffect(() => {
    setTransferOpen(false);
    setLeaveHost(null);
  }, [roomState.host_instance_id]);
  useEffect(() => {
    if (handoverState.leftAfterTransfer) setActiveView({ kind: "quick-call" });
  }, [handoverState.leftAfterTransfer]);
  const [dismissedReport, setDismissedReport] = useState("");
  const [openReports, setOpenReports] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [initialTab, setInitialTab] = useState<"audio" | "appearance">("audio");
  const [localAvatar, setLocalAvatar] = useState<Avatar | null>(null);
  const [avatarLoadFailed, setAvatarLoadFailed] = useState(false);
  const avatarEdited = useRef(false);
  useEffect(() => {
    let live = true;
    void invoke<Avatar | null>("cmd_load_avatar").then(img => {
      if (live && !avatarEdited.current && img?.hash) setLocalAvatar(img);
    }).catch(() => { if (live && !avatarEdited.current) setAvatarLoadFailed(true); });
    return () => { live = false; };
  }, []);
  const openSettings = (tab: "audio" | "appearance") => { setInitialTab(tab); setSettingsOpen(true); };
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
    if (!roomState.active || roomState.mode !== "persistent" || !name) return;
    const channelId = roomState.channel_id;
    setLocalChannels(previous => {
      const existing = previous.find(c => c.channelId === channelId);
      const inviteCode = roomState.invite_code || existing?.inviteCode;
      const lastPort = parsePortFromListenAddr(roomState.listen_addr) || existing?.lastPort || 0;
      const addr = roomState.listen_addr ?? "";
      const lastHostIp = addr.slice(0, addr.includes(":") ? addr.lastIndexOf(":") : addr.length) || existing?.lastHostIp || "";
      if (existing?.name === name && existing.inviteCode === inviteCode &&
          existing.lastHostIp === lastHostIp && existing.lastPort === lastPort && existing.showMemberCount === (roomState.show_member_count ?? true)) return previous;
      const updated = { ...existing, showMemberCount: roomState.show_member_count ?? true, channelId, name, lastHostIp, lastPort, inviteCode };
      return existing ? previous.map(c => c.channelId === channelId ? updated : c) : [...previous, updated];
    });
  }, [roomState.active, roomState.mode, roomState.channel_id, roomState.channel_name, roomState.invite_code, roomState.listen_addr, roomState.show_member_count]);
  const draftPasswords = useRef(new Map<string, string>());
  const latestChannels = useRef(localChannels);
  latestChannels.current = localChannels;
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [bannerDismissed, setBannerDismissed] = useState(false);

  useEffect(() => {
    applyTheme(themeId);
  }, [themeId]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  // Automatically reset dismissed state when a new disconnect/alert/device-loss condition occurs
  const alertFingerprint = `${!isOnline}|${!networkStatus.ok ? networkStatus.reason : ""}|${unexpectedDisconnect}|${networkAlert?.message ?? ""}|${roomState.mesh_warnings.length}|${inputDeviceLost}`;
  useEffect(() => {
    setBannerDismissed(false);
  }, [alertFingerprint]);

  const theme = useMemo(() => getThemeOption(themeId), [themeId]);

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

  const handleCycleTheme = () => {
    const idx = THEME_OPTIONS.findIndex((t) => t.id === themeId);
    const next = THEME_OPTIONS[(idx + 1) % THEME_OPTIONS.length];
    setThemeId(next.id);
  };

  const handleSaveNickname = async (nextNick: string) => {
    await updateSettings({ nickname: nextNick });
    void friends.refreshCard();
    if (roomState.active) {
      await updateNickname(nextNick);
    }
  };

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
        listenPort: port, maxMembers, showMemberCount, passwordProtected: !!password,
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
        listenPort: port, maxMembers, showMemberCount, passwordProtected: !!password,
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
      ...channel, passwordProtected: !!password, channelId: snap.channel_id, name: snap.channel_name || channel.name,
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

  const transferMessage = handoverState.statusMessage.startsWith("Migration failed. ")
    ? t("migrationFailedReason", { reason: localizeMessage(language, handoverState.statusMessage.slice("Migration failed. ".length)) })
    : localizeMessage(language, handoverState.statusMessage);
  const friendlyError = error ? toFriendlyError(error, language) : null;

  const selectedChannel =
    activeView.kind === "channel"
      ? mergedChannels.find((c) => c.channelId === activeView.channelId) ?? null
      : null;

  const isViewingActiveChannel =
    activeView.kind === "channel" &&
    roomState.active &&
    roomState.mode === "persistent" &&
    roomState.channel_id === activeView.channelId;

  const isViewingActiveQuickRoom =
    activeView.kind === "quick-call" &&
    roomState.active &&
    roomState.mode === "ephemeral";

  const chat = useRoomChat(roomState, isViewingActiveChannel || isViewingActiveQuickRoom);

  const globalBanner = (() => {
    if (roomState.active && roomState.signaling_reconnecting) {
      return { tone: "warn" as const, text: t("signalingReconnectNotice") };
    }
    if (bannerDismissed) return null;
    if (!isOnline) {
      return {
        tone: "danger" as const,
        text: t("offlineNotice"),
      };
    }
    if (!networkStatus.ok) {
      return {
        tone: "danger" as const,
        text: networkStatus.reason && language === "zh-CN" ? localizeMessage(language, networkStatus.reason) : t("theNetworkAdapterWentOffline"),
      };
    }
    if (inputDeviceLost) {
      return {
        tone: "warn" as const,
        text: t("microphoneLostNotice"),
      };
    }
    if (unexpectedDisconnect) {
      return {
        tone: "warn" as const,
        text: t("signalingInterrupted"),
      };
    }
    if (networkAlert) {
      return {
        tone: "warn" as const,
        text: networkAlert.kind === "auth_err" ? toFriendlyError(networkAlert.message, language).title : localizeMessage(language, networkAlert.message),
      };
    }
    if (roomState.mesh_warnings.length > 0) {
      const w = roomState.mesh_warnings[0];
      return {
        tone: "warn" as const,
        text: t("meshWarning", { first: w.peer_a_name, second: w.peer_b_name }),
      };
    }
    return null;
  })();

  return (
    <I18nProvider language={language}>
    <div className="h-screen w-screen overflow-hidden flex bg-base text-fg">
      <Sidebar
        friendRequestCount={friends.incomingRequests.length}
        activeView={activeView}
        onSelectView={view => { setOpenReports(false); setActiveView(view); }}
        adapters={adapters}
        selectedIp={selectedIp}
        onRefreshAdapters={refreshAdapters}
        roomState={roomState}
        channels={mergedChannels}
        channelImages={pictures.images}
        rttMs={stats.selectedCandidatePair?.currentRoundTripTimeMs ?? roomState.last_rtt_ms}
        restartStatus={iceRestartState.status} disconnectedChannelId={disconnectedChannelId}
        friends={friends.friends}
        avatarSrc={localAvatar ? avatarUrl(localAvatar) : undefined}
        onOpenAppearance={() => openSettings("appearance")}
        anomalyCount={monitorSummary.anomalyCount}
        nickname={settings.nickname}
        onSaveNickname={(n) => void handleSaveNickname(n)}
        themeId={themeId}
        onCycleTheme={handleCycleTheme}
        onOpenSettings={() => openSettings("audio")}
      />

      <main className="flex-1 flex flex-col min-w-0 min-h-0 relative bg-base">
        {friends.friendFeedback && <div role={friends.hasError ? "alert" : "status"}
          className={`flex items-center justify-between gap-3 border-b px-5 py-2 text-sm ${friends.hasError ? "bg-danger-surface border-danger-border text-danger-text" : "bg-elevated border-border-subtle"}`}>
          <span>{friends.friendFeedback}</span><button onClick={friends.dismissFeedback}>{t("dismiss")}</button>
        </div>}
        {stress?.syntheticAudio && <div className="px-5 py-1 text-xs bg-warn-surface text-warn-text">{t("stressModeSyntheticAudio")}</div>}
        {(handoverState.statusMessage || handoverState.pendingTarget || handoverState.working) && !handoverState.migration && (
          <div role={handoverState.statusError ? "alert" : "status"} className={`flex items-center justify-between border-b px-5 py-2 text-sm ${handoverState.statusError
            ? "bg-danger-surface border-danger-border text-danger-text" : "bg-elevated border-border-subtle"}`}>
            {handoverState.pendingTarget ? t("transferAwaitingMember") :
              handoverState.working ? t("transferringHost") : transferMessage}
            {!handoverState.pendingTarget && !handoverState.working && <button onClick={dismissHandover}>{t("dismiss")}</button>}
          </div>
        )}
        {globalBanner && (
          <div
            className={`px-5 py-2 border-b text-[12px] flex items-center justify-between gap-3 shrink-0 ${
              globalBanner.tone === "danger"
                ? "bg-danger-surface border-danger-border text-danger-text"
                : "bg-warn-surface border-warn-border text-warn-text"
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <IconAlert size={14} className="shrink-0" />
              <span className="truncate">{globalBanner.text}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {inputDeviceLost && (
                <button
                  type="button"
                  onClick={() => openSettings("audio")}
                  className="px-2.5 py-1 rounded bg-warn/20 hover:bg-warn/30 border border-warn-border text-[11px] font-medium"
                >
                  {t("selectMic")}
                </button>
              )}
              {roomState.active && (!inputDeviceLost || roomState.signaling_reconnecting) && (
                <button
                  type="button"
                  onClick={() => void retryConnections()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-elevated/60 hover:bg-elevated border border-current/25 text-[11px] font-medium"
                >
                  <IconRefresh
                    size={12}
                    className={iceRestartState.status === "restarting" ? "animate-spin" : ""}
                  />
                  <span>{t("retryNow")}</span>
                </button>
              )}
              <button
                type="button"
                hidden={roomState.signaling_reconnecting}
                onClick={() => setBannerDismissed(true)}
                className="text-[11px] opacity-75 hover:opacity-100 px-1"
              >
                {t("dismiss")}
              </button>
            </div>
          </div>
        )}

        {friendlyError && (
          <div className="mx-5 mt-3 px-4 py-2.5 rounded-xl bg-danger-surface border border-danger-border text-danger-text text-[12px] flex items-start justify-between gap-3 shrink-0">
            <div className="flex items-start gap-2 min-w-0">
              <IconAlert size={15} className="mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="font-semibold">{friendlyError.title}</div>
                <div className="opacity-85 text-[11px] mt-0.5">
                  {friendlyError.suggestion}
                </div>
                {friendlyError.detail && (
                  <div className="opacity-70 font-mono text-[10px] mt-1 break-all">
                    {friendlyError.detail}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="p-0.5 opacity-75 hover:opacity-100 shrink-0"
            >
              <IconClose size={14} />
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0">
          {activeView.kind === "channels" ? <ChannelsView channels={mergedChannels} busy={busy}
            activeId={roomState.active && roomState.mode === "persistent" ? roomState.channel_id : undefined}
            selectedIp={selectedIp} adapters={adapters} maxMembers={settings.max_room_members} onRefreshAdapters={refreshAdapters}
            onSelectAdapter={ip => void updateSettings({preferred_interface_ip:ip})}
            onEnter={channelId => setActiveView({kind:"channel",channelId})} onStart={(channel) => handleStartChannelAsHost(channel, draftPasswords.current.get(channel.channelId) ?? "")}
            onDelete={deleteChannel} onCreate={handleCreatePersistentChannel} onJoin={(code,pwd) => handleJoinInvite(code,pwd,false)}/>
            : activeView.kind === "friends" ? <FriendsView model={friends} focusedFriendFp={activeView.focusedFriendFp} focusSequence={activeView.focusSequence}/> : activeView.kind === "diagnostics" ? (
            <DiagnosticsView reports={reports} openReports={openReports}
              onBackToRoom={() => {
                if (roomState.active) setActiveView(roomState.mode === "persistent"
                  ? { kind: "channel", channelId: roomState.channel_id } : { kind: "quick-call" });
              }}
              shortcutToggleCount={shortcutToggleCount}
              roomState={roomState}
              stats={stats}
              logs={logs}
              loggingEnabled={loggingEnabled}
              onSetLoggingEnabled={setLoggingEnabled}
              onClearLogs={clearLogs}
              monitorEnabled={monitorEnabled}
              onSetMonitorEnabled={setMonitorEnabled}
              monitorIntervalSec={monitorIntervalSec}
              onSetMonitorIntervalSec={setMonitorIntervalSec}
              monitorSummary={monitorSummary}
              formatDuration={formatDuration}
              buildMarkdownReport={buildMarkdownReport}
              iceRestartState={iceRestartState}
              onRestartIce={retryConnections}
            />
          ) : isViewingActiveQuickRoom || isViewingActiveChannel ? (
            <VoiceRoomView channelPicture={pictures.images.get(roomState.channel_id)}
              shareControls={{player, appCapture, stopAudioShare, shareMix, shareError, setPeerShareVolume, setPeerShareMuted, setAudioSharePolicy, stopPeerAudioShare}}
              onBlockShare={(id, blocked) => void setPeerAudioShareBlocked(id, blocked).catch(err => setError(String(err)))}
              onPicture={data => pictures.change(roomState.channel_id, data)}
              onShowCount={show => void invoke("cmd_set_show_member_count", {show}).catch(err => setError(String(err)))}
              chat={chat} avatars={avatars}
              friends={friends} friendBypass={friendBypass}
              latestReport={reports[0]?.id === dismissedReport ? undefined : reports[0]}
              reportUnavailable={reportUnavailable} onSendReport={sendMemberReport}
              onDismissReport={() => setDismissedReport(reports[0]?.id ?? "")}
              onViewReports={() => { setOpenReports(true); setActiveView({ kind: "diagnostics" }); }}
              onTransferHost={() => { dismissHandover(); setTransferOpen(true); }}
              transferPending={!!handoverState.pendingTarget}
              channelDisplayName={roomState.channel_name || selectedChannel?.name}
              roomState={roomState}
              stats={stats}
              adapters={adapters}
              networkStatus={networkStatus}
              muted={muted}
              deafened={deafened}
              muteShortcut={settings.mute_shortcut}
              peerVolumes={peerVolumes}
              inputDevices={inputDevices}
              outputDevices={outputDevices}
              inputGain={settings.input_gain}
              outputVolume={settings.output_volume}
              onRefreshDevices={refreshDevices}
              onChangeInputGain={(value) => void updateSettings({ input_gain: changeInputGain(value) })}
              onChangeOutputVolume={(value) => void updateSettings({ output_volume: changeOutputVolume(value) })}
              selectedInputId={settings.input_device_id}
              selectedOutputId={settings.output_device_id}
              iceRestartState={iceRestartState}
              theme={theme}
              sampleInputAmplitude={sampleInputAmplitude}
              sampleMemberAmplitude={sampleMemberAmplitude}
              sampleOutputAmplitude={sampleOutputAmplitude}
              onToggleMute={() => toggleMute(false)}
              onToggleDeafen={toggleDeafen}
              onSetPeerVolume={friends.changeRoomVolume}
              onSetMaxMembers={async (n) => {
                try {
                  await setMaxMembers(n);
                  await updateSettings({ max_room_members: n });
                } catch (err) {
                  setError(String(err));
                }
              }}
              onChangeInputDevice={async (id) => {
                await updateSettings({ input_device_id: id });
                await changeInputDevice(id);
              }}
              onChangeOutputDevice={async (id) => {
                await updateSettings({ output_device_id: id });
                await changeOutputDevice(id);
              }}
              onLeaveRoom={async () => {
                if (roomState.role === "host" && roomState.peers.length > 1) setLeaveHost(roomState.host_instance_id);
                else await stopRoom();
              }}
              onOpenDiagnostics={() => { setOpenReports(false); setActiveView({ kind: "diagnostics" }); }}
            />
          ) : activeView.kind === "channel" && selectedChannel ? (
            <DormantChannelView channelPicture={pictures.images.get(selectedChannel.channelId)}
              onPicture={data => pictures.change(selectedChannel.channelId, data)}
              key={selectedChannel.channelId}
              onDelete={deleteChannel}
              onJoin={(code, pwd) => handleJoinInvite(code, pwd, false)}
              initialPassword={draftPasswords.current.get(selectedChannel.channelId)}
              channel={selectedChannel}
              busy={busy}
              onStartAsHost={handleStartChannelAsHost}
              onReconnectLastHost={handleReconnectChannel}
            />
          ) : (
            <QuickCallView
              adapters={adapters}
              selectedIp={selectedIp}
              onRefreshAdapters={refreshAdapters}
              onSelectAdapter={(ip) => void updateSettings({ preferred_interface_ip: ip })}
              busy={busy}
              maxMembers={settings.max_room_members}
              onChangeMaxMembers={(n) => {
                void updateSettings({ max_room_members: n });
                if (roomState.active && roomState.role === "host") {
                  void setMaxMembers(n);
                }
              }}
              onStartHost={handleStartQuickHost}
              onJoinRoom={handleJoinInvite}
              onRemoveRecentRoom={async id => { await removeRecentRoom(id); }}
              recentRooms={recentRooms.filter(room => room.mode === "ephemeral")}
            />
          )}
        </div>
      </main>

      {leaveHost === roomState.host_instance_id && roomState.active && roomState.role === "host" && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4">
          <dialog open role="alertdialog" aria-labelledby="leave-room-title" aria-describedby="leave-room-prompt"
            className="relative m-auto max-w-md space-y-4 rounded-xl border border-border-subtle bg-elevated p-5 text-sm text-fg"
            onKeyDown={e => { if (e.key === "Escape") setLeaveHost(null); }}>
            <h2 id="leave-room-title" className="font-semibold">{t("leaveRoom")}</h2>
            <p id="leave-room-prompt">{t("hostLeavePrompt")}</p>
            <div className="flex flex-wrap justify-end gap-3">
              <button autoFocus onClick={() => setLeaveHost(null)}>{t("cancel")}</button>
              <button className="text-danger-text" onClick={() => { setLeaveHost(null); void stopRoom(); }}>{t("leaveAnyway")}</button>
              <button className="rounded-lg bg-accent px-3 py-2 text-accent-on" onClick={() => {
                setLeaveHost(null); dismissHandover(); setTransferOpen(true);
              }}>{t("transferHost")}</button>
            </div>
          </dialog>
        </div>
      )}
      {(transferOpen || handoverState.incomingRequest || handoverState.migration) && (
        <HandoverModal
          key={handoverState.incomingRequest?.handover_id ?? handoverState.migration?.handover_id ?? "request"}
          peers={roomState.peers.filter(p => p.role !== "host" && p.capabilities.includes("host_handover_v1"))}
          request={handoverState.incomingRequest} migration={handoverState.migration}
          status={transferMessage} busy={handoverState.working}
          onRequest={(target, stay) => { setTransferOpen(false); void requestHandover(target, stay); }}
          onAccept={(port, password) => void acceptHandover({ port, password, bindIp: selectedIp,
            certMode: settings.cert_mode, nickname: roomState.peers.find(p => p.peer_id === roomState.local_peer_id)?.nickname?.trim() || settings.nickname,
            strictSubnetOnly: settings.strict_subnet_only })}
          onJoin={password => void completeHandoverJoin(password)}
          onCancel={() => {
            setTransferOpen(false);
            if (handoverState.incomingRequest) void rejectHandover();
            else dismissHandover();
          }}
        />
      )}
      <SettingsModal initialTab={initialTab} avatar={localAvatar} avatarLoadFailed={avatarLoadFailed}
        onAvatarChange={img => {avatarEdited.current = true; setLocalAvatar(img); setAvatarLoadFailed(false);}}
        friendBypass={friendBypass}
        shortcutToggleCount={shortcutToggleCount}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        adapters={adapters}
        inputDevices={inputDevices}
        outputDevices={outputDevices}
        themeId={themeId}
        onSelectTheme={setThemeId}
        onUpdateSettings={updateSettings}
        canPreview={soundsAudible}
        preview={previewSound}
        onSoundName={setCustomSoundName}
        onApplyShortcut={applyMuteShortcut}
        onChangeInputDevice={changeInputDevice}
        onChangeOutputDevice={changeOutputDevice}
        onChangeInputGain={changeInputGain}
        onChangeOutputVolume={changeOutputVolume}
        onRefreshAdapters={refreshAdapters}
        onRefreshDevices={refreshDevices}
      />

      <OutputDeviceLostModal
        open={outputDeviceLost}
        outputDevices={outputDevices}
        onConfirm={async (newDeviceId) => {
          await updateSettings({ output_device_id: newDeviceId });
          await resolveOutputDeviceLoss(newDeviceId);
        }}
      />
    </div>
    </I18nProvider>
  );
}
