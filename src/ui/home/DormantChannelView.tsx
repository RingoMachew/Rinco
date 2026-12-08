import { CopyChannelName } from "../CopyChannelName";
import { AvatarSettings } from "../modals/AvatarSettings";
import { ChannelJoinForm } from "./ChannelJoinForm";
import { useI18n, type TranslationKey } from "../../i18n";
import { toFriendlyError } from "../../session/errorTranslator";
import { useState } from "react";
import { IconEye, IconEyeOff, IconHash, IconLock, IconRadio, IconRefresh } from "../Icons";
import type { LocalChannelItem } from "../../session/types";

interface DormantChannelViewProps {
  channelPicture?: string;
  onPicture: (data: string | null) => Promise<void>;
  initialPassword?: string;
  onJoin: (code: string, password: string) => Promise<void>;
  channel: LocalChannelItem;
  busy: boolean;
  confirmDelete: boolean;
  setConfirmDelete: (confirm: boolean) => void;
  onDelete: (channelId: string) => Promise<void>;
  onStartAsHost: (channel: LocalChannelItem, password: string) => Promise<void>;
  onReconnectLastHost: (channel: LocalChannelItem, password: string) => Promise<void>;
}

export function DormantChannelView({
  channel, channelPicture, onPicture,
  busy, confirmDelete, setConfirmDelete,
  onDelete, onJoin, initialPassword = "",
  onStartAsHost,
  onReconnectLastHost,
}: DormantChannelViewProps) {
  const { language, t } = useI18n();
  const [password, setPassword] = useState(initialPassword);
  const [deleting, setDeleting] = useState(false);
  const [startWithoutPassword, setStartWithoutPassword] = useState(false);
  const needsPasswordChoice = channel.passwordProtected !== false && !password.trim();
  const [showPwd, setShowPwd] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeNote, setProbeNote] = useState<TranslationKey>("noActiveHost");
  const [probeError, setProbeError] = useState("");

  const handleProbe = async () => {
    setProbing(true);
    setProbeError("");
    setProbeNote("probingTheLastKnownHost");
    try {
      if (channel.inviteCode) {
        await onReconnectLastHost(channel, password);
      } else {
        await new Promise((r) => setTimeout(r, 450));
        setProbeNote("noHostResponse");
      }
    } catch (err) {
      setProbeError(String(err));
    } finally {
      setProbing(false);
    }
  };

  return (
    <div className="h-full flex flex-col min-h-0">
      <header className="h-14 shrink-0 px-6 border-b border-border-subtle bg-base flex items-center justify-between">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconHash size={16} className="text-fg-muted" />
          <h1 className="min-w-0 truncate text-[15px] font-semibold text-fg">{channel.name}</h1><CopyChannelName name={channel.name}/>
          <span className="px-2 py-0.5 rounded-full bg-elevated border border-border-subtle text-[11px] text-fg-muted">
            {t("dormant")}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-3 text-xs">
          {confirmDelete && <button disabled={deleting} onClick={() => setConfirmDelete(false)}>{t("cancel")}</button>}
          <button disabled={busy || deleting} className="rounded border border-danger-border px-2 py-1 text-danger-text"
            onClick={async () => {
              if (!confirmDelete) { setConfirmDelete(true); return; }
              setDeleting(true);
              try { await onDelete(channel.channelId); }
              finally { setDeleting(false); setConfirmDelete(false); }
            }}>{confirmDelete ? t("confirmDelete") : t("deleteChannel")}</button>
          <span className="min-w-0 truncate font-mono text-fg-muted" title={channel.channelId}>{channel.channelId}</span>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col p-6">
        <div className="m-auto w-full max-w-md rounded-xl bg-surface border border-border-subtle p-6 text-center space-y-5">
          <AvatarSettings channel src={channelPicture} onSave={onPicture}/>
          <div className="w-12 h-12 mx-auto rounded-full bg-elevated border border-border-subtle flex items-center justify-center text-accent-ring">
            <IconRadio size={22} />
          </div>

          <div className="space-y-1">
            <h2 className="text-[16px] font-semibold text-fg">
              {t("channelIsCurrentlyDormant")}
            </h2>
            <p className="text-[12px] text-fg-secondary">{probeError ? toFriendlyError(probeError, language).suggestion : t(probeNote)}</p>
          </div>

          <div className="relative flex items-center text-left">
            <IconLock
              size={14}
              className="absolute left-3 text-fg-muted pointer-events-none"
            />
            <input
              type={showPwd ? "text" : "password"}
              maxLength={64}
              value={password}
              onChange={e => {
                setPassword(e.target.value);
                if (e.target.value) setStartWithoutPassword(false);
              }}
              placeholder={t("channelPasswordOptional")}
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

          {needsPasswordChoice && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={startWithoutPassword} onChange={e => setStartWithoutPassword(e.target.checked)} />
            {t("startWithoutPassword")}
          </label>}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={busy || probing || (needsPasswordChoice && !startWithoutPassword)}
              onClick={() => void onStartAsHost(channel, password).catch(() => {}) }
              className="flex-1 py-2 px-4 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-on text-[13px] font-medium transition-colors"
            >
              {busy ? t("starting") : t("startAsHost")}
            </button>
            <button
              type="button"
              disabled={busy || probing}
              onClick={() => void handleProbe()}
              className="inline-flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-lg bg-highest hover:bg-border-strong disabled:opacity-50 border border-border-subtle text-fg text-[13px] font-medium transition-colors"
            >
              <IconRefresh size={14} className={probing ? "animate-spin" : ""} />
              <span>{channel.inviteCode ? t("reconnect") : t("probeAgain")}</span>
            </button>
          </div>

          <p className="text-[11px] text-fg-muted">
            {t("dormantInviteHint")}
          </p>
        </div>
        <div className="mx-auto mt-4 w-full max-w-md"><ChannelJoinForm lockedId={channel.channelId} busy={busy || probing} onJoin={onJoin}/></div>
      </div>
    </div>
  );
}
