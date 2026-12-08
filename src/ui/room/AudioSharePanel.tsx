import { useRef, useState } from "react";
import { AppCaptureControls } from "./AppCaptureControls";
import { useI18n } from "../../i18n";
import { toFriendlyError } from "../../session/errorTranslator";
import type { RoomStateSnapshot } from "../../session/types";
import type { useSession } from "../../session/useSession";
import type { useFriends } from "../../session/useFriends";
import type { useVoice } from "../../voice/useVoice";

export type ShareControls = Pick<ReturnType<typeof useVoice>,
  "player" | "appCapture" | "stopAudioShare" | "shareMix" | "shareError" | "setPeerShareVolume" | "setPeerShareMuted" |
  "shareListening" | "setShareListening"> &
  Pick<ReturnType<typeof useSession>, "setAudioSharePolicy" | "stopPeerAudioShare">;

function time(seconds: number) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2, "0")).join(":");
}

export function AudioSharePanel({room, friends, controls}: {
  room: RoomStateSnapshot; friends: ReturnType<typeof useFriends>; controls: ShareControls;
}) {
  const {language, t} = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  function manage(action: Promise<void>) {
    setError("");
    void action.catch(err => setError(String(err)));
  }
  const {player, appCapture, shareListening, setShareListening} = controls;
  const [switching, setSwitching] = useState(false);
  const policy = room.audio_share;
  const host = room.role === "host";
  const active = policy?.active_sharers ?? [];
  const self = active.find(s => s.peer_id === room.local_peer_id);
  const [source, setSource] = useState<"file" | "app">(appCapture.active || self?.source === "app" ? "app" : "file");
  const local = self?.source === "file" || player.sharing;
  const message = error || (source === "app" && appCapture.error) || controls.shareError;
  async function selectSource(next: "file" | "app") {
    if (next === source || switching) return;
    setSwitching(true);
    setError("");
    try {
      if (self || player.sharing || appCapture.active) {
        const stopping = appCapture.release();
        await Promise.all([controls.stopAudioShare(), stopping]);
      } else player.pause();
      setSource(next);
    } catch { setError("invalid_share_request"); }
    finally { setSwitching(false); }
  }
  const button = "rounded border border-border-subtle bg-elevated px-2 py-1 hover:bg-highest disabled:opacity-40";
  return <section id="audio-share-panel" aria-label={t("shareAudio")}
    className="@container max-h-[35vh] shrink-0 overflow-y-auto border-t border-border-subtle bg-surface px-4 py-2 text-xs text-fg">
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className="font-semibold">{t("activeShares")}</h2>
          <button type="button" className={button + " font-semibold aria-pressed:border-accent aria-pressed:bg-accent aria-pressed:text-accent-on"}
            aria-pressed={shareListening} onClick={() => setShareListening(!shareListening)}>
            {t(shareListening ? "leaveShareAudio" : "joinShareAudio")}
          </button>
        </div>
        {!active.length && <p className="text-fg-muted">{t("noShares")}</p>}
        {active.map(s => {
          const peer = room.peers.find(p => p.peer_id === s.peer_id);
          const name = friends.byFingerprint.get(peer?.device_fp ?? "")?.note || peer?.nickname || s.peer_id;
          const mix = controls.shareMix[s.peer_id];
          const volume = mix?.volume ?? 1;
          const self = s.peer_id === room.local_peer_id;
          return <div key={s.peer_id} className="space-y-1 border-b border-border-subtle pb-2">
            <p className="truncate" title={`${name} · ${s.title}`}><strong>{name}</strong> · {t(s.source === "file" ? "fileSource" : "appSource")} · {s.title}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              {self ? <><span>{t("youShare")}</span><button className={button} onClick={() => manage(controls.stopAudioShare())}>{t("stopShare")}</button></> : <>
                <input type="range" min="0" max="2" step=".05" className="w-20 max-w-full accent-accent" aria-label={t("shareVolumeFor", {name})}
                  value={volume} onChange={e => controls.setPeerShareVolume(s.peer_id, Number(e.target.value))}/>
                <span>{Math.round(volume * 100)}%</span>
                <button className={button} aria-pressed={!!mix?.muted}
                  onClick={() => controls.setPeerShareMuted(s.peer_id, !mix?.muted)}>{t(mix?.muted ? "unmuteShare" : "muteShare")}</button>
                {host && <button className={button} onClick={() => manage(controls.stopPeerAudioShare(s.peer_id))}>{t("stopShare")}</button>}
              </>}
            </div>
          </div>;
        })}
      </div>
      {host && <div className="w-[42%] min-w-0 border-l border-border-subtle pl-3 @xl:w-auto">
        <fieldset className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <legend className="mb-1 font-semibold">{t("sharePolicy")}</legend>
          <select className={button} aria-label={t("sharePolicy")} value={policy?.allow_all === false ? "host" : "all"}
            onChange={e => manage(controls.setAudioSharePolicy(e.target.value === "all", policy?.max_concurrent ?? 1))}>
            <option value="all">{t("shareAll")}</option><option value="host">{t("shareHost")}</option>
          </select>
          <label>{t("shareSlots")} <select className={button} value={policy?.max_concurrent ?? 1}
            onChange={e => manage(controls.setAudioSharePolicy(policy?.allow_all !== false, Number(e.target.value)))}>
            {Array.from({length:room.max_members}, (_, i) => <option key={i} value={i+1}>{i+1}</option>)}
          </select></label>
        </fieldset>
      </div>}
    </div>
    <div className="mt-2 border-t border-border-subtle pt-2">
      <div className="flex items-start gap-2">
        <div className="flex shrink-0 flex-col gap-1 @lg:flex-row" role="group" aria-label={t("shareAudio")}>
          {(["file","app"] as const).map(value => <button key={value} aria-pressed={source === value}
            disabled={switching} className={button + " aria-pressed:border-accent aria-pressed:text-accent"}
            onClick={() => void selectSource(value)}>{t(value === "file" ? "localMusic" : "appGameAudio")}</button>)}
        </div>
        <div className="min-w-0 flex-1 border-l border-border-subtle pl-3">
          {source === "app" ? <AppCaptureControls capture={appCapture} sharing={self?.source === "app"}
            disabled={switching || !!room.signaling_reconnecting} stop={() => manage(controls.stopAudioShare())}/> :
          <div className="flex flex-wrap items-center gap-1.5">
            <input hidden type="file" multiple accept="audio/*,video/mp4,.mp4,.m4a" ref={picker} onChange={e => {
              player.add(Array.from(e.target.files ?? [])); e.target.value = "";
            }}/>
            <button className={button} onClick={() => picker.current?.click()}>{t("addAudio")}</button>
            {player.current && <button className={button} onClick={() => player.clear()}>{t("clearPlaylist")}</button>}
            <button className={button} disabled={switching || (!local && (!player.current || room.signaling_reconnecting))}
              onClick={() => local ? player.stop() : player.start()}>{t(local ? "stopShare" : "startMusic")}</button>
          </div>}
        </div>
      </div>
      {source === "file" && player.current && <div className="mt-2 space-y-1">
          <p className="truncate font-medium">{player.current.title}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button className={button} disabled={player.index === 0} onClick={() => player.select(player.index - 1)}>{t("prevSong")}</button>
            <button className={button} onClick={() => player.playing ? player.pause() : void player.play()}>{t(player.playing ? "pauseSong" : "playSong")}</button>
            <button className={button} disabled={player.index + 1 >= player.queue.length} onClick={() => player.select(player.index + 1)}>{t("nextSong")}</button>
            <input type="range" className="w-24 accent-accent" aria-label={t("songPosition")} min="0" max={player.duration} step=".1" value={player.position}
              onChange={e => player.seek(Number(e.target.value))}/>
            <span className="tabular-nums">{time(player.position)} / {time(player.duration)}</span>
          </div>
          <label className="flex items-center gap-2">{t("monitorVolume")}
            <input type="range" min="0" max="2" step=".05" value={player.volume} onChange={e => player.setVolume(Number(e.target.value))}/>
            {Math.round(player.volume * 100)}%
          </label>
          <ol className="max-h-24 overflow-auto">{player.queue.map((item,i) => <li className="flex gap-2" key={item.url}>
            <button className="truncate text-left" aria-current={i === player.index} onClick={() => player.select(i,true)}>{item.title}</button>
            <button aria-label={t("removeSong",{name:item.title})} onClick={() => player.remove(i)}>×</button>
          </li>)}</ol>
        </div>}
    </div>
    {(message || player.error) && <p className="mt-2 text-warn-text" role="alert">{message ? toFriendlyError(message, language).title : t(player.error!)}</p>}
  </section>;
}
