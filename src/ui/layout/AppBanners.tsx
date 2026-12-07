import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { localizeMessage } from "../../i18n/translate";
import { toFriendlyError } from "../../session/errorTranslator";
import type { useSession } from "../../session/useSession";
import type { useFriends } from "../../session/useFriends";
import type { useVoice } from "../../voice/useVoice";
import { IconAlert, IconClose, IconRefresh } from "../Icons";

export function AppBanners({session, friends, syntheticAudio, inputDeviceLost, iceRestartState,
  transferMessage, openSettings, retryConnections}: {
  session: ReturnType<typeof useSession>;
  friends: ReturnType<typeof useFriends>;
  syntheticAudio?: boolean;
  inputDeviceLost: boolean;
  iceRestartState: ReturnType<typeof useVoice>["iceRestartState"];
  transferMessage: string;
  openSettings: (tab: "audio") => void;
  retryConnections: () => Promise<void>;
}) {
  const { language, t } = useI18n();
  const { roomState, networkStatus, networkAlert, unexpectedDisconnect, error, setError,
    handoverState, dismissHandover } = session;
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [bannerDismissed, setBannerDismissed] = useState(false);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  // Automatically reset dismissed state when a new disconnect/alert/device-loss condition occurs
  const alertFingerprint = `${!isOnline}|${!networkStatus.ok ? networkStatus.reason : ""}|${unexpectedDisconnect}|${networkAlert?.message ?? ""}|${roomState.mesh_warnings.length}|${inputDeviceLost}`;
  useEffect(() => {
    setBannerDismissed(false);
  }, [alertFingerprint]);

  const friendlyError = error ? toFriendlyError(error, language) : null;
  const globalBanner = (() => {
    if (roomState.active && roomState.signaling_reconnecting) {
      return { tone: "warn" as const, text: t("signalingReconnectNotice") };
    }
    if (bannerDismissed) return null;
    if (!isOnline) {
      return {
        tone: "danger" as const,
        text: t("offlineNotice"),
      };
    }
    if (!networkStatus.ok) {
      return {
        tone: "danger" as const,
        text: networkStatus.reason && language === "zh-CN" ? localizeMessage(language, networkStatus.reason) : t("theNetworkAdapterWentOffline"),
      };
    }
    if (inputDeviceLost) {
      return {
        tone: "warn" as const,
        text: t("microphoneLostNotice"),
      };
    }
    if (unexpectedDisconnect) {
      return {
        tone: "warn" as const,
        text: t("signalingInterrupted"),
      };
    }
    if (networkAlert) {
      return {
        tone: "warn" as const,
        text: networkAlert.kind === "auth_err" ? toFriendlyError(networkAlert.message, language).title : localizeMessage(language, networkAlert.message),
      };
    }
    if (roomState.mesh_warnings.length > 0) {
      const w = roomState.mesh_warnings[0];
      return {
        tone: "warn" as const,
        text: t("meshWarning", { first: w.peer_a_name, second: w.peer_b_name }),
      };
    }
    return null;
  })();

  return (<div className="pointer-events-none absolute inset-x-0 top-3 z-40 flex flex-col items-center gap-2 px-4 [&>div]:pointer-events-auto [&>div]:w-full [&>div]:max-w-2xl [&>div]:rounded-xl [&>div]:border [&>div]:shadow-lg [&>div]:backdrop-blur-sm">
    {friends.friendFeedback && <div role={friends.hasError ? "alert" : "status"}
      className={`flex items-center justify-between gap-3 border-b px-5 py-2 text-sm ${friends.hasError ? "bg-danger-surface border-danger-border text-danger-text" : "bg-elevated border-border-subtle"}`}>
      <span>{friends.friendFeedback}</span><button onClick={friends.dismissFeedback}>{t("dismiss")}</button>
    </div>}
    {syntheticAudio && <div className="px-5 py-1 text-xs bg-warn-surface text-warn-text">{t("stressModeSyntheticAudio")}</div>}
    {(handoverState.statusMessage || handoverState.pendingTarget || handoverState.working) && !handoverState.migration && (
      <div role={handoverState.statusError ? "alert" : "status"} className={`flex items-center justify-between border-b px-5 py-2 text-sm ${handoverState.statusError
        ? "bg-danger-surface border-danger-border text-danger-text" : "bg-elevated border-border-subtle"}`}>
        {handoverState.pendingTarget ? t("transferAwaitingMember") :
          handoverState.working ? t("transferringHost") : transferMessage}
        {!handoverState.pendingTarget && !handoverState.working && <button onClick={dismissHandover}>{t("dismiss")}</button>}
      </div>
    )}
    {globalBanner && (
      <div
        className={`px-5 py-2 border-b text-[12px] flex items-center justify-between gap-3 shrink-0 ${
          globalBanner.tone === "danger"
            ? "bg-danger-surface border-danger-border text-danger-text"
            : "bg-warn-surface border-warn-border text-warn-text"
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <IconAlert size={14} className="shrink-0" />
          <span className="truncate">{globalBanner.text}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {inputDeviceLost && (
            <button
              type="button"
              onClick={() => openSettings("audio")}
              className="px-2.5 py-1 rounded bg-warn/20 hover:bg-warn/30 border border-warn-border text-[11px] font-medium"
            >
              {t("selectMic")}
            </button>
          )}
          {roomState.active && (!inputDeviceLost || roomState.signaling_reconnecting) && (
            <button
              type="button"
              onClick={() => void retryConnections()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-elevated/60 hover:bg-elevated border border-current/25 text-[11px] font-medium"
            >
              <IconRefresh
                size={12}
                className={iceRestartState.status === "restarting" ? "animate-spin" : ""}
              />
              <span>{t("retryNow")}</span>
            </button>
          )}
          <button
            type="button"
            hidden={roomState.signaling_reconnecting}
            onClick={() => setBannerDismissed(true)}
            className="text-[11px] opacity-75 hover:opacity-100 px-1"
          >
            {t("dismiss")}
          </button>
        </div>
      </div>
    )}

    {friendlyError && (
      <div className="px-4 py-2.5 rounded-xl bg-danger-surface border border-danger-border text-danger-text text-[12px] flex items-start justify-between gap-3 shrink-0">
        <div className="flex items-start gap-2 min-w-0">
          <IconAlert size={15} className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div className="font-semibold">{friendlyError.title}</div>
            <div className="opacity-85 text-[11px] mt-0.5">
              {friendlyError.suggestion}
            </div>
            {friendlyError.detail && (
              <div className="opacity-70 font-mono text-[10px] mt-1 break-all">
                {friendlyError.detail}
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setError(null)}
          className="p-0.5 opacity-75 hover:opacity-100 shrink-0"
        >
          <IconClose size={14} />
        </button>
      </div>
    )}
  </div>);
}
