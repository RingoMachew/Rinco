import { useEffect, useRef, useState } from "react";
import type { RoomStateSnapshot } from "../session/types";

export function speakingUntil(previous: number, level: number, muted: boolean, now: number): number {
  if (muted) return 0;
  if (level > 0.06) return now + 200;
  return previous > now ? previous : 0;
}

export function useSpeakingMembers(room: RoomStateSnapshot, muted: boolean,
  sample: (peer: string, local: boolean) => number) {
  const latest = useRef({ room, muted });
  latest.current = { room, muted };
  const [active, setActive] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!room.active || typeof document === "undefined" || !sample) {
      setActive(prev => prev.size ? new Set() : prev);
      return;
    }
    const deadlines = new Map<string, number>();
    let timer: ReturnType<typeof setInterval> | undefined;
    function poll() {
      const { room, muted } = latest.current;
      const now = performance.now();
      const next = new Set<string>();
      for (const peer of room.peers) {
        const local = peer.peer_id === room.local_peer_id;
        const silent = peer.is_mic_muted || (local && muted);
        const until = speakingUntil(deadlines.get(peer.peer_id) ?? 0,
          silent ? 0 : sample(peer.peer_id, local), silent, now);
        if (until) {
          next.add(peer.peer_id);
          deadlines.set(peer.peer_id, until);
        }
      }
      for (const id of deadlines.keys()) if (!next.has(id)) deadlines.delete(id);
      setActive(prev => prev.size === next.size && [...prev].every(id => next.has(id)) ? prev : next);
    }
    function visibility() {
      clearInterval(timer);
      if (document.hidden) {
        deadlines.clear();
        setActive(new Set());
      } else {
        poll();
        timer = setInterval(poll, 90);
      }
    }
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [room.active, room.host_instance_id, sample]);
  return active;
}
