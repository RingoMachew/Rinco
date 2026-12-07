import { useI18n } from "../i18n";
export function parseListenPort(value: string): number {
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0;
}

export function ListenPortField({ value, onChange }: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <label className="block space-y-1">
      <span className="text-[11px] font-medium text-fg-secondary">{t("listenPort")} <span className="text-fg-muted">{t("portAuto")}</span></span>
      <input type="number" min={0} max={65535} step={1} value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-lg border border-border-subtle bg-elevated px-3 py-2 font-mono text-[12px] text-fg" />
    </label>
  );
}
