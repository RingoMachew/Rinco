import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Translator } from "../i18n/translate";
import type { FriendRecord, RoomStateSnapshot } from "./types";
import { useFriendRequests } from "./useFriendRequests";

type Card = { device_fp: string; card: string };
function describeError(t: Translator, detail: string) {
  switch (detail) {
    case "Invalid friend card": return t("invalidFriendCard");
    case "Cannot add this device": return t("ownFriendCard");
    case "Friend request cooldown": return t("friendCooldown");
    case "No matching friend request": return t("friendExpired");
    case "Member unavailable": case "Member offline": case "Signaling unavailable": return t("friendUnavailable");
    default: return t("friendError", { detail });
  }
}

export function useFriends(room: RoomStateSnapshot, loaded: boolean, t: Translator,
  peerVolumes: Record<string, number>, setPeerVolume: (id: string, volume: number) => void) {
  const [records, setRecords] = useState<FriendRecord[]>([]);
  const [myCard, setCard] = useState<Card | null>(null);
  const [error, setError] = useState("");
  const onError = useCallback((err: unknown) => setError(err instanceof Error ? err.message : String(err)), []);
  // Sequence reads and writes so that an older snapshot cannot undo a completed edit.
  const queue = useRef(Promise.resolve());
  const run = useCallback((action: () => Promise<void>) => {
    const next = queue.current.then(action);
    queue.current = next.catch(onError);
    return next.then(() => true, () => false);
  }, [onError]);
  const refresh = useCallback(() => run(async () => {
    setRecords(await invoke<FriendRecord[]>("cmd_load_friends"));
  }), [run]);
  const cardVersion = useRef(0);
  const refreshCard = useCallback(async () => {
    const version = ++cardVersion.current;
    try {
      const card = await invoke<Card>("cmd_get_my_friend_card");
      if (cardVersion.current === version) setCard(card);
    } catch (err) {
      if (cardVersion.current === version) { setCard(null); onError(err); }
    }
  }, [onError]);
  useEffect(() => {
    if (loaded) { void refresh(); void refreshCard(); }
  }, [loaded, refresh, refreshCard]);

  const requests = useFriendRequests(room, refresh, onError);
  const merge = (row: FriendRecord) => setRecords(rows =>
    rows.some(r => r.device_fp === row.device_fp)
      ? rows.map(r => r.device_fp === row.device_fp ? row : r) : [...rows, row]);
  const updateFriend = (deviceFp: string, note?: string, preferredVolume?: number) => run(async () => {
    merge(await invoke<FriendRecord>("cmd_update_friend", { deviceFp, note, preferredVolume }));
  });
  const addFriendByCard = (card: string) => {
    setError("");
    return run(async () => merge(await invoke<FriendRecord>("cmd_add_friend_by_card", { card: card.trim() })));
  };

  // Keep the latest slider value visible across refreshes and slower IPC writes.
  const [drafts, setDrafts] = useState<Record<string, number>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const revisions = useRef(new Map<string, symbol>());
  useEffect(() => {
    const active = timers.current;
    return () => { for (const timer of active.values()) clearTimeout(timer); };
  }, []);
  const clearDraft = (fp: string) => {
    revisions.current.delete(fp);
    clearTimeout(timers.current.get(fp));
    timers.current.delete(fp);
    setDrafts(prev => { const next = {...prev}; delete next[fp]; return next; });
  };
  const friends = useMemo(() => records.map(r => drafts[r.device_fp] === undefined ? r :
    {...r, preferred_volume: drafts[r.device_fp]}), [records, drafts]);
  const byFingerprint = useMemo(() => new Map(friends.map(r => [r.device_fp, r])), [friends]);
  const roomOverrides = useMemo(() => new Map<string, number>(),
    [room.active, room.host_instance_id, room.local_peer_id, room.channel_id]);
  useEffect(() => {
    if (!room.active) return;
    for (const peer of room.peers) {
      const friend = byFingerprint.get(peer.device_fp ?? "");
      if (!friend || peer.peer_id === room.local_peer_id || roomOverrides.has(peer.peer_id)) continue;
      if (peerVolumes[peer.peer_id] !== friend.preferred_volume) setPeerVolume(peer.peer_id, friend.preferred_volume);
    }
  }, [room, byFingerprint, peerVolumes, setPeerVolume, roomOverrides]);

  function changeFriendVolume(fp: string, value: number) {
    if (!byFingerprint.has(fp)) return;
    const revision = Symbol();
    revisions.current.set(fp, revision);
    setDrafts(prev => ({...prev, [fp]: value}));
    for (const peer of room.peers) {
      if (room.active && peer.peer_id !== room.local_peer_id && peer.device_fp === fp) {
        roomOverrides.delete(peer.peer_id);
        setPeerVolume(peer.peer_id, value);
      }
    }
    clearTimeout(timers.current.get(fp));
    timers.current.set(fp, setTimeout(async () => {
      await updateFriend(fp, undefined, value);
      if (revisions.current.get(fp) === revision) clearDraft(fp);
    }, 300));
  }
  function changeRoomVolume(id: string, volume: number) {
    roomOverrides.delete(id);
    const fp = room.peers.find(p => p.peer_id === id)?.device_fp;
    if (fp && byFingerprint.has(fp)) changeFriendVolume(fp, volume);
    else setPeerVolume(id, volume);
  }
  function toggleRoomMute(id: string) {
    const volume = peerVolumes[id] ?? 1;
    if (volume === 0) {
      const preferred = byFingerprint.get(room.peers.find(p => p.peer_id === id)?.device_fp ?? "")?.preferred_volume;
      const restored = roomOverrides.get(id) || preferred || 1;
      if (preferred === undefined || preferred === restored) roomOverrides.delete(id);
      else roomOverrides.set(id, restored);
      setPeerVolume(id, restored);
    } else {
      roomOverrides.set(id, volume);
      setPeerVolume(id, 0);
    }
  }
  function removeFriend(deviceFp: string) {
    clearDraft(deviceFp);
    return run(async () => {
      await invoke("cmd_remove_friend", { deviceFp });
      setRecords(rows => rows.filter(r => r.device_fp !== deviceFp));
    });
  }
  const { response } = requests;
  const friendFeedback = error ? describeError(t, error) : response ?
    t(response.accepted ? "friendAccepted" : "friendDeclined", {name: response.from_nickname}) : null;
  return { ...requests, friends, byFingerprint, myCard, refresh, refreshCard, addFriendByCard, updateFriend,
    removeFriend, changeFriendVolume, changeRoomVolume, toggleRoomMute, friendFeedback, hasError: !!error, onError,
    dismissFeedback: () => { setError(""); requests.clearResponse(); } };
}

export type FriendsState = ReturnType<typeof useFriends>;
