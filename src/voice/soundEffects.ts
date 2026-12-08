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
  outputDevice: string | null, volume: number, soundRevision = 0) {
  const tracker = useRef(new MembershipSounds());
  const output = useRef<{ ctx: AudioContext; ready: Promise<void>;
    custom?: { name: string; buffer: Promise<AudioBuffer> } } | null>(null);
  const stop = useCallback(() => {
    const current = output.current;
    output.current = null;
    if (current) void current.ctx.close().catch(() => {});
  }, []);

  // Cancel pending decodes as well as active sounds on deafen, leave, or output change.
  const previous = useRef({ active: room.active, outputDevice });
  useEffect(() => {
    if (!audible || (previous.current.active && !room.active) || previous.current.outputDevice !== outputDevice) stop();
    previous.current = { active: room.active, outputDevice };
  }, [audible, room.active, outputDevice, stop]);
  useEffect(() => stop, [stop]);
  useEffect(() => {
    if (output.current) output.current.custom = undefined;
  }, [name, soundRevision]);
  const play = useCallback(async (cue: Cue) => {
    if (!audible || !volume || typeof AudioContext === "undefined") return;
    if (!output.current || output.current.ctx.state === "closed") {
      const ctx = new AudioContext();
      const ready = outputDevice && "setSinkId" in ctx
        ? (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(outputDevice)
            .catch(() => { /* Use the new context's default output. */ })
        : Promise.resolve();
      output.current = { ctx, ready };
    }
    const current = output.current;
    const { ctx } = current;
    await current.ready;
    if (current !== output.current) return;
    await ctx.resume();
    if (current !== output.current) return;
    let buffer: AudioBuffer | undefined;
    if (name && cue !== "peer_leave") {
      if (current.custom?.name !== name) {
        const buffer = invoke<ArrayBuffer>("cmd_load_custom_sound").then(bytes => ctx.decodeAudioData(bytes));
        current.custom = { name, buffer };
      }
      const cached = current.custom;
      try { buffer = await cached.buffer; }
      catch {
        if (current.custom === cached) current.custom = undefined;
      }
      if (buffer && current.custom !== cached) return;
    }
    if (current !== output.current) return;
    const start = ctx.currentTime + 0.04;
    if (buffer) {
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      source.buffer = buffer;
      gain.gain.value = Math.min(1, 0.6 * volume);
      source.connect(gain);
      gain.connect(ctx.destination);
      source.onended = () => { source.disconnect(); gain.disconnect(); };
      source.start(start);
    } else {
      tones[cue].forEach((frequency, i) => {
        const source = ctx.createOscillator();
        const gain = ctx.createGain();
        const onset = start + i * 0.20;
        const end = onset + (i ? 0.25 : 0.20);
        source.type = "triangle";
        source.frequency.setValueAtTime(frequency, onset);
        gain.gain.setValueAtTime(0, onset);
        gain.gain.linearRampToValueAtTime(Math.min(1, 0.55 * volume), onset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
        source.connect(gain);
        gain.connect(ctx.destination);
        source.onended = () => { source.disconnect(); gain.disconnect(); };
        source.start(onset);
        source.stop(end);
      });
    }
  }, [audible, name, outputDevice, volume]);
  useEffect(() => {
    for (const cue of tracker.current.update(room, audible)) void play(cue).catch(() => {});
  }, [room, audible, play]);
  return () => play("self_join");
}
