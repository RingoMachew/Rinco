import { useI18n } from "../../i18n";
import { useState } from "react";
import { IconAlert, IconHeadphones } from "../Icons";

interface OutputDeviceLostModalProps {
  open: boolean;
  outputDevices: MediaDeviceInfo[];
  onConfirm: (newDeviceId: string | null) => Promise<void>;
}

export function OutputDeviceLostModal({
  open,
  outputDevices,
  onConfirm,
}: OutputDeviceLostModalProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      await onConfirm(selectedId || null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="w-full max-w-md rounded-xl bg-surface border border-warn-border shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border-subtle flex items-center gap-2.5 bg-warn-surface/60">
          <IconAlert size={18} className="text-warn shrink-0" />
          <h2 className="text-[15px] font-semibold text-fg">
            {t("outputDeviceDisconnected")}
          </h2>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-[13px] text-fg-secondary leading-relaxed">
            {t("outputDisconnectedHint")}
          </p>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium text-fg-secondary flex items-center gap-1.5">
              <IconHeadphones size={13} />
              <span>{t("selectOutputDeviceToResume")}</span>
            </span>
            <select
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
            >
              <option value="">{t("systemDefaultSpeaker")}</option>
              {outputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || t("outputId", { id: d.deviceId.slice(0, 8) })}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="px-5 py-3.5 border-t border-border-subtle bg-base/40 flex items-center justify-end">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="px-4 py-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-on text-[13px] font-medium"
          >
            {submitting ? t("resuming") : t("confirmResumePlayback")}
          </button>
        </div>
      </div>
    </div>
  );
}
