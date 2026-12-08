import { AvatarImage } from "../AvatarImage";
import { useContextMenu } from "../ContextMenu";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { FriendRecord, PeerSummary } from "../../session/types";
import type { RoomChat } from "../../session/useRoomChat";
import { draftMentions, editMentions, mentioned, mentionChoices, mentionLabel, mentionTrigger, type MentionToken } from "../../session/chatMentions";
import { preflight, type AttachmentKind } from "../../session/chatAttachments";
import { ChatAttachmentView, type AttachmentActions } from "./ChatAttachmentView";
import { EmojiPicker } from "./EmojiPicker";

const errors = {
  attachment_busy: "chatPending", attachment_rate: "chatAttachmentRate", attachment_image_large: "chatImageLarge",
  attachment_file_large: "chatFileLarge", attachment_image_type: "chatImageType", attachment_invalid: "chatAttachmentFailed",
  chat_rate_limited: "chatRate", chat_empty: "chatBlank", chat_too_long: "chatTooLong",
  chat_pending: "chatPending", chat_unconfirmed: "chatUnconfirmed",
} as const;

export function ChatPanel({ chat, friends, reconnecting, peers, avatars, mentionPeerId, onMentionHandled }: {
  peers: PeerSummary[];
  avatars: Map<string, string>;
  chat: RoomChat; friends: Map<string, FriendRecord>; reconnecting: boolean;
  mentionPeerId?: string;
  onMentionHandled: () => void;
}) {
  const { language, t } = useI18n();
  const openMenu = useContextMenu();
  const attachments = useRef(new Map<string, AttachmentActions>());
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<keyof typeof errors | null>(null);
  const [sending, setSending] = useState(false);
  const [tokens, setTokens] = useState<MentionToken[]>([]);
  const [caret, setCaret] = useState(0);
  const [completing, setCompleting] = useState(false);
  const [selection, setSelection] = useState(0);
  const [file, setFile] = useState<{file: File; kind: AttachmentKind} | null>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const trigger = completing && mentionTrigger(draft, caret);
  const choices = trigger ? mentionChoices(peers, friends, chat.self, trigger.query, t("chatEveryone")) : [];
  const selected = Math.min(selection, choices.length - 1);
  const busy = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const count = Array.from(draft).length;
  const blocked = sending || reconnecting;
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [chat.messages]);
  async function send() {
    if (busy.current || blocked || (!draft.trim() && !file) || count > 500) return;
    busy.current = true;
    setSending(true);
    setError(null);
    try {
      const { mentions, mentionAll } = draftMentions(draft, tokens, peers, friends, chat.self);
      if (file) await chat.transfers.send(file.file, file.kind, draft, mentions, mentionAll);
      else await chat.send(draft, mentions, mentionAll);
      setDraft(""); setFile(null); setTokens([]); setCompleting(false);
    }
    catch (reason) { setError(String(reason) as keyof typeof errors); }
    finally { busy.current = false; setSending(false); }
  }
  function stage(candidate: File | undefined, kind?: AttachmentKind) {
    if (!candidate || !chat.filesEnabled || blocked) return;
    const resolved = kind ?? (candidate.type.startsWith("image/") ? "image" : "file");
    try { preflight(candidate, resolved); setFile({file: candidate, kind: resolved}); setError(null); }
    catch (reason) { setError((reason as Error).message as keyof typeof errors); }
  }
  function choose(index: number) {
    if (!trigger || !choices[index]) return;
    insertMention(choices[index], trigger.start, caret);
  }
  const insertMention = useCallback((choice: Pick<MentionToken, "id" | "label">, start: number, end: number, prefix = "") => {
    const value = "@" + choice.label + " ";
    const next = draft.slice(0, start) + prefix + value + draft.slice(end);
    input.current?.focus();
    if (Array.from(next).length > 500) { setError("chat_too_long"); return; }
    setError(null);
    setTokens([...editMentions(draft, next, tokens), { ...choice, start: start + prefix.length }]);
    setDraft(next); setCompleting(false);
    const pos = start + prefix.length + value.length;
    setCaret(pos);
    if (input.current) requestAnimationFrame(() => input.current?.setSelectionRange(pos, pos));
  }, [draft, tokens]);
  const mentionPeer = useCallback((peer: PeerSummary) => {
    const prefix = draft.length && !/\s$/u.test(draft) ? " " : "";
    insertMention({ id: peer.peer_id, label: mentionLabel(peer, friends) }, draft.length, draft.length, prefix);
  }, [draft, friends, insertMention]);
  useEffect(() => {
    if (!mentionPeerId || sending) return;
    const peer = peers.find(p => p.peer_id === mentionPeerId && p.peer_id !== chat.self);
    if (peer) mentionPeer(peer);
    onMentionHandled();
  }, [mentionPeerId, sending, peers, chat.self, mentionPeer, onMentionHandled]);
  function insert(emoji: string) {
    const start = input.current?.selectionStart ?? draft.length;
    const end = input.current?.selectionEnd ?? start;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    if (Array.from(next).length > 500) return;
    setTokens(editMentions(draft, next, tokens)); setCompleting(false);
    setDraft(next);
    input.current?.focus();
    if (input.current) requestAnimationFrame(() => input.current?.setSelectionRange(start + emoji.length, start + emoji.length));
  }
  return <aside onDragOver={e => { if (chat.filesEnabled && e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
    onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); stage(e.dataTransfer.files[0]); } }}
    aria-label={t("roomChat")} className="absolute inset-y-0 right-0 z-10 flex w-80 max-w-full flex-col border-l border-border-subtle bg-surface lg:static lg:shrink-0">
    <header className="flex items-center justify-between border-b border-border-subtle px-4 py-2">
      <strong>{t("roomChat")}</strong><button aria-label={t("close")} onClick={chat.toggle}>×</button>
    </header>
    <div ref={list} role="log" className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3">
      {!chat.messages.length && <p className="text-sm text-fg-muted">{t("chatEmpty")}</p>}
      {chat.messages.map(m => {
        const name = friends.get(m.from_device_fp ?? "")?.note || m.from_nickname;
        const peer = peers.find(p => p.peer_id === m.from_peer_id);
        const image = avatars.get(peer?.avatar_hash ?? "");
        const highlight = mentioned(m, chat.self);
        return <article key={m.id} tabIndex={-1}
          onContextMenu={event => openMenu(event, [
            { label: t("contextCopyText"), disabled: !m.text, copyText: m.text },
            { label: t("contextMentionSender"), disabled: !peer || peer.peer_id === chat.self || sending,
              action: () => { if (peer) mentionPeer(peer); } },
            { label: t("chatDownload"), disabled: !m.attachment, action: () => attachments.current.get(m.id)?.download() },
          ])}
          className={highlight ? "rounded-lg border border-accent bg-accent/10 p-2" : undefined}>
        <header className="flex items-baseline justify-between gap-2 text-xs text-fg-muted">
          <span className="flex min-w-0 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-elevated uppercase">
              <AvatarImage key={image} src={image} name={name} />
            </span>
            <strong className="truncate text-fg">{name}</strong>
          </span>
          {highlight && <strong className="text-accent">@</strong>}
          <time dateTime={m.ts}>{new Date(m.ts).toLocaleTimeString(language, {hour:"2-digit",minute:"2-digit"})}</time>
        </header>
        <p className="whitespace-pre-wrap break-words text-sm">{m.text}</p>
        {m.attachment && <ChatAttachmentView key={m.attachment.id} meta={m.attachment} transfers={chat.transfers}
          ref={actions => { if (actions) attachments.current.set(m.id, actions); else attachments.current.delete(m.id); }} />}
      </article>;
      })}
    </div>
    <div className="border-t border-border-subtle p-3">
      {choices.length > 0 && <div role="listbox" aria-label={t("chatMentions")} className="mb-1 max-h-36 overflow-y-auto rounded-lg bg-elevated">
        {choices.map((choice, i) => <button type="button" key={choice.id ?? "all"} role="option" aria-selected={i === selected}
          onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}
          className={"flex w-full items-center gap-2 px-2 py-1 text-left text-sm " + (i === selected ? "bg-highest" : "")}>
          {choice.id && <span className="grid size-5 place-items-center overflow-hidden rounded-full">
            <AvatarImage src={avatars.get(choice.avatar ?? "")} name={choice.label} /></span>}
          @{choice.label}
        </button>)}
      </div>}
      {file && <div className="flex justify-between gap-2 text-xs"><span className="truncate">{file.file.name}</span>
        <button disabled={sending} aria-label={t("close")} onClick={() => setFile(null)}>×</button></div>}
      <textarea ref={input} rows={2} value={draft} disabled={sending} autoComplete="off" spellCheck={false}
        aria-label={t("chatPlaceholder")} placeholder={t("chatPlaceholder")}
        className="w-full resize-none rounded-lg bg-elevated p-2 text-sm"
        onPaste={e => {
          const item = Array.from(e.clipboardData.items).find(i => i.kind === "file" && i.type.startsWith("image/"));
          if (item && chat.filesEnabled) { e.preventDefault(); stage(item.getAsFile() ?? undefined, "image"); }
        }}
        onSelect={e => setCaret(e.currentTarget.selectionStart)}
        onChange={e => {
          const next = e.target.value;
          setTokens(editMentions(draft, next, tokens)); setDraft(next); setCaret(e.target.selectionStart ?? next.length);
          setSelection(0); setCompleting(true);
        }} onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (choices.length && !e.shiftKey) {
            if (e.key === "Escape") { e.preventDefault(); setCompleting(false); return; }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault(); setSelection((selected + choices.length + (e.key === "ArrowDown" ? 1 : -1)) % choices.length); return;
            }
            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(selected); return; }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault(); void send();
          }
        }} />
      <div className="flex items-center gap-2">
        {chat.filesEnabled && <>
          <input hidden type="file" ref={imagePicker} accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={e => { stage(e.target.files?.[0], "image"); e.target.value = ""; }} />
          <input hidden type="file" ref={filePicker}
            onChange={e => { stage(e.target.files?.[0], "file"); e.target.value = ""; }} />
          <button disabled={blocked} className="text-xs" onClick={() => imagePicker.current?.click()}>{t("chatImage")}</button>
          <button disabled={blocked} className="text-xs" onClick={() => filePicker.current?.click()}>{t("chatFile")}</button>
        </>}
        <EmojiPicker disabled={blocked} onPick={insert} />
        <span className="ml-auto text-xs text-fg-muted">{count}/500</span>
        <button className="rounded-lg bg-highest px-3 py-1 disabled:opacity-50"
          disabled={blocked || (!draft.trim() && !file) || count > 500} onClick={send}>{t("chatSend")}</button>
      </div>
      {(error || reconnecting) && <p role="status" className="text-xs text-warn-text">
        {t(reconnecting || !error ? "chatUnavailable" : errors[error] ?? "chatUnavailable")}
      </p>}
    </div>
  </aside>;
}
