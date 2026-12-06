import { useState } from "react";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import type { HandoverRequest, MigrationInvite, PeerSummary } from "../../session/types";

interface Props {
  peers: PeerSummary[];
  request: HandoverRequest | null;
  migration: MigrationInvite | null;
  status: string;
  busy: boolean;
  onRequest: (peer: string, stay: boolean) => void;
  onAccept: (port: number, password: string) => void;
  onJoin: (password: string) => void;
  onCancel: () => void;
}

export function HandoverModal({ peers, request, migration, status, busy, onRequest, onAccept, onJoin, onCancel }: Props) {
  const [preferred, setSelected] = useState(peers[0]?.peer_id ?? "");
  const selected = peers.some(p => p.peer_id === preferred) ? preferred : peers[0]?.peer_id ?? "";
  const [stay, setStay] = useState(true);
  const [port, setPort] = useState("0");
  const [password, setPassword] = useState("");
  const field = "mt-1 w-full rounded border border-border-subtle bg-base px-3 py-2 text-fg";
  const wantsPassword = request || migration?.password_required;
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4">
    <form role="dialog" aria-modal="true" aria-labelledby="transfer-title"
      className="w-full max-w-md space-y-4 rounded-xl bg-elevated border border-border-subtle p-6 text-sm text-fg shadow-xl"
      onKeyDown={e => { if (e.key === "Escape" && !busy) onCancel(); }}
      onSubmit={e => {
        e.preventDefault();
        if (busy) return;
        if (migration) onJoin(password);
        else if (request) onAccept(parseListenPort(port), password);
        else onRequest(selected, stay);
        setPassword("");
      }}>
      <h2 id="transfer-title" className="text-lg font-semibold">{migration ? "Join the new host" : request ? "Become the host?" : "Transfer Host"}</h2>
      {request && <>
        <p>{request.from_nickname} wants you to host channel {request.channel_id} ({request.max_members} members maximum).</p>
        <ListenPortField value={port} onChange={setPort} />
      </>}
      {migration && <p>New host: {migration.new_host_nickname}</p>}
      {wantsPassword && <label className="block">{request ? "New room password (optional)" : "Room password"}
        <input autoFocus={!!migration} className={field} type="password" autoComplete="new-password" value={password}
          required={!!migration} onChange={e => setPassword(e.target.value)} />
      </label>}
      {!request && !migration && <>
        <label className="block">New host
          <select autoFocus className={field} value={selected} onChange={e => setSelected(e.target.value)}>
            {peers.map(p => <option key={p.peer_id} value={p.peer_id}>{p.nickname || p.peer_id}</option>)}
          </select>
        </label>
        <label className="block">After transfer
          <select className={field} value={stay ? "stay" : "leave"} onChange={e => setStay(e.target.value === "stay")}>
            <option value="stay">Stay as member</option><option value="leave">Leave room</option>
          </select>
        </label>
      </>}
      {migration && status && <p role="status">{status}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={busy} onClick={onCancel}>{request ? "Decline" : "Cancel"}</button>
        <button disabled={busy || (!request && !migration && !selected)}
          className="rounded-lg bg-accent px-3 py-2 text-white disabled:opacity-50">
          {migration ? (status ? "Retry Migration" : "Join Room") : request ? "Accept & Become Host" : "Send Transfer Request"}
        </button>
      </div>
    </form>
  </div>;
}
