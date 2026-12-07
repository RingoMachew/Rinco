import { useI18n } from "../../i18n";
import { useEffect, useState } from "react";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import { IconClose, IconEye, IconEyeOff, IconHash, IconLock } from "../Icons";

interface CreateChannelModalProps {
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
}: CreateChannelModalProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [port, setPort] = useState("0");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [startImmediately, setStartImmediately] = useState(true);

  useEffect(() => {
    if (!open) {
      setPort("0");
      setPassword("");
      setShowPwd(false);
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = name.trim().replace(/^#+/, "").slice(0, 28);
    if (!cleaned) return;
    await onCreate(cleaned, password, startImmediately, parseListenPort(port));
    setName("");
    setPassword("");
    onClose();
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
              {t("createPersistentChannel")}
            </h2>
            <p className="text-[12px] text-fg-secondary mt-0.5">
              {t("savedChannelHint")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-elevated"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <label className="block space-y-1">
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
          </label>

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

          <ListenPortField value={port} onChange={setPort} />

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
          </label>
        </div>

        <div className="px-5 py-3.5 border-t border-border-subtle flex items-center justify-end gap-2 bg-base/40">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-[13px] text-fg-secondary hover:text-fg hover:bg-elevated"
          >
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="px-4 py-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-on text-[13px] font-medium"
          >
            {t("createChannel")}
          </button>
        </div>
      </form>
    </div>
  );
}
