import { AvatarSettings } from "../modals/AvatarSettings";
import { limitChannelName } from "../../session/channelName";
import { EmojiPicker } from "../room/EmojiPicker";
import { useState } from "react";
import { useI18n } from "../../i18n";
import type { NetworkAdapterInfo } from "../../session/types";
import { toFriendlyError } from "../../session/errorTranslator";
import type { LocalChannelItem } from "../../session/types";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import { IconHash, IconRefresh } from "../Icons";
import { ChannelJoinForm, PasswordField, panel, field, action } from "./ChannelJoinForm";

interface Props {
  busy: boolean; channels: LocalChannelItem[]; activeId?: string;
  selectedIp: string; adapters: NetworkAdapterInfo[]; onRefreshAdapters: () => void;
  onSelectAdapter: (ip: string) => void; maxMembers: number;
  onCreate: (name: string, password: string, start: boolean, port: number, max: number, show: boolean, picture: string | null) => Promise<void>;
  onJoin: (code: string, password: string) => Promise<void>;
  onEnter: (id: string) => void; onStart: (channel: LocalChannelItem, password: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function ChannelsView(props: Props) {
  const { t, language } = useI18n();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [port, setPort] = useState("0");
  const [max, setMax] = useState(props.maxMembers);
  const [start, setStart] = useState(true);
  const [picture, setPicture] = useState<string | null>(null);
  const [show, setShow] = useState(true);
  const [confirm, setConfirm] = useState("");
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState("");
  const cleaned = name.trim().replace(/^#+/, "").trim();
  const busy = props.busy || working;
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setWorking(true); setFailure("");
    try { await fn(); } catch (err) { setFailure(String(err)); }
    finally { setWorking(false); }
  }
  return <section className="h-full overflow-y-auto">
    <header className="h-14 px-6 flex items-center gap-2 border-b border-border-subtle"><IconHash size={17}/>
      <h1 className="font-semibold">{t("persistentChannels")}</h1></header>
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <div className="grid items-start gap-5 md:grid-cols-2">
        <form className={panel + " text-xs text-fg-secondary"} onSubmit={e => {
          e.preventDefault();
          if (cleaned) void run(() => props.onCreate(cleaned, password, start, parseListenPort(port), max, show, picture));
        }}>
          <h2 className="text-base font-semibold text-fg">{t("createChannel")}</h2>
          <div className="flex items-end gap-2">
            <label className="min-w-0 flex-1">{t("channelName")}
              <input required className={field + " h-10"} value={name}
                placeholder={t("channelNameExample")} onChange={e => setName(limitChannelName(e.target.value))} />
            </label>
            <EmojiPicker align="bottom-right" disabled={busy}
              buttonClassName="grid h-10 w-10 place-items-center rounded-lg border border-border-subtle bg-elevated text-base hover:bg-highest disabled:opacity-50"
              onPick={emoji => setName(prev => limitChannelName(prev + emoji))} />
          </div>
          <AvatarSettings channel src={picture ? `data:image/${picture.startsWith("/9j/") ? "jpeg" : "webp"};base64,${picture}` : undefined}
            onSave={async data => setPicture(data)}/>
          <div className="flex items-end gap-2"><label className="flex-1 min-w-0">{t("listenAdapter")}
            <select className={field} value={props.selectedIp} onChange={e => props.onSelectAdapter(e.target.value)}>
              {props.adapters.map(a => <option key={a.ip} value={a.ip}>{a.name} · {a.ip}</option>)}</select>
          </label><button type="button" className={action} aria-label={t("refreshAdapters")} onClick={props.onRefreshAdapters}><IconRefresh size={14}/></button></div>
          <ListenPortField value={port} onChange={setPort}/>
          <PasswordField value={password} onChange={setPassword}/>
          <label className="block">{t("maxMembersCount", {count:max})}
            <input type="range" min={2} max={10} value={max} className="block w-full accent-accent" onChange={e => setMax(Number(e.target.value))}/></label>
          <label className="flex gap-2"><input type="checkbox" checked={start} onChange={e => setStart(e.target.checked)}/>{t("startHostingImmediately")}</label>
          <label className="flex gap-2"><input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)}/>{t("showMemberCount")}</label>
          <button type="submit" disabled={busy || !cleaned} className="rounded-lg bg-accent text-accent-on px-4 py-2 disabled:opacity-50">{t("createChannel")}</button>
        </form>
        <ChannelJoinForm busy={busy} onJoin={props.onJoin}/>
      </div>
      {failure && <p role="alert" className="text-danger-text">{toFriendlyError(failure, language).title}</p>}
      <h2 className="font-semibold">{t("savedChannels")}</h2>
      {!props.channels.length && <p className="text-sm text-fg-muted">{t("noSavedChannels")}</p>}
      {props.channels.map(ch => {
        const online = ch.channelId === props.activeId;
        return <div key={ch.channelId} className="flex flex-wrap items-center gap-3 rounded-xl border border-border-subtle bg-surface p-4">
          <button className="min-w-0 flex-1 text-left" onClick={() => props.onEnter(ch.channelId)}>
            <strong className="block truncate">{ch.name}</strong><code className="text-xs text-fg-muted">{ch.channelId}</code>
          </button><span className="text-xs text-fg-secondary">{t(online ? "live" : "dormant")}</span>
          <button className={action} disabled={busy} onClick={() => online || ch.passwordProtected !== false ? props.onEnter(ch.channelId) : void run(() => props.onStart(ch, ""))}>{t(online || ch.passwordProtected !== false ? "openRoom" : "startAsHost")}</button>
          {confirm === ch.channelId && <button onClick={() => setConfirm("")}>{t("cancel")}</button>}
          <button className="text-xs text-danger-text disabled:opacity-40" disabled={busy || online} onClick={() => {
            if (confirm !== ch.channelId) setConfirm(ch.channelId);
            else void run(async () => { await props.onDelete(ch.channelId); setConfirm(""); });
          }}>{t(confirm === ch.channelId ? "confirmDelete" : "deleteChannel")}</button>
        </div>;
      })}
    </div>
  </section>;
}
