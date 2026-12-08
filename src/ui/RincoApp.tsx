import { localizeMessage } from "../i18n/translate";
import { I18nProvider } from "../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAvatars } from "../session/useAvatars";
import { useSession } from "../session/useSession";
import { invoke } from "@tauri-apps/api/core";
import { useRoomChat } from "../session/useRoomChat";
import { FriendsView } from "./friends/FriendsView";
import { useCallMonitor } from "../voice/useCallMonitor";
import { DiagnosticsView } from "./diagnostics/DiagnosticsView";
import { DormantChannelView } from "./home/DormantChannelView";
import { QuickCallView } from "./home/QuickCallView";
import { Sidebar, type ActiveNavView } from "./layout/Sidebar";
import { ChannelsView } from "./home/ChannelsView";
import { avatarUrl, type Avatar } from "../session/useAvatars";
import { VoiceRoomView } from "./room/VoiceRoomView";
import { applyTheme, getThemeOption, loadSavedTheme, THEME_OPTIONS, type RincoThemeId } from "./theme";

import { useLocalChannels } from "./useLocalChannels";
import { useAppAudio } from "./useAppAudio";
import { AppBanners } from "./layout/AppBanners";
import { AppModals } from "./modals/AppModals";
import { ContextMenuProvider } from "./ContextMenu";
export function RincoApp() {
  const session = useSession();
  const { adapters, roomState, recentRooms, removeRecentRoom, reports, sendMemberReport,
    reportUnavailable, logs, loggingEnabled, setLoggingEnabled, clearLogs, disconnectedChannelId,
    networkStatus, busy, setError, refreshAdapters, joinRoom, stopRoom, handoverState,
    dismissHandover, setMaxMembers, setAudioSharePolicy, setPeerAudioShareBlocked,
    stopPeerAudioShare, updateNickname } = session;
  const avatars = useAvatars(roomState);
  const { voice, friends, friendBypass, soundsAudible, previewSound, retryConnections,
    stress, stressPassword, settings, loaded, language, t, updateSettings, applyMuteShortcut,
    rememberCloseAction, setCustomSoundName } = useAppAudio(session);
  const {
    muted,
    deafened,
    peerVolumes,
    shortcutToggleCount,
    player, appCapture, stopAudioShare, shareMix, shareError, setPeerShareVolume, setPeerShareMuted,
    shareListening, setShareListening, sampleShareAmplitude,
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

    changeInputDevice,
    changeOutputDevice,
    resolveOutputDeviceLoss,
    changeInputGain,
    changeOutputVolume,

    deafenNextJoin,
  } = voice;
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
  const [transfer, setTransfer] = useState<{ peerId?: string } | null>(null);
  const [confirmChannel, setConfirmChannel] = useState<string | null>(null);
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
    setTransfer(null);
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
  const { selectedIp, mergedChannels, pictures, draftPasswords, handleStartQuickHost,
    handleJoinInvite, handleCreatePersistentChannel, handleStartChannelAsHost, handleReconnectChannel,
    deleteChannel } = useLocalChannels(session, settings, stress, avatars, t, setActiveView);
  useEffect(() => {
    applyTheme(themeId);
  }, [themeId]);

  const theme = useMemo(() => getThemeOption(themeId), [themeId]);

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

  const transferMessage = handoverState.statusMessage.startsWith("Migration failed. ")
    ? t("migrationFailedReason", { reason: localizeMessage(language, handoverState.statusMessage.slice("Migration failed. ".length)) })
    : localizeMessage(language, handoverState.statusMessage);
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

  useEffect(() => {
    setConfirmChannel(current =>
      activeView.kind === "channel" && current === activeView.channelId && !isViewingActiveChannel ? current : null);
  }, [activeView, isViewingActiveChannel]);
  const openTransfer = (peerId?: string) => { dismissHandover(); setTransfer({ peerId }); };
  const chat = useRoomChat(roomState, isViewingActiveChannel || isViewingActiveQuickRoom);
  const menuScope = useMemo(() => JSON.stringify([activeView, roomState.host_instance_id, roomState.active,
    roomState.channel_id, roomState.signaling_reconnecting, handoverState.pendingTarget,
    roomState.peers.map(peer => peer.peer_id)]), [activeView, roomState.host_instance_id, roomState.active,
    roomState.channel_id, roomState.signaling_reconnecting, handoverState.pendingTarget, roomState.peers]);

  return (
    <I18nProvider language={language}>
    <ContextMenuProvider scope={menuScope}>
    <div onDragOver={e => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
      onDrop={e => { if (e.dataTransfer.files.length) e.preventDefault(); }}
      className="h-screen w-screen overflow-hidden flex bg-base text-fg">
      <Sidebar
        friendRequestCount={friends.incomingRequests.length}
        activeView={activeView}
        onSelectView={view => { setConfirmChannel(null); setOpenReports(false); setActiveView(view); }}
        onConfirmChannelDelete={channelId => {
          setActiveView({ kind: "channel", channelId });
          setConfirmChannel(channelId);
        }}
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
        <AppBanners {...{session, friends, inputDeviceLost, iceRestartState, transferMessage,
          openSettings, retryConnections}} syntheticAudio={stress?.syntheticAudio} />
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
              shareControls={{player, appCapture, stopAudioShare, shareMix, shareError, setPeerShareVolume,
                setPeerShareMuted, setAudioSharePolicy, stopPeerAudioShare, shareListening, setShareListening}}
              onBlockShare={(id, blocked) => void setPeerAudioShareBlocked(id, blocked).catch(err => setError(String(err)))}
              onPicture={data => pictures.change(roomState.channel_id, data)}
              onShowCount={show => void invoke("cmd_set_show_member_count", {show}).catch(err => setError(String(err)))}
              chat={chat} avatars={avatars}
              friends={friends} friendBypass={friendBypass}
              latestReport={reports[0]?.id === dismissedReport ? undefined : reports[0]}
              reportUnavailable={reportUnavailable} onSendReport={sendMemberReport}
              onDismissReport={() => setDismissedReport(reports[0]?.id ?? "")}
              onViewReports={() => { setOpenReports(true); setActiveView({ kind: "diagnostics" }); }}
              onTransferHost={openTransfer}
              onOpenAudioSettings={() => openSettings("audio")}
              onViewFriend={focusedFriendFp => setActiveView({ kind: "friends", focusedFriendFp, focusSequence: 1 })}
              transferPending={!!handoverState.pendingTarget}
              channelDisplayName={roomState.channel_name || selectedChannel?.name}
              roomState={roomState}
              stats={stats}
              adapters={adapters}
              networkStatus={networkStatus}
              muted={muted}
              deafened={deafened}
              inputDeviceLost={inputDeviceLost}
              outputDeviceLost={outputDeviceLost}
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
              sampleShareAmplitude={sampleShareAmplitude}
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
              confirmDelete={confirmChannel === selectedChannel.channelId}
              setConfirmDelete={confirm => setConfirmChannel(confirm ? selectedChannel.channelId : null)}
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

      <AppModals {...{rememberCloseAction, session, leaveHost, setLeaveHost, transfer, openTransfer, transferMessage, selectedIp}}
        closeTransfer={() => setTransfer(null)}
        settingsProps={{
          initialTab, avatar: localAvatar, avatarLoadFailed,
          onAvatarChange: img => { avatarEdited.current = true; setLocalAvatar(img); setAvatarLoadFailed(false); },
          friendBypass, shortcutToggleCount, open: settingsOpen, onClose: () => setSettingsOpen(false),
          settings, adapters, inputDevices, outputDevices, themeId, onSelectTheme: setThemeId,
          onUpdateSettings: updateSettings, canPreview: soundsAudible, preview: previewSound,
          onSoundName: setCustomSoundName, onApplyShortcut: applyMuteShortcut,
          onChangeInputDevice: changeInputDevice, onChangeOutputDevice: changeOutputDevice,
          onChangeInputGain: changeInputGain, onChangeOutputVolume: changeOutputVolume,
          onRefreshAdapters: refreshAdapters, onRefreshDevices: refreshDevices,
        }}
        outputProps={{open: outputDeviceLost, outputDevices, onConfirm: async newDeviceId => {
          await updateSettings({ output_device_id: newDeviceId });
          await resolveOutputDeviceLoss(newDeviceId);
        }}}
      />
    </div>
    </ContextMenuProvider>
    </I18nProvider>
  );
}
