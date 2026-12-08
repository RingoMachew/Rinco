import { useI18n } from "../i18n";
import { soundEffectsAudible, useSoundEffects } from "../voice/soundEffects";
import { useCallback, useMemo, useRef, useState } from "react";
import { useSession } from "../session/useSession";
import { useStressConfig } from "../session/useStressConfig";
import { invoke } from "@tauri-apps/api/core";
import { useFriends } from "../session/useFriends";
import { useSettings } from "../settings/useSettings";
import { useVoice } from "../voice/useVoice";

export function useAppAudio(session: ReturnType<typeof useSession>) {
  const { roomState, appendLog, networkStatus, handoverState, retrySignaling } = session;
  const toggleMuteRef = useRef<(fromShortcut: boolean) => void>(() => {});
  const handleShortcutToggle = useCallback((fromShortcut: boolean) => {
    toggleMuteRef.current(fromShortcut);
  }, []);

  const { config: stress, password: stressPassword } = useStressConfig();
  const { loaded, settings, updateSettings, applyMuteShortcut, rememberCloseAction, setCustomSoundName } = useSettings(
    handleShortcutToggle,
    appendLog,
  );

  const { language, t } = useI18n(settings.language);
  const audioOptions = useMemo(
    () => ({
      echoCancellation: settings.echo_cancellation,
      noiseSuppression: settings.noise_suppression,
      autoGainControl: settings.auto_gain_control,
      opusLowLatency: settings.opus_low_latency,
      playoutDelayMs: settings.playout_delay_ms,
    }),
    [
      settings.echo_cancellation,
      settings.noise_suppression,
      settings.auto_gain_control,
      settings.opus_low_latency,
      settings.playout_delay_ms,
    ],
  );

  const voice = useVoice(
    roomState,
    settings.input_device_id,
    settings.output_device_id,
    settings.input_gain,
    settings.output_volume,
    settings.default_unmuted_on_join,
    appendLog,
    audioOptions,
    networkStatus.ok,
    settings.auto_mute_on_lock,
    stress?.syntheticAudio,
    stress?.toneHz,
    handoverState.migrationHost,
  );

  const { peerVolumes, setPeerVolume, outputDeviceLost, deafened, recoverPeers, toggleMute } = voice;
  const friends = useFriends(roomState, loaded, t, peerVolumes, setPeerVolume);
  const [savingBypass, setSavingBypass] = useState(false);
  const bypassInFlight = useRef(false);
  const friendBypass = {
    enabled: !!settings.allow_friends_password_bypass,
    busy: savingBypass || !loaded,
    onChange: async (enabled: boolean) => {
      if (bypassInFlight.current || !loaded) return;
      bypassInFlight.current = true;
      setSavingBypass(true);
      try {
        await updateSettings({ allow_friends_password_bypass: enabled }, true);
        if (roomState.active && roomState.role === "host")
          await invoke("cmd_set_friends_bypass", { enabled });
      } catch (err) { friends.onError(err); }
      finally { bypassInFlight.current = false; setSavingBypass(false); }
    },
  };
  const soundsAudible = loaded && settings.output_volume > 0 && (roomState.active
    ? !outputDeviceLost && soundEffectsAudible(settings.sound_effects_enabled, deafened, Boolean(stress?.syntheticAudio))
    : settings.sound_effects_enabled);
  const [soundRevision, setSoundRevision] = useState(0);
  const previewSound = useSoundEffects(roomState, soundsAudible, settings.custom_join_sound_name,
    settings.output_device_id, settings.output_volume, soundRevision);
  const soundChanged = (name: string | null) => {
    setCustomSoundName(name);
    setSoundRevision(revision => revision + 1);
  };
  const retryConnections = async () => {
    await Promise.all([retrySignaling(), recoverPeers()]);
  };

  toggleMuteRef.current = toggleMute;

  return { voice, friends, friendBypass, soundsAudible, previewSound, retryConnections,
    stress, stressPassword, settings, loaded, language, t, updateSettings, applyMuteShortcut, rememberCloseAction, setCustomSoundName: soundChanged };
}
