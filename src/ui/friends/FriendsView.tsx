import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { FriendRecord } from "../../session/types";
import type { FriendsState } from "../../session/useFriends";
import { IconCopy, IconUsers } from "../Icons";

const panel = "rounded-xl border border-border-subtle bg-surface p-4 space-y-3";
const button = "rounded-lg border border-border-subtle bg-elevated px-3 py-1.5 text-xs hover:bg-highest disabled:opacity-50";
const field = "min-w-0 flex-1 rounded-lg border border-border-subtle bg-base px-3 py-2 text-sm";

export function FriendRequests({ model }: { model: FriendsState }) {
  const { t } = useI18n();
  return model.incomingRequests.map(req => <div key={req.request_id}
    className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-elevated px-5 py-2 text-sm">
    <IconUsers size={16} /><span className="flex-1">{t("friendRequestNotice", {name: req.from_nickname})}</span>
    <button className={button} onClick={() => void model.respondFriendRequest(req, true)}>{t("acceptFriend")}</button>
    <button className={button} onClick={() => void model.respondFriendRequest(req, false)}>{t("decline")}</button>
  </div>);
}

function FriendRow({ record, model, focusSequence }: { focusSequence?: number; record: FriendRecord; model: FriendsState }) {
  const { t } = useI18n();
  const [note, setNote] = useState(record.note);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => setNote(record.note), [record.note]);
  const name = record.note || record.nickname || record.device_fp.slice(0, 12);
  const row = useRef<HTMLLIElement>(null);
  const [highlight, setHighlight] = useState(false);
  useEffect(() => {
    if (!focusSequence) { setHighlight(false); return; }
    row.current?.scrollIntoView({block:"center", behavior:"smooth"});
    setHighlight(true);
    const timer = setTimeout(() => setHighlight(false), 1600);
    return () => clearTimeout(timer);
  }, [focusSequence]);
  return <li ref={row} className={panel + (highlight ? " ring-2 ring-accent" : "")}>
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0"><strong className="break-words">{name}</strong>
        {record.note && <span className="ml-2 text-xs text-fg-muted">{record.nickname}</span>}
      </div>
      {!confirm && <button className={button} onClick={() => setConfirm(true)}>{t("removeFriend")}</button>}
    </div>
    {confirm && <div className="flex flex-wrap items-center gap-2 text-xs text-danger-text">
      {t("confirmRemoveFriend", {name})}
      <button className={button} onClick={() => void model.removeFriend(record.device_fp)}>{t("removeFriend")}</button>
      <button className={button} onClick={() => setConfirm(false)}>{t("cancel")}</button>
    </div>}
    <form className="flex items-center gap-2" onSubmit={async e => {
      e.preventDefault();
      await model.updateFriend(record.device_fp, note);
    }}>
      <input aria-label={t("friendNote")} placeholder={t("friendNote")} maxLength={32}
        className={field} value={note} onChange={e => setNote(e.target.value)} />
      <button className={button} disabled={record.note === note}>{t("saveFriendNote")}</button>
    </form>
    <label className="flex items-center gap-3 text-xs text-fg-secondary">
      {t("friendVolume")}
      <input type="range" min={0} max={2} step={0.05} className="min-w-0 flex-1 accent-accent"
        value={record.preferred_volume} onChange={e => model.changeFriendVolume(record.device_fp, Number(e.target.value))} />
      <span className="w-10 text-right tabular-nums">{Math.round(record.preferred_volume * 100)}%</span>
    </label>
  </li>;
}

export function FriendsView({ model, focusedFriendFp, focusSequence }: { focusedFriendFp?: string; focusSequence?: number; model: FriendsState }) {
  const { t } = useI18n();
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    setCopied(false);
    setCopyFailed(false);
  }, [model.myCard]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    if (!model.myCard) return;
    try {
      await navigator.clipboard.writeText(model.myCard.card);
      setCopyFailed(false);
      setCopied(true);
    } catch { setCopyFailed(true); }
  };
  return <section className="h-full overflow-y-auto">
    <header className="flex h-14 items-center gap-2 border-b border-border-subtle px-5">
      <IconUsers size={18} /><h1 className="font-semibold">{t("friends")}</h1>
    </header>
    <FriendRequests model={model} />
    <div className="mx-auto max-w-4xl space-y-6 p-5">
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={panel}>
          <h2 className="font-semibold">{t("myFriendCard")}</h2>
          <p className="text-xs text-fg-secondary">{t("friendCardHelp")}</p>
          <div className="text-xs text-fg-muted">{t("friendFingerprint")} · <code title={model.myCard?.device_fp}>{model.myCard?.device_fp?.slice(0, 12) || "—"}</code></div>
          <button className={button} disabled={!model.myCard} onClick={copy}><IconCopy size={13} className="mr-2 inline" />
            {copied ? t("copied") : t("copyFriendCard")}</button>
          {copyFailed && <span role="alert" className="ml-2 text-xs text-danger-text">{t("copyFailed")}</span>}
        </section>
        <form className={panel} onSubmit={async e => {
          e.preventDefault();
          if (!input.trim() || submitting) return;
          setSubmitting(true);
          if (await model.addFriendByCard(input)) setInput("");
          setSubmitting(false);
        }}>
          <h2 className="font-semibold">{t("addByCard")}</h2>
          <input className={field + " w-full"} aria-label={t("friendCardInput")} placeholder={t("friendCardInput")}
            spellCheck={false} value={input} disabled={submitting} onChange={e => setInput(e.target.value)} />
          <button disabled={submitting || !input.trim()} className="rounded-lg bg-accent px-4 py-2 text-xs text-accent-on disabled:opacity-50">{t("addFriend")}</button>
        </form>
      </div>
      <div className="flex items-center justify-between"><h2 className="font-semibold">{t("friendList")} · {model.friends.length}</h2>
        <button className={button} onClick={() => { void model.refresh(); void model.refreshCard(); }}>{t("refresh")}</button>
      </div>
      {model.friends.length ? <ul className="grid gap-3 md:grid-cols-2">
        {model.friends.map(record => <FriendRow key={record.device_fp} record={record} model={model} focusSequence={record.device_fp === focusedFriendFp ? focusSequence ?? 1 : undefined} />)}
      </ul> : <p className="text-sm text-fg-muted">{t("noFriends")}</p>}
    </div>
  </section>;
}
