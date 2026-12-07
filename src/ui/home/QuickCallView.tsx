import { useI18n, type Translator } from "../../i18n";
import { inviteModeError, type InviteError } from "../../session/inviteMode";
import { useRef, useState } from "react";
import { ListenPortField, parseListenPort } from "../ListenPortField";
import type { NetworkAdapterInfo, RecentRoom } from "../../session/types";
import {
  IconShield,
  IconEye,
  IconEyeOff,
  IconHeadphones,
  IconLink,
  IconLock,
  IconRadio,
  IconUsers,
} from "../Icons";

interface QuickCallViewProps {
  busy: boolean;
  maxMembers: number;
  adapters: NetworkAdapterInfo[];
  selectedIp: string;
  onSelectAdapter: (ip: string) => void;
  onRefreshAdapters: () => void;
  onChangeMaxMembers: (n: number) => void;
  onStartHost: (password: string, port: number) => Promise<void>;
  onJoinRoom: (inviteCode: string, password: string) => Promise<void>;
  recentRooms: RecentRoom[];
  onRemoveRecentRoom: (id: string) => Promise<void>;
}

function formatRelativeTime(iso: string, t: Translator): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return t("justNow");
  if (diffMin < 60) return t("minutesAgo", { count: diffMin });
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return t("hoursAgo", { count: diffHr });
  return t("daysAgo", { count: Math.round(diffHr / 24) });
}

const CAPACITY_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10];

