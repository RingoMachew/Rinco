import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { FriendRequestEvent, FriendResponseEvent, RoomStateSnapshot } from "./types";

// The host expires its pending requests after two minutes.
const REQUEST_TTL = 120_000;
type Pending = {
  id: string | null;
  host: string;
  local: string;
  peer: string;
  fp: string;
  expires: number;
  incoming?: FriendRequestEvent;
};

function current(p: Pending, room: RoomStateSnapshot) {
  return room.active && p.host === room.host_instance_id && p.local === room.local_peer_id &&
    room.peers.some(member => member.peer_id === p.peer && member.device_fp === p.fp);
}

export function useFriendRequests(room: RoomStateSnapshot, refresh: () => Promise<unknown>,
  onError: (error: unknown) => void) {
  const latest = useRef(room);
  latest.current = room;
  const [pending, setPending] = useState<Pending[]>([]);
  const items = useRef(pending);
  const replace = useCallback((next: Pending[]) => {
    items.current = next;
    setPending(next);
  }, []);
  const remove = useCallback((item: Pending) => {
    replace(items.current.filter(p => p !== item));
  }, [replace]);
  const [response, setResponse] = useState<FriendResponseEvent | null>(null);
  const replying = useRef(new Set<Pending>());
  // A response can arrive before invoke returns its matching request ID.
  const earlyResponses = useRef(new WeakMap<Pending, Set<string>>());

  useEffect(() => {
    const live = items.current.filter(p => current(p, room) && p.expires > Date.now());
    if (live.length !== items.current.length) replace(live);
    if (!live.length) return;
    const timer = setTimeout(() => replace(items.current.filter(p => p.expires > Date.now())),
      Math.min(...live.map(p => p.expires)) - Date.now());
    return () => clearTimeout(timer);
  }, [room, pending, replace]);

  useEffect(() => { setResponse(null); }, [room.active, room.host_instance_id, room.local_peer_id]);
  useEffect(() => {
    let active = true;
    const valid = (e: FriendRequestEvent) => {
      const r = latest.current;
      return active && r.active && e.host_instance_id === r.host_instance_id &&
        e.to === r.local_peer_id && e.from !== e.to &&
        r.peers.some(p => p.peer_id === e.from && p.device_fp === e.from_device_fp);
    };
    const subscriptions = [
      listen<FriendRequestEvent>("room://friend-request", ({payload: e}) => {
        if (!valid(e) || items.current.some(p => p.id === e.request_id)) return;
        const other = items.current.filter(p => !(p.incoming && p.peer === e.from));
        replace([...other, { id: e.request_id, peer: e.from, fp: e.from_device_fp,
          local: e.to, host: e.host_instance_id, expires: Date.now() + REQUEST_TTL, incoming: e }]);
      }),
      listen<FriendResponseEvent>("room://friend-response", ({payload: e}) => {
        // The native layer has already committed an accepted friend to this device,
        // even if the user left the room while that write was pending.
        if (active && e.accepted) void refresh();
        if (!valid(e)) return;
        for (const p of items.current) {
          if (p.id === null && p.peer === e.from && current(p, latest.current))
            earlyResponses.current.get(p)?.add(e.request_id);
        }
        replace(items.current.filter(p => !(p.peer === e.from && p.id === e.request_id)));
        setResponse(e);
      }),
    ];
    for (const sub of subscriptions) void sub.catch(onError);
    return () => {
      active = false;
      for (const sub of subscriptions) void sub.then(off => off(), () => {});
    };
  }, [refresh, onError, replace]);

  async function sendFriendRequest(peerId: string) {
    const r = latest.current;
    const peer = r.peers.find(p => p.peer_id === peerId);
    if (!r.active || !peer?.device_fp || items.current.some(p => !p.incoming && p.peer === peerId && current(p, r))) return;
    const item: Pending = { peer: peerId, fp: peer.device_fp, id: null, host: r.host_instance_id,
      local: r.local_peer_id, expires: Date.now() + REQUEST_TTL };
    earlyResponses.current.set(item, new Set());
    replace([...items.current, item]);
    try {
      const id = await invoke<string>("cmd_send_friend_request", { to: peerId });
      if (items.current.includes(item)) {
        if (earlyResponses.current.get(item)?.has(id)) remove(item);
        else replace(items.current.map(p => p === item ? {...p, id} : p));
      }
    } catch (err) {
      if (current(item, latest.current)) onError(err);
      remove(item);
    }
  }
  async function respondFriendRequest(req: FriendRequestEvent, accepted: boolean) {
    const item = items.current.find(p => p.incoming === req && current(p, latest.current));
    if (!item || replying.current.has(item)) return;
    replying.current.add(item);
    try {
      await invoke("cmd_respond_friend_request", { requestId: req.request_id, to: req.from, accepted });
      remove(item);
      if (accepted) await refresh();
    } catch (err) {
      if (current(item, latest.current)) onError(err);
    } finally {
      replying.current.delete(item);
    }
  }
  const live = pending.filter(p => current(p, room));
  return {
    incomingRequests: live.flatMap(p => p.incoming ? [p.incoming] : []),
    pendingOutgoingPeerIds: new Set(live.filter(p => !p.incoming).map(p => p.peer)),
    sendFriendRequest, respondFriendRequest, response, clearResponse: () => setResponse(null),
  };
}
