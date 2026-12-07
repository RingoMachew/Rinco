import { useState, type ClipboardEvent } from "react";
import { useI18n } from "../../i18n";
import { parseChannelInvitePaste } from "../../session/channelInvite";
import { inviteModeError, type InviteError } from "../../session/inviteMode";
import { toFriendlyError } from "../../session/errorTranslator";
import { IconEye, IconEyeOff } from "../Icons";

export const field = "block w-full mt-1 rounded-lg bg-elevated border border-border-subtle px-3 py-2 text-sm focus:border-accent";
export const panel = "rounded-xl border border-border-subtle bg-surface p-5 space-y-4";
export const action = "rounded-lg bg-highest px-3 py-2 text-sm hover:bg-border-strong disabled:opacity-50";

export function PasswordField({value, onChange}: {value: string; onChange: (s: string) => void}) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return <div className="relative"><label>{t("channelPassword")}
    <input className={field + " pr-10"} type={visible ? "text" : "password"} maxLength={64}
      placeholder={t("optionalPassword")} value={value} onChange={e => onChange(e.target.value)} />
  </label><button type="button" className="absolute bottom-2.5 right-3" title={t(visible ? "hidePassword" : "showPassword")}
    onClick={() => setVisible(!visible)}>{visible ? <IconEyeOff size={16}/> : <IconEye size={16}/>}</button></div>;
}

export function ChannelJoinForm({lockedId, busy, onJoin}: {
  lockedId?: string; busy: boolean; onJoin: (code: string, password: string) => Promise<void>;
}) {
  const { t, language } = useI18n();
  const [id, setId] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<InviteError>(null);
  const [failure, setFailure] = useState("");
  const [working, setWorking] = useState(false);
  function paste(e: ClipboardEvent<HTMLInputElement>) {
    const bundle = parseChannelInvitePaste(e.clipboardData.getData("text"));
    if (bundle.inviteCode && bundle.channelId) {
      e.preventDefault();
      if (!lockedId) setId(bundle.channelId);
      setCode(bundle.inviteCode);
    }
  }
  return <form className={panel + " text-xs text-fg-secondary"} onSubmit={async e => {
    e.preventDefault();
    if (working || busy) return;
    setWorking(true); setFailure("");
    try {
      const invite = code.trim();
      const issue = await inviteModeError(invite, "persistent", lockedId ?? id);
      setError(issue);
      if (!issue) await onJoin(invite, password);
    } catch (err) { setFailure(String(err)); }
    finally { setWorking(false); }
  }}>
    <h2 className="text-base font-semibold text-fg">{t(lockedId ? "joinWithNewInvite" : "joinChannel")}</h2>
    <label className="block">{t("channelId")}<input className={field} required readOnly={!!lockedId} aria-label={t("channelId")}
      value={lockedId ?? id} onPaste={paste} onChange={e => setId(e.target.value)} /></label>
    <label className="block">{t("inviteCode")}<input className={field} required value={code} onPaste={paste}
      placeholder={t("pasteLv2OrLv1InviteCode")} onChange={e => setCode(e.target.value)} /></label>
    <PasswordField value={password} onChange={setPassword}/>
    <button type="submit" className={action} disabled={busy || working || !(lockedId ?? id).trim() || !code.trim()}>{t("joinChannel")}</button>
    {(error || failure) && <p role="alert" className="text-danger-text">{error ? t(error) : toFriendlyError(failure, language).title}</p>}
  </form>;
}