export function QuickCallView({
  busy,
  maxMembers,
  adapters,
  selectedIp,
  onSelectAdapter,
  onRefreshAdapters,
  onChangeMaxMembers,
  onStartHost,
  onJoinRoom,
  recentRooms,
  onRemoveRecentRoom,
}: QuickCallViewProps) {
  const { t } = useI18n();
  const [port, setPort] = useState("0");
  const [hostPassword, setHostPassword] = useState("");
  const [showHostPwd, setShowHostPwd] = useState(false);
  const joinLock = useRef(false);
  const [joining, setJoining] = useState(false);
  const [inviteInput, updateInviteInput] = useState("");
  const [inviteError, setInviteError] = useState<InviteError>(null);
  const [joinPassword, setJoinPassword] = useState("");
  const [showJoinPwd, setShowJoinPwd] = useState(false);

  const handleHostSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await onStartHost(hostPassword, parseListenPort(port));
      setHostPassword("");
    } catch {
      // error already surfaced by useSession
    }
  };

  function setInviteInput(code: string) {
    setInviteError(null);
    updateInviteInput(code);
  }

  const join = async (code: string) => {
    if (busy || joinLock.current || !code.trim()) return;
    joinLock.current = true;
    setJoining(true);
    try {
      const error = await inviteModeError(code.trim(), "ephemeral");
      setInviteError(error);
      if (error) return;
      await onJoinRoom(code.trim(), joinPassword);
      setJoinPassword("");
    } catch {
      // error already surfaced by useSession
    } finally {
      joinLock.current = false;
      setJoining(false);
    }
  };

  return (
    <div className="h-full flex flex-col min-h-0">
      <header className="h-14 shrink-0 px-6 border-b border-border-subtle bg-base flex items-center justify-between">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[15px] font-semibold text-fg tracking-tight">
            {t("quickEphemeralRoom")}
          </h1>
          <span className="text-[12px] text-fg-muted">
            {t("oneTimeVoiceRooms")}
          </span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-8 flex flex-col items-center">
        <div className="my-auto w-full max-w-3xl space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-stretch">
            <form
              noValidate
              onSubmit={handleHostSubmit}
              className="p-5 rounded-xl bg-surface border border-border-subtle flex flex-col justify-between gap-5"
            >
              <div className="space-y-4">
                <div className="flex items-start justify-between">
                  <div>
                    <h2 className="text-[16px] font-semibold text-fg">{t("createRoom")}</h2>
                    <p className="text-[12px] text-fg-secondary mt-0.5">
                      {t("createRoomHint")}
                    </p>
                  </div>
                  <IconRadio size={18} className="text-fg-muted mt-0.5" />
                </div>

                <div className="space-y-3">
                  <div className="flex items-end gap-2">
                    <label className="min-w-0 flex-1 space-y-1">
                      <span className="text-[11px] font-medium text-fg-secondary">{t("listeningInterface")}</span>
                      <select value={selectedIp} onChange={(e) => onSelectAdapter(e.target.value)}
                        className="w-full rounded-lg bg-elevated border border-border-subtle px-2 py-2 text-[12px] text-fg">
                        {adapters.length === 0 && <option value="">{t("noAdapters")}</option>}
                        {adapters.map((a) => <option key={a.ip} value={a.ip}>{a.vpn_name && `[${a.vpn_name}] `}{a.name} · {a.ip}</option>)}
                      </select>
                    </label>
                    <button type="button" onClick={onRefreshAdapters}
                      className="rounded-lg border border-border-subtle px-2 py-2 text-[12px] hover:bg-elevated">{t("refresh")}</button>
                  </div>
                  <ListenPortField value={port} onChange={setPort} />
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("password")}
                    </span>
                    <div className="relative flex items-center">
                      <IconLock
                        size={14}
                        className="absolute left-3 text-fg-muted pointer-events-none"
                      />
                      <input
                        type={showHostPwd ? "text" : "password"}
                        maxLength={64}
                        value={hostPassword}
                        onChange={(e) => setHostPassword(e.target.value)}
                        placeholder={t("optionalRoomPassword")}
                        className="w-full pl-9 pr-9 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowHostPwd((v) => !v)}
                        title={showHostPwd ? t("hidePassword") : t("showPassword")}
                        className="absolute right-2.5 text-fg-muted hover:text-fg p-1"
                      >
                        {showHostPwd ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                      </button>
                    </div>
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("capacity")}
                    </span>
                    <div className="relative flex items-center">
                      <IconUsers
                        size={14}
                        className="absolute left-3 text-fg-muted pointer-events-none"
                      />
                      <select
                        value={maxMembers}
                        onChange={(e) => onChangeMaxMembers(Number(e.target.value))}
                        className="w-full pl-9 pr-3 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg focus:outline-none focus:border-accent transition-colors"
                      >
                        {CAPACITY_OPTIONS.map((n) => (
                          <option key={n} value={n}>
                            {t("maxMembersCount", { count: n })}
                          </option>
                        ))}
                      </select>
                    </div>
                  </label>
                </div>
              </div>

              <button
                type="submit"
                disabled={busy || joining}
                className="w-full py-2 px-4 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-on text-[13px] font-medium transition-colors"
              >
                {busy ? t("starting") : t("startAsHost")}
              </button>
            </form>

            <form
              onSubmit={e => { e.preventDefault(); void join(inviteInput); }}
              className="p-5 rounded-xl bg-surface border border-border-subtle flex flex-col justify-between gap-5"
            >
              <div className="space-y-4">
                <div className="flex items-start justify-between">
                  <div>
                    <h2 className="text-[16px] font-semibold text-fg">{t("joinRoom")}</h2>
                    <p className="text-[12px] text-fg-secondary mt-0.5">
                      {t("joinRoomHint")}
                    </p>
                  </div>
                  <IconHeadphones size={18} className="text-fg-muted mt-0.5" />
                </div>

                <div className="space-y-3">
                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("inviteCode")}
                    </span>
                    <div className="relative flex items-center">
                      <IconLink
                        size={14}
                        className="absolute left-3 text-fg-muted pointer-events-none"
                      />
                      <input
                        type="text"
                        value={inviteInput}
                        disabled={joining}
                        onChange={(e) => setInviteInput(e.target.value)}
                        placeholder={t("pasteLv2OrLv1InviteCode")}
                        className="w-full pl-9 pr-3 py-2 rounded-lg bg-elevated border border-border-subtle font-mono text-[12px] text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                      />
                    </div>
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("password")}
                    </span>
                    <div className="relative flex items-center">
                      <IconLock
                        size={14}
                        className="absolute left-3 text-fg-muted pointer-events-none"
                      />
                      <input
                        type={showJoinPwd ? "text" : "password"}
                        maxLength={64}
                        value={joinPassword}
                        onChange={(e) => setJoinPassword(e.target.value)}
                        placeholder={t("roomPasswordIfRequired")}
                        className="w-full pl-9 pr-9 py-2 rounded-lg bg-elevated border border-border-subtle text-[13px] text-fg placeholder:text-fg-muted focus:outline-none focus:border-accent transition-colors"
                      />
                      <button
                        type="button"
                        onClick={() => setShowJoinPwd((v) => !v)}
                        title={showJoinPwd ? t("hidePassword") : t("showPassword")}
                        className="absolute right-2.5 text-fg-muted hover:text-fg p-1"
                      >
                        {showJoinPwd ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                      </button>
                    </div>
                  </label>
                </div>
              </div>

              <div className="space-y-2">
                <button
                  type="submit"
                  disabled={busy || joining || !inviteInput.trim()}
                  className="w-full py-2 px-4 rounded-lg bg-highest hover:bg-border-strong disabled:opacity-50 text-fg border border-border-subtle text-[13px] font-medium transition-colors"
                >
                  {busy || joining ? t("joining") : t("joinVoice")}
                </button>
                {inviteError && <p role="alert" className="text-xs text-warn-text">{t(inviteError)}</p>}
              </div>
            </form>
          </div>

          <section className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted px-1">
              {t("recentQuickRooms")}
            </h3>
            <div className="rounded-xl bg-surface border border-border-subtle overflow-hidden divide-y divide-border-subtle">
              {recentRooms.length === 0 ? (
                <div className="px-4 py-5 text-center text-[12px] text-fg-muted">
                  {t("noRecentRooms")}
                </div>
              ) : (
                recentRooms.slice(0, 5).map((room) => (
                  <div
                    key={`${room.channel_id}-${room.last_used_at}`}
                    className="group flex items-center justify-between px-4 py-2.5 hover:bg-elevated transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="font-mono text-[12px] text-fg tabular-nums truncate">
                        {room.channel_id}
                      </span>
                      <span className="font-mono text-[12px] text-fg-secondary tabular-nums">
                        {room.host}:{room.port}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-elevated border border-border-subtle text-[11px] text-fg-secondary capitalize">
                        {t(room.mode === "persistent" ? "persistentLabel" : "ephemeral")}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[11px] text-fg-muted tabular-nums">
                        {formatRelativeTime(room.last_used_at, t)}
                      </span>
                      {room.trusted_fingerprints?.some(fp => /^[0-9a-f]{64}$/i.test(fp)) && <span className="inline-flex items-center gap-1 text-[11px] text-online-text"><IconShield size={12}/>{t("trusted")}</span>}
                      <button type="button" disabled={busy || joining} onClick={() => setInviteInput(room.invite_code)}
                        className="rounded-md px-2 py-1 text-[11px] text-fg-secondary hover:bg-highest">{t("fill")}</button>
                      <button
                        type="button"
                        disabled={busy || joining}
                        onClick={() => {
                          setInviteInput(room.invite_code);
                          void join(room.invite_code);
                        }}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 px-2.5 py-1 rounded-md bg-highest hover:bg-border-strong border border-border-subtle text-[11px] font-medium text-fg transition-opacity"
                      >
                        {t("reconnect")}
                      </button>
                      <button type="button" aria-label={t("removeChannelFromRecentRooms", { channel: room.channel_id })} disabled={busy || joining}
                        onClick={() => void onRemoveRecentRoom(room.channel_id)} className="px-2 text-fg-muted hover:text-fg">×</button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
