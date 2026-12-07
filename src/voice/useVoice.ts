import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AppAudioCapture } from "./appAudioCapture.ts";
import { useAudioShare } from "./useAudioShare.ts";
import { useLocalAudioPlayer } from "./useLocalAudioPlayer.ts";
import type { LocalAudioPlayer } from "./localAudioPlayer.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  LogEvent,
  RoomSignalEvent,
  RoomStateSnapshot,
  VoiceStatsSnapshot,
} from "../session/types";
import { type IceRestartFeedback, VoiceEngine } from "./webrtc.ts";

const IDLE_STATS: VoiceStatsSnapshot = {
  connectionState: "idle",
  iceConnectionState: "idle",
  iceGatheringState: "idle",
  signalingState: "idle",
  selectedCandidatePair: null,
  bytesSent: 0,
  bytesReceived: 0,
  packetsSent: 0,
  packetsLost: 0,
  jitterBufferDelayMs: null,
  localCandidates: [],
  remoteCandidates: [],
  peerStats: [],
};

export interface VoiceAudioOptions {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  opusLowLatency: boolean;
  playoutDelayMs: number;
}

export function useVoice(
  roomState: RoomStateSnapshot,
  inputDeviceId: string | null,
  outputDeviceId: string | null,
  inputGain: number,
  outputVolume: number,
  defaultUnmutedOnJoin: boolean,
  onLog: (level: LogEvent["level"], source: string, message: string) => void,
  audioOptions?: VoiceAudioOptions,
  networkOk = true,
  autoMuteOnLock = true,
  syntheticAudio = false,
  toneHz = 330,
  migrationHost = "",
) {
  const [muted, setMuted] = useState(true);
  const [deafened, setDeafened] = useState(false);
  const [peerVolumes, setPeerVolumes] = useState<Record<string, number>>({});
  const [shortcutToggleCount, setShortcutToggleCount] = useState(0);
  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const [inputDeviceLost, setInputDeviceLost] = useState(false);
  const [outputDeviceLost, setOutputDeviceLost] = useState(false);
  const [stats, setStats] = useState<VoiceStatsSnapshot>(IDLE_STATS);
  const [iceRestartState, setIceRestartState] = useState<IceRestartFeedback>({
    status: "idle",
    message: "",
  });

  const engineRef = useRef<VoiceEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new VoiceEngine({
      onLog,
      onStats: setStats,
      onIceRestartState: setIceRestartState,
      onInputDeviceLost: (lost) => {
        setInputDeviceLost(lost);
        if (lost) {
          setMuted(true);
        }
      },
      onOutputDeviceLost: (lost) => {
        setOutputDeviceLost(lost);
      },
    });
  }

  useEffect(() => {
    void engineRef.current!.setSyntheticAudioMode(syntheticAudio, toneHz).catch(err =>
      onLog("error", "voice", String(err)));
  }, [syntheticAudio, toneHz, onLog]);

  const playerRef = useRef<LocalAudioPlayer | null>(null);
  const captureRef = useRef<AppAudioCapture | null>(null);
  const releasePlayer = useCallback(() => {
    playerRef.current?.release();
    void captureRef.current?.release();
  }, []);
  const share = useAudioShare(engineRef.current, roomState, releasePlayer);
  const roomKey = JSON.stringify([roomState.active, roomState.channel_id, roomState.host_instance_id, roomState.local_peer_id, migrationHost]);
  const player = useLocalAudioPlayer(roomKey, share, outputDeviceId, deafened || outputDeviceLost);
  const [, changed] = useReducer(n => n + 1, 0);
  const {startAudioShare, stopAudioShare} = share;
  const appCapture = useMemo(() => new AppAudioCapture({
    changed, publish: (track, title) => startAudioShare("app", track, title), stopShare: stopAudioShare,
  }), [startAudioShare, stopAudioShare]);
  captureRef.current = appCapture;
  useEffect(() => {
    appCapture.error = "";
    return () => {void appCapture.release();};
  }, [appCapture, roomKey]);
  playerRef.current = player;
  const [shareMix, setShareMix] = useState<Record<string, {volume?: number; muted?: boolean}>>({});
  useEffect(() => { setShareMix({}); }, [roomKey]);
  const deafenNextJoin = useRef(false);
  const refreshDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setInputDevices(devices.filter((d) => d.kind === "audioinput"));
      setOutputDevices(devices.filter((d) => d.kind === "audiooutput"));
      engineRef.current?.handleDevicesChanged(devices);
    } catch (err) {
      onLog("warn", "voice", `枚举音频设备失败: ${String(err)}`);
    }
  }, [onLog]);

  useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener("devicechange", refreshDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener("devicechange", refreshDevices);
      engineRef.current?.dispose();
    };
  }, [refreshDevices]);

  // Listen for incoming WebRTC signaling envelopes forwarded from Rust WSS
  useEffect(() => {
    const unlistenPromise = listen<RoomSignalEvent>("room://rtc-signal", (event) => {
      void engineRef.current?.handleSignal(event.payload).catch((err) => {
        onLog("error", "webrtc", `处理远端信令失败: ${String(err)}`);
      });
    });
    return () => {
      void unlistenPromise.then((u) => u());
    };
  }, [onLog]);

  const remotePeerIdsKey = roomState.peers
    .filter((p) => p.peer_id !== roomState.local_peer_id)
    .map((p) => p.peer_id)
    .sort()
    .join(",");

  const defaultUnmutedRef = useRef(defaultUnmutedOnJoin);
  defaultUnmutedRef.current = defaultUnmutedOnJoin;
  const inputDeviceIdRef = useRef(inputDeviceId);
  inputDeviceIdRef.current = inputDeviceId;

  const lastMeshReportRef = useRef<string>("");
  const privacyMute = useRef(false);
  const powerGuards = useRef(new Set<string>());
  const resumeVoiceAt = useRef("");
  const pausedForHost = roomState.active ? "" : migrationHost;

  const inCallRef = useRef(false);
  inCallRef.current = roomState.active || Boolean(pausedForHost);

  // Apply configured initial mute state when entering a room; force safe mute on leave
  useEffect(() => {
    const engine = engineRef.current!;
    setPeerVolumes({});
    engine.clearPeerVolumes();
    lastMeshReportRef.current = "";
    if (pausedForHost) {
      // The mesh effect releases the capture during the migration/password prompt.
      resumeVoiceAt.current = pausedForHost;
      return;
    }
    if (roomState.active) {
      const resume = resumeVoiceAt.current === roomState.host_instance_id && !!resumeVoiceAt.current;
      resumeVoiceAt.current = "";
      if (resume) return;
      const initialMuted = privacyMute.current || !defaultUnmutedRef.current;
      engine.setMuted(initialMuted);
      setMuted(initialMuted);
      engine.setDeafened(deafenNextJoin.current);
      setDeafened(deafenNextJoin.current);
      deafenNextJoin.current = false;
    } else {
      if (!powerGuards.current.size) privacyMute.current = false;
      resumeVoiceAt.current = "";
      engine.setMuted(true);
      setMuted(true);
      engine.setDeafened(false);
      setDeafened(false);
    }
  }, [roomState.active, roomState.channel_id, pausedForHost]);

  const autoMuteRef = useRef(autoMuteOnLock);
  autoMuteRef.current = autoMuteOnLock;
  useEffect(() => {
    const subscription = listen<{ reason: string }>("desktop://force-mute", ({ payload }) => {
      if (payload.reason !== "session_lock" && payload.reason !== "system_suspend") return;
      const engine = engineRef.current!;
      if (!autoMuteRef.current) return;
      powerGuards.current.add(payload.reason);
      privacyMute.current = true;
      if (engine.isMuted()) return;
      engine.setMuted(true);
      setMuted(true);
      onLog("info", "desktop", "Microphone auto-muted on system lock/sleep");
    });
    const release = listen<{ reason: string }>("desktop://mute-guard-released", ({ payload }) => {
      powerGuards.current.delete(payload.reason);
      if (!powerGuards.current.size && !inCallRef.current) privacyMute.current = false;
    });
    return () => {
      void subscription.then(off => off());
      void release.then(off => off());
    };
  }, [onLog]);

  useEffect(() => {
    void invoke("cmd_sync_tray_state", { muted, inRoom: roomState.active }).catch(() => {});
  }, [muted, roomState.active]);

  // Report voice_state (mic muted / deafened) to Host whenever changed in an active room
  useEffect(() => {
    if (!roomState.active || roomState.signaling_reconnecting) return;
    void invoke("cmd_update_voice_state", {
      isMicMuted: engineRef.current!.isMuted(),
      isDeafened: engineRef.current!.isDeafened(),
    }).catch(() => {});
  }, [roomState.active, roomState.host_instance_id, roomState.local_peer_id, roomState.signaling_reconnecting, muted, deafened]);

  // Report non-fully-connected Mesh pairs every 3s (only when unreachable set changes)
  useEffect(() => {
    if (!roomState.active) return;
    const timer = window.setInterval(() => {
      const engine = engineRef.current;
      if (!engine) return;
      const unreachable = engine.getUnreachablePeerIds(10000);
      const key = unreachable.join(",");
      if (key !== lastMeshReportRef.current) {
        lastMeshReportRef.current = key;
        void invoke("cmd_report_mesh_health", {
          unreachablePeerIds: unreachable,
        }).catch(() => {});
      }
    }, 3000);
    return () => {
      window.clearInterval(timer);
    };
  }, [roomState.active]);

  // Manage Mesh PeerSessions based on narrowed peer-ID set (never tears down healthy peers on 3rd join)
  useEffect(() => {
    const engine = engineRef.current!;
    if (!roomState.active) {
      engine.disconnect();
      setStats(IDLE_STATS);
      return;
    }

    if (roomState.signaling_reconnecting) return;
    const remotePeerIds = remotePeerIdsKey ? remotePeerIdsKey.split(",") : [];
    const currentInputId = inputDeviceIdRef.current;
    if (remotePeerIds.length > 0) {
      void engine
        .syncPeers(
          roomState.local_peer_id,
          remotePeerIds,
          roomState.generation,
          currentInputId,
        )
        .then(() => refreshDevices())
        .catch((err) => {
          onLog("error", "voice", `同步多人 Mesh 连接失败: ${String(err)}`);
        });
    } else {
      engine.closePeerConnection();
      setStats(IDLE_STATS);
      void engine
        .ensureMicrophone(currentInputId)
        .then(() => refreshDevices())
        .catch((err) => {
          onLog("warn", "voice", `预获取麦克风失败: ${String(err)}`);
        });
    }
  }, [
    roomState.active,
    roomState.local_peer_id,
    roomState.signaling_reconnecting,
    remotePeerIdsKey,
    onLog,
    refreshDevices,
  ]);

  const previousNetwork = useRef(networkOk);
  const previousReconnect = useRef(roomState.signaling_reconnecting);
  useEffect(() => {
    const recovered = (!previousNetwork.current && networkOk) ||
      (previousReconnect.current && !roomState.signaling_reconnecting);
    previousNetwork.current = networkOk;
    previousReconnect.current = roomState.signaling_reconnecting;
    const engine = engineRef.current!;
    engine.setSignalingReconnecting(Boolean(roomState.signaling_reconnecting));
    if (!roomState.active || roomState.signaling_reconnecting) return;
    const recover = () => { void engine.recoverUnhealthyPeers(); };
    if (recovered) recover();
    window.addEventListener("online", recover);
    return () => window.removeEventListener("online", recover);
  }, [networkOk, roomState.active, roomState.signaling_reconnecting]);

  // Poll getStats() every 1 second while in an active room
  useEffect(() => {
    if (!roomState.active) return;
    const statsTimer = window.setInterval(() => {
      void engineRef.current?.emitStats();
    }, 1000);
    return () => {
      window.clearInterval(statsTimer);
    };
  }, [roomState.active]);

  const sampleInputAmplitude = useCallback(() => {
    return engineRef.current?.sampleAmplitudes().input ?? 0;
  }, []);
  const sampleMemberAmplitude = useCallback((id: string, local: boolean) =>
    engineRef.current?.sampleMemberAmplitude(id, local) ?? 0, []);

  const sampleOutputAmplitude = useCallback(() => {
    return engineRef.current?.sampleAmplitudes().output ?? 0;
  }, []);

  const toggleMute = useCallback((fromShortcut = false) => {
    const engine = engineRef.current!;
    const next = !engine.isMuted();
    if (!next && autoMuteRef.current && powerGuards.current.size > 0) return;
    if (!next) privacyMute.current = false;
    engine.setMuted(next);
    setMuted(next);
    if (fromShortcut) {
      setShortcutToggleCount((c) => c + 1);
    }
  }, []);

  const toggleDeafen = useCallback(() => {
    const engine = engineRef.current!;
    const next = !engine.isDeafened();
    engine.setDeafened(next);
    setDeafened(next);
  }, []);

  const setPeerVolume = useCallback((peerId: string, volume: number) => {
    const applied = engineRef.current?.setPeerVolume(peerId, volume) ?? volume;
    setPeerVolumes((prev) => ({ ...prev, [peerId]: applied }));
    return applied;
  }, []);

  const changeInputDevice = useCallback(
    async (deviceId: string | null) => {
      await engineRef.current?.switchInputDevice(deviceId);
    },
    [],
  );

  const changeOutputDevice = useCallback(
    async (deviceId: string | null) => {
      await engineRef.current?.setOutputDevice(deviceId);
    },
    [],
  );

  // Sync output device if updated before track arrives
  useEffect(() => {
    if (outputDeviceId) {
      void engineRef.current?.setOutputDevice(outputDeviceId);
    }
  }, [outputDeviceId]);

  useEffect(() => {
    engineRef.current?.setInputGain(inputGain);
  }, [inputGain]);

  useEffect(() => {
    engineRef.current?.setOutputVolume(outputVolume);
  }, [outputVolume]);

  useEffect(() => {
    if (!audioOptions) return;
    engineRef.current?.setOpusLowLatency(audioOptions.opusLowLatency);
    engineRef.current?.setPlayoutDelayMs(audioOptions.playoutDelayMs);
    void engineRef.current?.setAudioProcessingOptions({
      echoCancellation: audioOptions.echoCancellation,
      noiseSuppression: audioOptions.noiseSuppression,
      autoGainControl: audioOptions.autoGainControl,
    });
  }, [
    audioOptions?.echoCancellation,
    audioOptions?.noiseSuppression,
    audioOptions?.autoGainControl,
    audioOptions?.opusLowLatency,
    audioOptions?.playoutDelayMs,
  ]);

  const resolveOutputDeviceLoss = useCallback(async (newDeviceId: string | null) => {
    await engineRef.current?.resolveOutputDeviceLoss(newDeviceId);
  }, []);

  const changeInputGain = useCallback((gain: number) => {
    return engineRef.current?.setInputGain(gain) ?? gain;
  }, []);

  const changeOutputVolume = useCallback((volume: number) => {
    return engineRef.current?.setOutputVolume(volume) ?? volume;
  }, []);

  const recoverPeers = useCallback(async () => {
    await engineRef.current?.recoverUnhealthyPeers(true);
  }, []);

  return {
    ...share,
    player, appCapture, shareMix,
    setPeerShareVolume(id: string, volume: number) {
      const applied = share.setPeerShareVolume(id, volume);
      setShareMix(previous => ({...previous, [id]: {...previous[id], volume: applied}}));
    },
    setPeerShareMuted(id: string, value: boolean) {
      share.setPeerShareMuted(id, value);
      setShareMix(previous => ({...previous, [id]: {...previous[id], muted: value}}));
    },
    deafenNextJoin,
    muted,
    deafened,
    peerVolumes,
    shortcutToggleCount,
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
    setPeerVolume,
    changeInputDevice,
    changeOutputDevice,
    resolveOutputDeviceLoss,
    changeInputGain,
    changeOutputVolume,
    recoverPeers,
  };
}
