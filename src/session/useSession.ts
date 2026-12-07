import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useMemberReports } from "./useMemberReports.ts";
import { useHandover } from "./useHandover.ts";
import { listen } from "@tauri-apps/api/event";
import type {
  CertModeSetting,
  ChannelMode,
  LogEvent,
  NetworkAdapterInfo,
  NetworkAlertEvent,
  NetworkStatusEvent,
  RecentRoom,
  RoomStateSnapshot,
} from "./types";

const IDLE_ROOM_STATE: RoomStateSnapshot = {
  active: false,
  signaling_reconnecting: false,
  role: "idle",
  channel_id: "",
  host_instance_id: "",
  local_peer_id: "",
  mode: "ephemeral",
  generation: 0,
  max_members: 10,
  password_protected: false,
  invite_code: null,
  fingerprint: null,
  listen_addr: null,
  peers: [],
  mesh_warnings: [],
  last_rtt_ms: null,
};

export function useSession() {
  const { reports, reportUnavailable, sendMemberReport, updateReportRoom } = useMemberReports();
  const [adapters, setAdapters] = useState<NetworkAdapterInfo[]>([]);
  const [roomState, setRoomState] = useState<RoomStateSnapshot>(IDLE_ROOM_STATE);
  const [recentRooms, setRecentRooms] = useState<RecentRoom[]>([]);
  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [loggingEnabled, setLoggingEnabled] = useState(true);
  const [unexpectedDisconnect, setUnexpectedDisconnect] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatusEvent>({
    ok: true,
    kind: "idle",
    reason: "",
  });
  const [networkAlert, setNetworkAlert] = useState<NetworkAlertEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loggingEnabledRef = useRef(true);
  loggingEnabledRef.current = loggingEnabled;
  const intentionalStopRef = useRef(false);
  const prevActiveRef = useRef(false);
  const currentRoom = useRef(IDLE_ROOM_STATE);
  const retiredRoom = useRef<RoomStateSnapshot | null>(null);
  const publishRoom = useCallback((next: RoomStateSnapshot) => {
    const old = currentRoom.current;
    if (old.active && (!next.active || old.host_instance_id !== next.host_instance_id)) retiredRoom.current = old;
    currentRoom.current = next;
    setRoomState(next);
    updateReportRoom(next);
  }, [updateReportRoom]);

  const appendLog = useCallback(
    (level: LogEvent["level"], source: string, message: string) => {
      if (!loggingEnabledRef.current) return;
      const now = new Date();
      const ts = now.toTimeString().slice(0, 8) + "." + String(now.getMilliseconds()).padStart(3, "0");
      setLogs((prev) => [{ ts, level, source, message }, ...prev].slice(0, 200));
    },
    [],
  );

  const clearLogs = useCallback(() => {
    setLogs([]);
  }, []);

  const refreshAdapters = useCallback(async () => {
    try {
      const list = await invoke<NetworkAdapterInfo[]>("cmd_list_adapters");
      setAdapters(list);
      return list;
    } catch (err) {
      const msg = String(err);
      appendLog("error", "network", `枚举网卡失败: ${msg}`);
      return [];
    }
  }, [appendLog]);

  const refreshRecentRooms = useCallback(async () => {
    try {
      const list = await invoke<RecentRoom[]>("cmd_load_recent_rooms");
      setRecentRooms(list);
    } catch (err) {
      appendLog("warn", "storage", `读取最近房间失败: ${String(err)}`);
    }
  }, [appendLog]);

  useEffect(() => {
    void refreshAdapters();
    void refreshRecentRooms();

    const unlistenStatePromise = listen<RoomStateSnapshot>("room://state", (event) => {
      const next = event.payload;
      const retired = retiredRoom.current;
      if (next.active && retired && next.host_instance_id === retired.host_instance_id &&
          next.local_peer_id === retired.local_peer_id) return;
      if (prevActiveRef.current && !next.active && !intentionalStopRef.current) {
        setUnexpectedDisconnect(true);
      }
      if (next.active) {
        setUnexpectedDisconnect(false);
        intentionalStopRef.current = false;
      }
      prevActiveRef.current = next.active;
      publishRoom(next);
      if (!next.signaling_reconnecting) {
        setNetworkAlert(prev => prev?.kind === "signaling_reconnecting" ? null : prev);
      }
    });
    const unlistenLogPromise = listen<LogEvent>("room://log", (event) => {
      if (!loggingEnabledRef.current) return;
      setLogs((prev) => [event.payload, ...prev].slice(0, 200));
    });
    const unlistenNetStatusPromise = listen<NetworkStatusEvent>("network://status", (event) => {
      setNetworkStatus(event.payload);
    });
    const unlistenNetAlertPromise = listen<NetworkAlertEvent>("room://network-alert", (event) => {
      if (event.payload.kind === "signaling_reconnecting" && event.payload.host_instance_id &&
          event.payload.host_instance_id !== currentRoom.current.host_instance_id) return;
      setNetworkAlert(event.payload);
      if (event.payload.kind === "auth_err" || event.payload.kind === "fingerprint_mismatch") {
        setError(event.payload.message);
      }
    });

    return () => {
      void unlistenStatePromise.then((u) => u());
      void unlistenLogPromise.then((u) => u());
      void unlistenNetStatusPromise.then((u) => u());
      void unlistenNetAlertPromise.then((u) => u());
    };
  }, [refreshAdapters, refreshRecentRooms, publishRoom]);

  const startHost = useCallback(
    async (
      bindIp: string,
      port: number,
      certMode: CertModeSetting,
      channelMode: ChannelMode,
      maxMembers?: number,
      nickname?: string,
      password?: string,
      strictSubnetOnly?: boolean,
      channelId?: string,
      channelName?: string,
      showGlobalError = true,
      showMemberCount = true,
    ) => {
      setBusy(true);
      setError(null);
      setUnexpectedDisconnect(false);
      setNetworkAlert(null);
      intentionalStopRef.current = false;
      try {
        const snap = await invoke<RoomStateSnapshot>("cmd_start_host", {
          bindIp,
          port,
          certMode,
          channelMode,
          maxMembers,
          nickname,
          password: password || null,
          strictSubnetOnly,
          channelId,
          channelName,
          showMemberCount,
        });
        publishRoom(snap);
        void refreshRecentRooms();
        return snap;
      } catch (err) {
        const msg = String(err);
        if (showGlobalError) setError(msg);
        appendLog("error", "session", `启动房主失败: ${msg}`);
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [appendLog, refreshRecentRooms, publishRoom],
  );

  const joinRoom = useCallback(
    async (inviteCode: string, nickname?: string, password?: string, showGlobalError = true) => {
      setBusy(true);
      setError(null);
      setUnexpectedDisconnect(false);
      setNetworkAlert(null);
      intentionalStopRef.current = false;
      try {
        const snap = await invoke<RoomStateSnapshot>("cmd_join_room", {
          inviteCode,
          nickname,
          password: password || null,
        });
        const prev = currentRoom.current;
        const newer = prev.active && prev.host_instance_id === snap.host_instance_id && prev.channel_id === snap.channel_id &&
          (prev.signaling_reconnecting || prev.generation > snap.generation);
        const next = newer ? prev : snap;
        publishRoom(next);
        if (!next.signaling_reconnecting) setNetworkAlert(alert => alert?.kind === "signaling_reconnecting" ? null : alert);
        void refreshRecentRooms();
        return snap;
      } catch (err) {
        const msg = String(err);
        if (showGlobalError) setError(msg);
        appendLog("error", "session", `加入房间失败: ${msg}`);
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [appendLog, refreshRecentRooms, publishRoom],
  );

  const setMaxMembers = useCallback(
    async (maxMembers: number) => {
      setError(null);
      try {
        const snap = await invoke<RoomStateSnapshot>("cmd_set_max_members", {
          maxMembers,
        });
        if (currentRoom.current.active && currentRoom.current.host_instance_id === snap.host_instance_id) publishRoom(snap);
        return snap;
      } catch (err) {
        const msg = String(err);
        setError(msg);
        appendLog("error", "room", `调整人数上限失败: ${msg}`);
        throw err;
      }
    },
    [appendLog, publishRoom],
  );

  const updateNickname = useCallback(
    async (nickname: string) => {
      setError(null);
      try {
        await invoke("cmd_update_nickname", { nickname });
      } catch (err) {
        const msg = String(err);
        setError(msg);
        appendLog("error", "room", `更新昵称失败: ${msg}`);
        throw err;
      }
    },
    [appendLog],
  );

  const stopRoom = useCallback(async () => {
    setBusy(true);
    setError(null);
    intentionalStopRef.current = true;
    const leaving = currentRoom.current.host_instance_id;
    if (leaving) retiredRoom.current = currentRoom.current;
    setUnexpectedDisconnect(false);
    setNetworkAlert(null);
    setNetworkStatus({ ok: true, kind: "idle", reason: "" });
    try {
      await invoke("cmd_stop_room");
      if (currentRoom.current.active && currentRoom.current.host_instance_id !== leaving) return false;
      prevActiveRef.current = false;
      publishRoom(IDLE_ROOM_STATE);
      return true;
    } catch (err) {
      const msg = String(err);
      setError(msg);
      appendLog("error", "session", `停止房间失败: ${msg}`);
      intentionalStopRef.current = false;
      if (retiredRoom.current?.host_instance_id === leaving) retiredRoom.current = null;
      return false;
    } finally {
      setBusy(false);
    }
  }, [appendLog, publishRoom]);

  const handover = useHandover(roomState, currentRoom, joinRoom, stopRoom, refreshRecentRooms);

  return {
    ...handover, reports, reportUnavailable, sendMemberReport,
    removeRecentRoom: async (channelId: string) => {
      if (currentRoom.current.active && currentRoom.current.channel_id === channelId) {
        setError("Leave the room before removing this channel.");
        return false;
      }
      try {
        setRecentRooms(await invoke<RecentRoom[]>("cmd_remove_recent_room", { channelId }));
        return true;
      } catch { setError("Could not remove the recent room."); return false; }
    },
    adapters,
    roomState,
    recentRooms,
    logs,
    loggingEnabled,
    setLoggingEnabled,
    clearLogs,
    unexpectedDisconnect,
    disconnectedChannelId: unexpectedDisconnect && retiredRoom.current?.mode === "persistent" ? retiredRoom.current.channel_id : undefined,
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
    setAudioSharePolicy: (allowAll: boolean, maxConcurrent: number) =>
      invoke<void>("cmd_set_audio_share_policy", {allowAll, maxConcurrent}),
    setPeerAudioShareBlocked: (peerId: string, blocked: boolean) =>
      invoke<void>("cmd_set_peer_audio_share_blocked", {peerId, blocked}),
    stopPeerAudioShare: (peerId: string) => invoke<void>("cmd_stop_peer_audio_share", {peerId}),
    retrySignaling: () => invoke<void>("cmd_retry_signaling").catch(err => setError(String(err))),
    setMaxMembers,
    updateNickname,
  };
}
