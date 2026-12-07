import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { IconCheck, IconCopy } from "./Icons";

export function CopyChannelName({name}: {name: string}) {
  const {t} = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = t(copied ? "copied" : "copyChannelName");
  return <button type="button" title={label} aria-label={label} className="shrink-0 rounded p-1 hover:bg-elevated"
    onClick={() => void navigator.clipboard.writeText(name).then(() => setCopied(true)).catch(() => setCopied(false))}>
    {copied ? <IconCheck size={14}/> : <IconCopy size={14}/>}
  </button>;
}
