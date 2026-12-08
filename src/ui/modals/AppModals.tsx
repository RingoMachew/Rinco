import { listen } from "@tauri-apps/api/event";
import { CloseConfirmModal, type CloseChoice } from "./CloseConfirmModal";
import { useEffect, useState } from "react";
import type { ComponentProps } from "react";
import { useI18n } from "../../i18n";
import type { useSession } from "../../session/useSession";
import { HandoverModal } from "./HandoverModal";
import { SettingsModal } from "./SettingsModal";
import { OutputDeviceLostModal } from "./OutputDeviceLostModal";

export function AppModals({rememberCloseAction, session, settingsProps, outputProps, leaveHost, setLeaveHost,
  transfer, openTransfer, closeTransfer, transferMessage, selectedIp}: {
  rememberCloseAction: (choice: CloseChoice) => void;
  session: ReturnType<typeof useSession>;
  settingsProps: ComponentProps<typeof SettingsModal>;
  outputProps: ComponentProps<typeof OutputDeviceLostModal>;
  leaveHost: string | null;
  setLeaveHost: (value: string | null) => void;
  transfer: { peerId?: string } | null;
  openTransfer: () => void;
  closeTransfer: () => void;
  transferMessage: string;
  selectedIp: string;
}) {
  const { t } = useI18n();
  const [closeRequested, setCloseRequested] = useState(false);
  useEffect(() => {
    const unlisten = listen("desktop://close-requested", () => setCloseRequested(true));
    return () => { void unlisten.then(off => off()); };
  }, []);
  const { settings } = settingsProps;
  const { roomState, handoverState, stopRoom, dismissHandover, requestHandover,
    acceptHandover, completeHandoverJoin, rejectHandover } = session;
  return (<>
    {leaveHost === roomState.host_instance_id && roomState.active && roomState.role === "host" && (
      <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4">
        <dialog open role="alertdialog" aria-labelledby="leave-room-title" aria-describedby="leave-room-prompt"
          className="relative m-auto max-w-md space-y-4 rounded-xl border border-border-subtle bg-elevated p-5 text-sm text-fg"
          onKeyDown={e => { if (e.key === "Escape") setLeaveHost(null); }}>
          <h2 id="leave-room-title" className="font-semibold">{t("leaveRoom")}</h2>
          <p id="leave-room-prompt">{t("hostLeavePrompt")}</p>
          <div className="flex flex-wrap justify-end gap-3">
            <button autoFocus onClick={() => setLeaveHost(null)}>{t("cancel")}</button>
            <button className="text-danger-text" onClick={() => { setLeaveHost(null); void stopRoom(); }}>{t("leaveAnyway")}</button>
            <button className="rounded-lg bg-accent px-3 py-2 text-accent-on" onClick={() => {
              setLeaveHost(null); openTransfer();
            }}>{t("transferHost")}</button>
          </div>
        </dialog>
      </div>
    )}
    {(transfer || handoverState.incomingRequest || handoverState.migration) && (
      <HandoverModal
        key={handoverState.incomingRequest?.handover_id ?? handoverState.migration?.handover_id ?? transfer?.peerId ?? "request"}
        initialPeerId={transfer?.peerId}
        peers={roomState.peers.filter(p => p.role !== "host" && p.capabilities.includes("host_handover_v1"))}
        request={handoverState.incomingRequest} migration={handoverState.migration}
        status={transferMessage} busy={handoverState.working}
        onRequest={(target, stay) => { closeTransfer(); void requestHandover(target, stay); }}
        onAccept={(port, password) => void acceptHandover({ port, password, bindIp: selectedIp,
          certMode: settings.cert_mode, nickname: roomState.peers.find(p => p.peer_id === roomState.local_peer_id)?.nickname?.trim() || settings.nickname,
          strictSubnetOnly: settings.strict_subnet_only })}
        onJoin={password => void completeHandoverJoin(password)}
        onCancel={() => {
          closeTransfer();
          if (handoverState.incomingRequest) void rejectHandover();
          else dismissHandover();
        }}
      />
    )}
    <SettingsModal {...settingsProps} />
    <OutputDeviceLostModal {...outputProps} />
    {closeRequested && <CloseConfirmModal onDismiss={() => setCloseRequested(false)} onRemember={rememberCloseAction} />}
  </>);
}
