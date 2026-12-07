import { useI18n } from "../../i18n";

export interface FriendBypassProps {
  enabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean) => void;
}

export function FriendBypassToggle({ enabled, busy, onChange }: FriendBypassProps) {
  const { t } = useI18n();
  return <label className="flex items-center gap-3 text-xs">
    <input className="accent-accent" type="checkbox" checked={enabled} disabled={busy}
      onChange={e => onChange(e.target.checked)} />
    <span>{t("friendBypass")}<small className="block text-fg-muted">{t("friendBypassHint")}</small></span>
  </label>;
}
