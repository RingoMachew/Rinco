import type { Avatar } from "../../session/useAvatars";
import { useI18n } from "../../i18n";
import { useEffect, useState } from "react";
import { type FriendBypassProps } from "../friends/FriendBypassToggle";
import type { AppSettings, NetworkAdapterInfo } from "../../session/types";
import { IconClose, IconKeyboard, IconShield, IconSliders } from "../Icons";
import { type RincoThemeId } from "../theme";
import { SettingsAudioTab } from "./SettingsAudioTab";
import { SettingsAppearanceTab } from "./SettingsAppearanceTab";
import { SettingsNetworkTab } from "./SettingsNetworkTab";

type SettingsTab = "audio" | "appearance" | "network";

export interface SettingsModalProps {
  initialTab?: SettingsTab;
  avatar: Avatar | null;
  avatarLoadFailed: boolean;
  onAvatarChange: (image: Avatar | null) => void;
  friendBypass: FriendBypassProps;
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  adapters: NetworkAdapterInfo[];
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  themeId: RincoThemeId;
  onSelectTheme: (id: RincoThemeId) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  canPreview: boolean;
  preview: () => Promise<void>;
  onSoundName: (name: string | null) => void;
  shortcutToggleCount: number;
  onApplyShortcut: (shortcut: string) => Promise<string>;
  onChangeInputDevice: (id: string | null) => Promise<void>;
  onChangeOutputDevice: (id: string | null) => Promise<void>;
  onChangeInputGain: (gain: number) => void;
  onChangeOutputVolume: (vol: number) => void;
  onRefreshAdapters: () => Promise<NetworkAdapterInfo[]>;
  onRefreshDevices: () => Promise<void>;
}

export function SettingsModal(props: SettingsModalProps) {
  const { initialTab = "audio", open, onClose, settings, onApplyShortcut } = props;
  const { t } = useI18n();
  const [tab, setTab] = useState<SettingsTab>("audio");
  useEffect(() => { if (open) setTab(initialTab); }, [open, initialTab]);
  const [shortcutDraft, setShortcutDraft] = useState(settings.mute_shortcut);
  const [shortcutFeedback, setShortcutFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    setShortcutDraft(settings.mute_shortcut);
  }, [settings.mute_shortcut]);

  if (!open) return null;

  const handleShortcutSave = async () => {
    setShortcutFeedback(null);
    try {
      const reg = await onApplyShortcut(shortcutDraft.trim());
      setShortcutFeedback({ ok: true, message: reg });
    } catch (err) {
      setShortcutDraft(settings.mute_shortcut);
      setShortcutFeedback({ ok: false, message: String(err) });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div className="w-full max-w-[740px] h-[560px] rounded-xl bg-surface border border-border-strong shadow-2xl flex flex-col overflow-hidden">
        <div className="h-13 px-5 border-b border-border-subtle flex items-center justify-between shrink-0">
          <h2 className="text-[15px] font-semibold text-fg">{t("settings")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-elevated"
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="flex-1 flex min-h-0">
          <nav className="w-[184px] shrink-0 border-r border-border-subtle p-3 space-y-1 bg-base/40">
            {[
              { id: "audio" as const, label: t("audio"), icon: IconSliders },
              {
                id: "appearance" as const,
                label: t("shortcutsTheme"),
                icon: IconKeyboard,
              },
              {
                id: "network" as const,
                label: t("networkSecurity"),
                icon: IconShield,
              },
            ].map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                    active
                      ? "bg-highest text-fg"
                      : "text-fg-secondary hover:bg-elevated hover:text-fg"
                  }`}
                >
                  <Icon size={15} className={active ? "text-accent-ring" : ""} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {tab === "audio" && <SettingsAudioTab {...props}/>}
            {tab === "appearance" && <SettingsAppearanceTab {...props} shortcutDraft={shortcutDraft} setShortcutDraft={setShortcutDraft}
              shortcutFeedback={shortcutFeedback} handleShortcutSave={handleShortcutSave}/>}
            {tab === "network" && <SettingsNetworkTab {...props}/>}
          </div>
        </div>

        <div className="h-13 px-5 border-t border-border-subtle bg-base/40 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-accent hover:bg-accent-hover text-accent-on text-[13px] font-medium"
          >
            {t("done")}
          </button>
        </div>
      </div>
    </div>
  );
}
