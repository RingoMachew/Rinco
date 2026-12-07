import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { RoomStateSnapshot } from "./types";
import { avatarUrl, type Avatar } from "./useAvatars";

export function useChannelPictures(channels: {channelId: string}[], room: RoomStateSnapshot,
  avatars: Map<string, string>, onError: () => void) {
  const [stored, setStored] = useState(new Map<string, Avatar | null>());
  // Serialize local edits, peer cache writes and initial reads in invocation order.
  const pending = useRef(Promise.resolve());
  const enqueue = useCallback((job: () => Promise<void>) => {
    const next = pending.current.then(job);
    pending.current = next.catch(() => {});
    return next;
  }, []);
  const remember = useCallback((id: string, image: Avatar | null) => {
    setStored(prev => new Map(prev).set(id, image));
  }, []);
  const ids = channels.map(c => c.channelId).filter(id => /^ch_[a-f0-9]{16}$/i.test(id)).sort().join(",");
  useEffect(() => {
    let live = true;
    const known = new Set(ids ? ids.split(",") : []);
    setStored(prev => new Map([...prev].filter(([id]) => known.has(id))));
    void enqueue(async () => {
      for (const id of known) {
        if (!live) return;
        const image = await invoke<Avatar | null>("cmd_load_channel_avatar", {channelId:id});
        if (live) remember(id, image?.hash ? image : null);
      }
    }).catch(() => { if (live) onError(); });
    return () => { live = false; };
  }, [ids, enqueue, remember, onError]);

  const change = useCallback((id: string, data: string | null) => enqueue(async () => {
    let image: Avatar | null = null;
    if (data) image = await invoke<Avatar>("cmd_save_channel_avatar", {channelId:id, imageBase64:data});
    else await invoke("cmd_clear_channel_avatar", {channelId:id});
    remember(id, image);
  }), [enqueue, remember]);

  const id = room.channel_id;
  const hash = room.channel_avatar_hash;
  const authoritative = room.active && room.mode === "persistent" && room.peers.length > 0 && !room.signaling_reconnecting;
  const local = stored.get(id);
  const remote = hash ? avatars.get(hash) : undefined;
  useEffect(() => {
    if (!authoritative || room.role !== "peer" || hash === undefined || local === undefined ||
        (local?.hash ?? null) === hash || (hash && !remote)) return;
    void change(id, remote?.split(",")[1] ?? null).catch(() => onError());
  }, [authoritative, room.role, id, hash, local, remote, change, onError]);
  const images = new Map<string, string>();
  for (const [key, image] of stored) if (image) images.set(key, avatarUrl(image));
  if (authoritative && hash !== undefined && local?.hash !== hash) {
    if (remote) images.set(id, remote);
    else images.delete(id);
  }
  return { images, change };
}
