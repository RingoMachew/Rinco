import { AvatarImage } from "../AvatarImage";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { FriendRecord, PeerSummary } from "../../session/types";
import type { RoomChat } from "../../session/useRoomChat";
import { EmojiPicker } from "./EmojiPicker";

const errors = {
  chat_rate_limited: "chatRate", chat_empty: "chatBlank", chat_too_long: "chatTooLong",
  chat_pending: "chatPending", chat_unconfirmed: "chatUnconfirmed",
} as const;

export function ChatPanel({ chat, friends, reconnecting, peers, avatars }: {
  peers: PeerSummary[];
  avatars: Map<string, string>;
  chat: RoomChat; friends: Map<string, FriendRecord>; reconnecting: boolean;
}) {
  const { language, t } = useI18n();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<keyof typeof errors | null>(null);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const count = Array.from(draft).length;
  const blocked = sending || reconnecting;
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [chat.messages]);
  async function send() {
    if (busy.current || blocked || !draft.trim() || count > 500) return;
    busy.current = true;
    setSending(true);
    setError(null);
    try { await chat.send(draft); setDraft(""); }
    catch (reason) { setError(String(reason) as keyof typeof errors); }
    finally { busy.current = false; setSending(false); }
  }
  function insert(emoji: string) {
    const start = input.current?.selectionStart ?? draft.length;
    const end = input.current?.selectionEnd ?? start;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    if (Array.from(next).length > 500) return;
    setDraft(next);
    input.current?.focus();
    if (input.current) requestAnimationFrame(() => input.current?.setSelectionRange(start + emoji.length, start + emoji.length));
  }
  return <aside aria-label={t("roomChat")} className="absolute inset-y-0 right-0 z-10 flex w-80 max-w-full flex-col border-l border-border-subtle bg-surface lg:static lg:shrink-0">
    <header className="flex items-center justify-between border-b border-border-subtle px-4 py-2">
      <strong>{t("roomChat")}</strong><button aria-label={t("close")} onClick={chat.toggle}>×</button>
    </header>
    <div ref={list} role="log" className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3">
      {!chat.messages.length && <p className="text-sm text-fg-muted">{t("chatEmpty")}</p>}
      {chat.messages.map(m => {
        const name = friends.get(m.from_device_fp ?? "")?.note || m.from_nickname;
        const peer = peers.find(p => p.peer_id === m.from_peer_id);
        const image = avatars.get(peer?.avatar_hash ?? "");
        return <article key={m.id}>
        <header className="flex items-baseline justify-between gap-2 text-xs text-fg-muted">
          <span className="flex min-w-0 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-elevated uppercase">
              <AvatarImage key={image} src={image} name={name} />
            </span>
            <strong className="truncate text-fg">{name}</strong>
          </span>
          <time dateTime={m.ts}>{new Date(m.ts).toLocaleTimeString(language, {hour:"2-digit",minute:"2-digit"})}</time>
        </header>
        <p className="whitespace-pre-wrap break-words text-sm">{m.text}</p>
      </article>;
      })}
    </div>
    <div className="border-t border-border-subtle p-3">
      <textarea ref={input} rows={2} value={draft} disabled={sending} autoComplete="off" spellCheck={false}
        aria-label={t("chatPlaceholder")} placeholder={t("chatPlaceholder")}
        className="w-full resize-none rounded-lg bg-elevated p-2 text-sm"
        onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            e.preventDefault(); void send();
          }
        }} />
      <div className="flex items-center gap-2">
        <EmojiPicker disabled={blocked} onPick={insert} />
        <span className="ml-auto text-xs text-fg-muted">{count}/500</span>
        <button className="rounded-lg bg-highest px-3 py-1 disabled:opacity-50"
          disabled={blocked || !draft.trim() || count > 500} onClick={send}>{t("chatSend")}</button>
      </div>
      {(error || reconnecting) && <p role="status" className="text-xs text-warn-text">
        {t(reconnecting || !error ? "chatUnavailable" : errors[error] ?? "chatUnavailable")}
      </p>}
    </div>
  </aside>;
}
