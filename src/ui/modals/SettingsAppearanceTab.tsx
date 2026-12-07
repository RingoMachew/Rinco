import { AvatarSettings } from "./AvatarSettings";
import { useI18n } from "../../i18n";
import { THEME_OPTIONS } from "../theme";
import type { SettingsModalProps } from "./SettingsModal";

interface ShortcutProps {
  shortcutDraft: string;
  setShortcutDraft: (value: string) => void;
  shortcutFeedback: { ok: boolean; message: string } | null;
  handleShortcutSave: () => Promise<void>;
}

export function SettingsAppearanceTab({
  avatar,
  avatarLoadFailed,
  onAvatarChange,
  settings,
  themeId,
  onSelectTheme,
  onUpdateSettings,
  shortcutToggleCount,
  shortcutDraft, setShortcutDraft, shortcutFeedback, handleShortcutSave,
}: Pick<SettingsModalProps,
  "avatar" |
  "avatarLoadFailed" |
  "onAvatarChange" |
  "settings" |
  "themeId" |
  "onSelectTheme" |
  "onUpdateSettings" |
  "shortcutToggleCount"
> & ShortcutProps) {
  const { language, t } = useI18n();
  return (
    <>
      <AvatarSettings nickname={settings.nickname} image={avatar} loadFailed={avatarLoadFailed} onChange={onAvatarChange} />
      <label className="flex items-center justify-between text-sm">
        {t("language")}
        <select value={language} onChange={e => void onUpdateSettings({ language: e.target.value === "zh-CN" ? "zh-CN" : "en" })}
          className="rounded-lg border border-border-subtle bg-elevated px-3 py-2">
          <option value="en" lang="en">English</option>
          <option value="zh-CN" lang="zh-CN">简体中文</option>
        </select>
      </label>
      <div className="space-y-2.5">
        <h3 className="text-[14px] font-semibold text-fg">
          {t("globalMuteShortcut")}
        </h3>
        <p className="text-[12px] text-fg-secondary">
          {t("worksGloballyWhileGamingEG")}
        </p>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={shortcutDraft}
            onChange={(e) => setShortcutDraft(e.target.value)}
            placeholder="Ctrl+Shift+M"
            className="flex-1 px-3 py-2 rounded-lg bg-elevated border border-border-subtle font-mono text-[13px] text-fg focus:outline-none focus:border-accent"
          />
          <button
            type="button"
            onClick={() => void handleShortcutSave()}
            className="px-3.5 py-2 rounded-lg bg-accent hover:bg-accent-hover text-accent-on text-[12px] font-medium"
          >
            {t("apply")}
          </button>
        </div>
        <p className="text-[11px] text-fg-muted">{t("triggeredCountTimes", { count: shortcutToggleCount })}</p>
        {shortcutFeedback && (
          <div
            className={`px-3 py-2 rounded-lg text-[11px] font-mono border ${
              shortcutFeedback.ok
                ? "bg-online-subtle/40 border-online/40 text-online-text"
                : "bg-danger-surface border-danger-border text-danger-text"
            }`}
          >
            {shortcutFeedback.ok ? t("registeredShortcut", { shortcut: shortcutFeedback.message }) : shortcutFeedback.message}
          </div>
        )}
      </div>

      <section className="space-y-2.5 pt-2 border-t border-border-subtle">
        <h3 className="text-[14px] font-semibold text-fg">{t("desktopPrivacy")}</h3>
        <label className="flex items-center justify-between gap-3 text-sm">
          {t("closePreference")}
          <select value={settings.close_action} onChange={e => void onUpdateSettings({
            close_action: e.target.value as typeof settings.close_action
          })} className="rounded-lg border border-border-subtle bg-elevated px-3 py-2">
            <option value="ask">{t("askOnClose")}</option>
            <option value="quit">{t("quitRinco")}</option>
            <option value="minimize">{t("hideToTray")}</option>
          </select>
        </label>
        <label className="flex items-center justify-between gap-3 text-sm">
          {t("autoMuteMicrophoneOnLockOr")}
          <input type="checkbox" className="accent-accent w-4 h-4" checked={settings.auto_mute_on_lock}
            onChange={e => void onUpdateSettings({ auto_mute_on_lock: e.target.checked })} />
        </label>
      </section>

      <div className="space-y-2.5 pt-2 border-t border-border-subtle">
        <h3 className="text-[14px] font-semibold text-fg">
          {t("appearanceTheme")}
        </h3>
        <div className="grid grid-cols-2 gap-3">
          {THEME_OPTIONS.map((opt) => {
            const active = opt.id === themeId;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onSelectTheme(opt.id)}
                className={`p-3 rounded-xl border text-left flex items-center gap-3 transition-colors ${
                  active
                    ? "bg-highest border-accent"
                    : "bg-elevated border-border-subtle hover:border-border-strong"
                }`}
              >
                <span
                  className="w-8 h-8 rounded-full border border-border-strong flex items-center justify-center shrink-0"
                  style={{ backgroundColor: opt.swatchBg }}
                >
                  <span
                    className="w-3 h-3 rounded-full"
                    style={{ backgroundColor: opt.swatchAccent }}
                  />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-fg">
                    {t(opt.label)}
                  </div>
                  <div className="text-[11px] text-fg-muted truncate">
                    {t(opt.description)}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
