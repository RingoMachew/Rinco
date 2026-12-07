import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { RoomStateSnapshot } from "./types.ts";

export interface Avatar {
  hash: string;
  mime: string;
  data_base64: string;
}

export const avatarUrl = (img: Avatar) => `data:${img.mime};base64,${img.data_base64}`;

export function useAvatars(room: RoomStateSnapshot) {
  const [images, setImages] = useState<Map<string, string>>(() => new Map());
  const hashes = [...new Set(room.peers.map(peer => peer.avatar_hash).concat(room.channel_avatar_hash)
    .filter((hash): hash is string => !!hash && /^[a-f0-9]{64}$/.test(hash)))].sort().join(",");
  const canRequest = room.role === "host" || room.peers.some(
    peer => peer.role === "host" && peer.capabilities?.includes("avatars_v1"),
  );
  const wanted = useRef(new Set<string>());
  const cache = useRef(new Map<string, string>());
  const sync = useRef<(() => void) | null>(null);

  useEffect(() => {
    wanted.current = new Set(hashes ? hashes.split(",") : []);
    sync.current?.();
  }, [hashes]);

  useEffect(() => {
    if (!room.active) {
      cache.current.clear();
      setImages(new Map());
      return;
    }
    if (room.signaling_reconnecting || !canRequest) return;
    let live = true;
    type Request = { attempts: number; timer?: ReturnType<typeof setTimeout> };
    const requested = new Map<string, Request>();
    function send(hash: string, request: Request) {
      const attempt = ++request.attempts;
      const retry = (delay: number) => {
        clearTimeout(request.timer);
        if (attempt < 5) request.timer = setTimeout(() => send(hash, request), delay);
      };
      retry(5000);
      void invoke("cmd_request_avatar", { hash }).catch(() => {
        if (live && requested.get(hash) === request && request.attempts === attempt) {
          retry(500 * 2 ** (attempt - 1));
        }
      });
    }
    function requestMissing() {
      for (const [hash, request] of requested) {
        if (!wanted.current.has(hash)) {
          clearTimeout(request.timer);
          requested.delete(hash);
        }
      }
      for (const hash of wanted.current) {
        if (cache.current.has(hash) || requested.has(hash)) continue;
        const request = { attempts: 0 };
        requested.set(hash, request);
        send(hash, request);
      }
    }
    const subscription = listen<Avatar>("room://avatar", ({payload}) => {
      const request = requested.get(payload.hash);
      if (!live || !request || !wanted.current.has(payload.hash)) return;
      clearTimeout(request.timer);
      requested.delete(payload.hash);
      const urls = cache.current;
      urls.set(payload.hash, avatarUrl(payload));
      // Keep recent pictures across renames and replacements, with bounded memory.
      if (urls.size > 32) {
        for (const key of urls.keys()) {
          if (!wanted.current.has(key)) { urls.delete(key); break; }
        }
      }
      setImages(new Map(urls));
    });
    void subscription.then(() => {
      if (live) { sync.current = requestMissing; requestMissing(); }
    }).catch(() => undefined);
    return () => {
      live = false;
      for (const request of requested.values()) clearTimeout(request.timer);
      sync.current = null;
      void subscription.then(stop => stop()).catch(() => undefined);
    };
  }, [room.active, room.host_instance_id, room.signaling_reconnecting, canRequest]);

  return images;
}
