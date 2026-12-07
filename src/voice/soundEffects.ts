import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef } from "react";
import type { RoomStateSnapshot } from "../session/types";

type Cue = "self_join" | "peer_join" | "peer_leave";

export function soundEffectsAudible(enabled: boolean, deafened: boolean, syntheticAudio: boolean) {
  return enabled && !deafened && !syntheticAudio;
}

export class MembershipSounds {
  private session = "";
  private peers: Set<string> | null = null;

  update(room: RoomStateSnapshot, audible: boolean): Cue[] {
    const key = room.active ? [room.channel_id, room.host_instance_id, room.local_peer_id].join("|") : "";
    const entering = key !== this.session;
    if (entering || room.signaling_reconnecting) this.peers = null;
    this.session = key;
    if (!key || room.signaling_reconnecting) return [];
    const cues: Cue[] = entering ? ["self_join"] : [];
    // Authentication precedes the first authoritative member list.
    if (room.peers.some(p => p.peer_id === room.local_peer_id)) {
      const members = new Set(room.peers.map(p => p.peer_id));
      const previous = this.peers;
      if (previous) {
        if ([...members].some(id => !previous.has(id))) cues.push("peer_join");
        if ([...previous].some(id => !members.has(id))) cues.push("peer_leave");
      }
      this.peers = members;
    }
    return audible ? cues : [];
  }
}

const tones = { self_join: [392, 587], peer_join: [440, 523], peer_leave: [440, 330] };

export function useSoundEffects(room: RoomStateSnapshot, audible: boolean, name: string | null,
  outputDevice: string | null, volume: number) {
  const tracker = useRef(new MembershipSounds());
  const playing = useRef(new Set<AudioContext>());
  const stop = useCallback(() => {
    for (const ctx of playing.current) void ctx.close().catch(() => {});
    playing.current.clear();
  }, []);

  // Cancel pending decodes as well as active sounds on deafen, leave, or output change.
  const previous = useRef({ active: room.active, outputDevice });
  useEffect(() => {
    if (!audible || (previous.current.active && !room.active) || previous.current.outputDevice !== outputDevice) stop();
    previous.current = { active: room.active, outputDevice };
  }, [audible, room.active, outputDevice, stop]);
  useEffect(() => stop, [stop]);
  const play = useCallback(async (cue: Cue) => {
    if (!audible || !volume || typeof AudioContext === "undefined") return;
    const ctx = new AudioContext();
    playing.current.add(ctx);
    const finish = () => {
      if (playing.current.delete(ctx)) void ctx.close().catch(() => {});
    };
    try {
      if (outputDevice && "setSinkId" in ctx) {
        try {
          await (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(outputDevice);
        } catch { /* A new context already uses the default output. */ }
      }
      if (!playing.current.has(ctx)) return;
      await ctx.resume();
      let buffer: AudioBuffer | undefined;
      if (name && cue !== "peer_leave") {
        try {
          const bytes = await invoke<ArrayBuffer>("cmd_load_custom_sound");
          if (bytes.byteLength && playing.current.has(ctx)) buffer = await ctx.decodeAudioData(bytes);
        } catch { /* Fall back to the built-in cue for an unavailable file. */ }
      }
      if (!playing.current.has(ctx)) return;
      const gain = ctx.createGain();
      gain.connect(ctx.destination);
      if (buffer) {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        gain.gain.value = 0.35 * volume;
        source.connect(gain);
        source.onended = finish;
        source.start();
      } else {
        const source = ctx.createOscillator();
        const now = ctx.currentTime;
        const [first, last] = tones[cue];
        source.frequency.setValueAtTime(first, now);
        source.frequency.exponentialRampToValueAtTime(last, now + 0.14);
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(0.28 * volume, now + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
        source.connect(gain);
        source.onended = finish;
        source.start(now);
        source.stop(now + 0.23);
      }
    } catch (err) {
      finish();
      throw err;
    }
  }, [audible, name, outputDevice, volume]);
  useEffect(() => {
    for (const cue of tracker.current.update(room, audible)) void play(cue).catch(() => {});
  }, [room, audible, play]);
  return () => play("self_join");
}
