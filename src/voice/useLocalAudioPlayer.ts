import { useEffect, useMemo, useReducer } from "react";
import { LocalAudioPlayer } from "./localAudioPlayer.ts";
import type { useAudioShare } from "./useAudioShare.ts";

export function useLocalAudioPlayer(roomKey: string, share: ReturnType<typeof useAudioShare>,
  outputId: string | null, silent: boolean) {
  const [, changed] = useReducer(n => n + 1, 0);
  const {startAudioShare, stopAudioShare} = share;
  const player = useMemo(() => new LocalAudioPlayer({
    changed, publish: (track, title) => startAudioShare("file", track, title), stop: stopAudioShare,
  }), [roomKey, startAudioShare, stopAudioShare]);
  useEffect(() => () => player.dispose(), [player]);
  useEffect(() => player.setOutput(outputId, silent), [player, outputId, silent]);
  return player;
}
