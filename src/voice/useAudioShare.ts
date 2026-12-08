import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AudioShareSource, RoomStateSnapshot } from "../session/types";
import type { VoiceEngine } from "./voiceEngine.ts";

interface Notice { host_instance_id: string; peer_id: string; reason?: string; code?: string }

export function useAudioShare(engine: VoiceEngine, room: RoomStateSnapshot, onRelease?: () => void) {
  const current = useRef(room);
  current.current = room;
  const draft = useRef<{track: MediaStreamTrack; source: AudioShareSource} | null>(null);
  const attached = useRef<MediaStreamTrack | null>(null);
  const [shareError, setShareError] = useState("");
  const [shareListening, setListening] = useState(false);
  useLayoutEffect(() => {
    setListening(false);
    return () => engine.setShareListening(false);
  }, [engine, room.active, room.channel_id, room.host_instance_id]);
  const setShareListening = useCallback((enabled: boolean) => {
    const listening = enabled && current.current.active;
    engine.setShareListening(listening);
    setListening(listening);
  }, [engine]);
  const sampleShareAmplitude = useCallback(() => engine.sampleShareAmplitude(), [engine]);
  const [revision, update] = useState(0);
  const release = useCallback(() => {
    const track = draft.current?.track;
    draft.current = null;
    onRelease?.();
    if (track && track !== attached.current) track.stop();
    attached.current = null;
    return engine.setSharedAudioTrack(null);
  }, [engine, onRelease]);

  useEffect(() => {
    setShareError("");
    return () => { void release().catch(() => {}); };
  }, [room.active, room.host_instance_id, room.local_peer_id, room.signaling_reconnecting, release]);

  useEffect(() => {
    let live = true;
    function notice(payload: Notice, error: string) {
      const snap = current.current;
      if (!live || !snap.active || snap.host_instance_id !== payload.host_instance_id || snap.local_peer_id !== payload.peer_id) return;
      void release().catch(() => {});
      setShareError(error);
    }
    const reasons: Record<string,string> = {host_stopped:"share_host_stopped", blocked:"share_blocked",
      host_only:"share_host_only", limit_reduced:"share_limit_reduced"};
    const listeners = [
      listen<Notice>("room://audio-share-revoked", ({payload}) => notice(payload, reasons[payload.reason ?? ""] ?? "invalid_share_request")),
      listen<{status: string; from_host_instance_id?: string}>("room://handover", ({payload}) => {
        if (live && payload.status === "migrating" && current.current.host_instance_id === payload.from_host_instance_id) {
          void release().catch(() => {});
        }
      }),
      listen<Notice>("room://audio-share-error", ({payload}) => notice(payload, payload.code ?? "invalid_share_request")),
    ];
    return () => { live = false; for (const promise of listeners) void promise.then(off => off()); };
  }, [release]);

  const capable = room.peers.filter(p => p.capabilities?.includes("audio_share_v1")).map(p => p.peer_id).sort().join(",");
  const active = (room.audio_share?.active_sharers ?? []).map(p => p.peer_id).sort().join(",");
  useEffect(() => {
    engine.setShareMembers(capable ? capable.split(",") : [], active ? active.split(",") : []);
  }, [engine, capable, active]);

  const grant = room.audio_share?.active_sharers.find(p => p.peer_id === room.local_peer_id);
  useEffect(() => {
    const next = draft.current;
    if (!grant) {
      if (attached.current) void release().catch(() => {});
      return;
    }
    if (!next || next.source !== grant.source || attached.current === next.track) return;
    attached.current = next.track;
    void engine.setSharedAudioTrack(next.track).catch(() => {
      if (attached.current !== next.track) return;
      void release().catch(() => {});
      void invoke("cmd_stop_audio_share").catch(() => {});
      setShareError("invalid_share_request");
    });
  }, [engine, grant, revision, release]);

  const stopAudioShare = useCallback(async () => {
    // Submit the stop before yielding, even if a sender takes time to detach.
    await Promise.all([release(), invoke("cmd_stop_audio_share")]);
  }, [release]);
  const startAudioShare = useCallback(async (source: AudioShareSource, track: MediaStreamTrack, title?: string) => {
    const snap = current.current;
    if (!snap.active || snap.signaling_reconnecting || track.kind !== "audio" || track.readyState === "ended") {
      throw new Error("invalid_share_request");
    }
    if (!engine.canShareTrack(track)) throw new Error("invalid_share_request");
    const previous = draft.current?.track;
    if (previous && previous !== attached.current && previous !== track) previous.stop();
    const request = {source, track};
    draft.current = request;
    if (previous !== track) track.addEventListener?.("ended", () => {
      if (draft.current?.track === track) void stopAudioShare().catch(() => setShareError("invalid_share_request"));
    }, {once:true});
    setShareError("");
    try {
      await invoke("cmd_start_audio_share", {source, title});
      if (draft.current === request) update(value => value + 1);
    } catch (err) {
      if (draft.current === request) { await release(); setShareError(String(err)); }
      throw err;
    }
  }, [release, engine, stopAudioShare]);
  return { startAudioShare, stopAudioShare, shareError, shareListening, setShareListening, sampleShareAmplitude,
    setPeerShareVolume: (id: string, volume: number) => engine.setPeerShareVolume(id, volume),
    setPeerShareMuted: (id: string, muted: boolean) => engine.setPeerShareMuted(id, muted) };
}
