import { useI18n } from "../../i18n";
import { FriendBypassToggle } from "../friends/FriendBypassToggle";
import type { CertModeSetting } from "../../session/types";
import { IconRefresh } from "../Icons";
import type { SettingsModalProps } from "./SettingsModal";


export function SettingsNetworkTab({
  friendBypass,
  settings,
  adapters,
  onUpdateSettings,
  onRefreshAdapters,
}: Pick<SettingsModalProps,
  "friendBypass" |
  "settings" |
  "adapters" |
  "onUpdateSettings" |
  "onRefreshAdapters"
>) {
  const { t } = useI18n();
  return (
    <>
      <div className="flex items-center justify-between">
        <h3 className="text-[14px] font-semibold text-fg">
          {t("networkInterfaceSecurity")}
        </h3>
        <button
          type="button"
          onClick={() => void onRefreshAdapters()}
          className="inline-flex items-center gap-1 text-[11px] text-fg-secondary hover:text-fg"
        >
          <IconRefresh size={12} />
          <span>{t("refresh")}</span>
        </button>
      </div>

      <label className="block space-y-1.5">
        <span className="text-[12px] text-fg-secondary">
          {t("preferredListeningInterfaceHost")}
        </span>
        <select
          value={settings.preferred_interface_ip ?? ""}
          onChange={(e) =>
            void onUpdateSettings({
              preferred_interface_ip: e.target.value || null,
            })
          }
          className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle font-mono text-[12px] text-fg"
        >
          <option value="">{t("autoSelectPreferVpnAdapters")}</option>
          {adapters.map((a) => (
            <option key={`${a.name}-${a.ip}`} value={a.ip}>
              {a.vpn_name ? `[${a.vpn_name}] ` : a.is_radmin ? "[Radmin] " : ""}
              {a.ip} — {a.name}
            </option>
          ))}
        </select>
      </label>

      <label className="block space-y-1.5">
        <span className="text-[12px] text-fg-secondary">
          {t("tlsCertificateMode")}
        </span>
        <select
          value={settings.cert_mode}
          onChange={(e) =>
            void onUpdateSettings({
              cert_mode: e.target.value as CertModeSetting,
            })
          }
          className="w-full px-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg"
        >
          <option value="persistent_device">
            {t("persistentDeviceCertificateRecommendedForReconnect")}
          </option>
          <option value="ephemeral">
            {t("ephemeralPerRoomCertificateOneTime")}
          </option>
        </select>
      </label>

      <FriendBypassToggle {...friendBypass} />

      <label className="flex items-center justify-between gap-4 px-3.5 py-3 rounded-lg bg-elevated border border-border-subtle cursor-pointer">
        <div>
          <div className="text-[13px] font-medium text-fg">
            {t("strictSubnetOnly")}
          </div>
          <div className="text-[11px] text-fg-muted">
            {t("onlyAllowPeersFromTheSame")}
          </div>
        </div>
        <input
          type="checkbox"
          checked={settings.strict_subnet_only}
          onChange={(e) =>
            void onUpdateSettings({
              strict_subnet_only: e.target.checked,
            })
          }
          className="accent-accent w-4 h-4"
        />
      </label>
    </>
  );
}
