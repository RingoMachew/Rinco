import { inviteModeError, type InviteError } from "../../session/inviteMode";
import { toFriendlyError } from "../../session/errorTranslator";
import { useI18n } from "../../i18n";
import { useEffect, useState } from "react";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import { IconClose, IconEye, IconEyeOff, IconHash, IconLock } from "../Icons";

interface CreateChannelModalProps {
  onJoin: (inviteCode: string, password: string) => Promise<void>;
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onCreate: (name: string, password: string, startImmediately: boolean, port: number) => Promise<void>;
}

export function CreateChannelModal({
  open,
  busy,
  onClose,
  onCreate,
  onJoin,
}: CreateChannelModalProps) {
  const { t, language } = useI18n();
  const [tab, setTab] = useState<"create" | "join">("create");
  const [invite, setInvite] = useState("");
  const [error, setError] = useState<InviteError>(null);
  const [failure, setFailure] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");
  const [port, setPort] = useState("0");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [startImmediately, setStartImmediately] = useState(true);

  useEffect(() => {
    if (!open) {
      setName("");
      setStartImmediately(true);
      setTab("create");
      setInvite("");
      setError(null);
      setFailure("");
      setPort("0");
      setPassword("");
      setShowPwd(false);
    }
  }, [open]);

  if (!open) return null;

  const cleaned = name.trim().replace(/^#+/, "").trim().slice(0, 28);
  const friendly = failure ? toFriendlyError(failure, language) : null;
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submitting) return;
    setSubmitting(true);
    setError(null);
    setFailure("");
    try {
      if (tab === "join") {
        const code = invite.trim();
        const issue = await inviteModeError(code, "persistent");
        if (issue) { setError(issue); return; }
        await onJoin(code, password);
      } else {
        if (!cleaned) return;
        await onCreate(cleaned, password, startImmediately, parseListenPort(port));
      }
      setName("");
      onClose();
    } catch (err) {
      setFailure(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <form
        noValidate
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-xl bg-surface border border-border-strong shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-border-subtle flex items-center justify-between">
          <div>
            <h2 className="text-[15px] font-semibold text-fg">
              {t("channels")}
            </h2>
            <p className="text-[12px] text-fg-secondary mt-0.5">
              {t("savedChannelHint")}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-elevated"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div role="tablist" aria-label={t("channels")} className="flex gap-2">
            {(["create", "join"] as const).map(value => <button type="button" role="tab" key={value}
              aria-selected={tab === value} disabled={submitting || busy}
              className="rounded-md px-3 py-2 text-sm aria-selected:bg-elevated aria-selected:text-accent"
              onClick={() => { setTab(value); setPassword(""); setError(null); setFailure(""); }}>
              {t(value === "create" ? "createChannel" : "joinChannel")}
            </button>)}
          </div>
          {tab === "join" ? <label className="block space-y-1 text-xs">
            {t("inviteCode")}
            <input value={invite} onChange={e => setInvite(e.target.value)} placeholder={t("pasteLv2OrLv1InviteCode")}
              className="block w-full rounded-lg bg-elevated border border-border-subtle px-3 py-2" />
          </label> : <label className="block space-y-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("channelName")}
            </span>
            <div className="relative flex items-center">
              <IconHash
                size={14}
                className="absolute left-3 text-fg-muted pointer-events-none"
              />
              <input
                autoFocus
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("channelNameExample")}
                className="w-full pl-9 pr-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent"
              />
            </div>
          </label>}

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("channelPassword")}
            </span>
            <div className="relative flex items-center">
              <IconLock
                size={14}
                className="absolute left-3 text-fg-muted pointer-events-none"
              />
              <input
                type={showPwd ? "text" : "password"}
                maxLength={64}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t("optionalPassword")}
                className="w-full pl-9 pr-9 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => setShowPwd((v) => !v)}
                title={showPwd ? t("hidePassword") : t("showPassword")}
                className="absolute right-2.5 text-fg-muted hover:text-fg p-1"
              >
                {showPwd ? <IconEyeOff size={14} /> : <IconEye size={14} />}
              </button>
            </div>
          </label>

          {tab === "create" && <><ListenPortField value={port} onChange={setPort} />

          <label className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-elevated border border-border-subtle cursor-pointer">
            <div>
              <div className="text-[13px] font-medium text-fg">
                {t("startHostingImmediately")}
              </div>
              <div className="text-[11px] text-fg-muted">
                {t("openVoiceRoomRightAfterCreating")}
              </div>
            </div>
            <input
              type="checkbox"
              checked={startImmediately}
              onChange={(e) => setStartImmediately(e.target.checked)}
              className="accent-accent w-4 h-4"
            />
          </label></>}
          {error && <p role="alert" className="text-sm text-warn-text">{t(error)}</p>}
          {friendly && <div role="alert" className="space-y-1 text-sm text-danger-text">
            <p>{friendly.title}</p>
            {friendly.suggestion && <p>{friendly.suggestion}</p>}
            {friendly.detail && <p className="break-words text-xs">{friendly.detail}</p>}
          </div>}
        </div>

        <div className="px-5 py-3.5 border-t border-border-subtle flex items-center justify-end gap-2 bg-base/40">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-[13px] text-fg-secondary hover:text-fg hover:bg-elevated"
          >
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || submitting || !(tab === "create" ? cleaned : invite.trim())}
            className="px-4 py-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-on text-[13px] font-medium"
          >
            {t(tab === "create" ? "createChannel" : "joinChannel")}
          </button>
        </div>
      </form>
    </div>
  );
}
