import { useI18n } from "../../i18n";
import { useState } from "react";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import type { HandoverRequest, MigrationInvite, PeerSummary } from "../../session/types";

interface Props {
  peers: PeerSummary[];
  initialPeerId?: string;
  request: HandoverRequest | null;
  migration: MigrationInvite | null;
  status: string;
  busy: boolean;
  onRequest: (peer: string, stay: boolean) => void;
  onAccept: (port: number, password: string) => void;
  onJoin: (password: string) => void;
  onCancel: () => void;
}

export function HandoverModal({ peers, initialPeerId, request, migration, status, busy, onRequest, onAccept, onJoin, onCancel }: Props) {
  const { t } = useI18n();
  const [preferred, setSelected] = useState(initialPeerId ?? peers[0]?.peer_id ?? "");
  const selected = peers.some(p => p.peer_id === preferred) ? preferred : peers[0]?.peer_id ?? "";
  const [stay, setStay] = useState(true);
  const [port, setPort] = useState("0");
  const [password, setPassword] = useState("");
  const [publicHost, setPublicHost] = useState(false);
  const needsConfirmation = !!request?.password_protected && !password.trim();
  const field = "mt-1 w-full rounded border border-border-subtle bg-base px-3 py-2 text-fg";
  const wantsPassword = request || migration?.password_required;
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4">
    <form role="dialog" aria-modal="true" aria-labelledby="transfer-title"
      className="w-full max-w-md space-y-4 rounded-xl bg-elevated border border-border-subtle p-6 text-sm text-fg shadow-xl"
      onKeyDown={e => { if (e.key === "Escape" && !busy) onCancel(); }}
      onSubmit={e => {
        e.preventDefault();
        if (busy || (needsConfirmation && !publicHost)) return;
        if (migration) onJoin(password);
        else if (request) onAccept(parseListenPort(port), password);
        else if (selected) onRequest(selected, stay);
        setPassword("");
      }}>
      <h2 id="transfer-title" className="text-lg font-semibold">{migration ? t("joinTheNewHost") : request ? t("becomeTheHost") : t("transferHost")}</h2>
      {request && <>
        <p>{t("handoverRequest", { name: request.from_nickname, channel: request.channel_id, count: request.max_members })}</p>
        <ListenPortField value={port} onChange={setPort} />
      </>}
      {migration && <p>{t("newHostPrefix")} {migration.new_host_nickname}</p>}
      {wantsPassword && <label className="block">{request ? t("newRoomPasswordOptional") : t("roomPassword")}
        <input autoFocus={!!migration} className={field} type="password" autoComplete="new-password" value={password}
          required={!!migration} onChange={e => { setPassword(e.target.value); if (e.target.value.trim()) setPublicHost(false); }} />
      </label>}
      {needsConfirmation && <div className="space-y-2">
        <p>{t("handoverProtectedHint")}</p>
        <label><input type="checkbox" checked={publicHost} onChange={e => setPublicHost(e.target.checked)} /> {t("handoverPublicConfirm")}</label>
      </div>}
      {!request && !migration && <>
        <label className="block">{t("newHost")}
          <select autoFocus className={field} value={selected} onChange={e => setSelected(e.target.value)}>
            {peers.map(p => <option key={p.peer_id} value={p.peer_id}>{p.nickname || p.peer_id}</option>)}
          </select>
        </label>
        <label className="block">{t("afterTransfer")}
          <select className={field} value={stay ? "stay" : "leave"} onChange={e => setStay(e.target.value === "stay")}>
            <option value="stay">{t("stayAsMember")}</option><option value="leave">{t("leaveRoom")}</option>
          </select>
        </label>
      </>}
      {migration && status && <p role="status">{status}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={busy} onClick={onCancel}>{request ? t("decline") : t("cancel")}</button>
        <button disabled={busy || (needsConfirmation && !publicHost) || (!request && !migration && !selected)}
          className="rounded-lg bg-accent px-3 py-2 text-white disabled:opacity-50">
          {migration ? (status ? t("retryMigration") : t("joinRoom")) : request ? t("acceptBecomeHost") : t("sendTransferRequest")}
        </button>
      </div>
    </form>
  </div>;
}
