import { useCallback, useEffect, useRef, useState } from "react";
import { toFriendlyError } from "../session/errorTranslator";
import { useSession } from "../session/useSession";
import type { CertModeSetting, ChannelMode } from "../session/types";
import { useSettings } from "../settings/useSettings";
import { useCallMonitor } from "../voice/useCallMonitor";
import { useVoice } from "../voice/useVoice";
import { WaveformChart } from "./WaveformChart";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DebugPage() {
  const {
    adapters,
    roomState,
    recentRooms,
    logs,
    loggingEnabled,
    setLoggingEnabled,
    clearLogs,
    unexpectedDisconnect,
    networkStatus,
    networkAlert,
    busy,
    error,
    appendLog,
    refreshAdapters,
    startHost,
    joinRoom,
    stopRoom,
    setMaxMembers,
    updateNickname,
  } = useSession();

  const toggleMuteRef = useRef<() => void>(() => {});
  const handleShortcutToggle = useCallback(() => {
    toggleMuteRef.current();
  }, []);

  const { settings, loaded, updateSettings, applyMuteShortcut } = useSettings(
    handleShortcutToggle,
    appendLog,
  );

  const {
    muted,
    deafened,
    peerVolumes,
    shortcutToggleCount,
    inputDevices,
    outputDevices,
    stats,
    iceRestartState,
    sampleInputAmplitude,
    sampleOutputAmplitude,
    refreshDevices,
    toggleMute,
    toggleDeafen,
    setPeerVolume,
    changeInputDevice,
    changeOutputDevice,
    changeInputGain,
    changeOutputVolume,
    restartIce,
  } = useVoice(
    roomState,
    settings.input_device_id,
    settings.output_device_id,
    settings.input_gain,
    settings.output_volume,
    settings.default_unmuted_on_join,
    appendLog,
  );

  toggleMuteRef.current = () => {
    toggleMute(true);
  };

  const [selectedIp, setSelectedIp] = useState<string>("");
  const [listenPort, setListenPort] = useState<string>("0");
  const [channelMode, setChannelMode] = useState<ChannelMode>("ephemeral");
  const [maxMembersDraft, setMaxMembersDraft] = useState<number>(10);
  const [nicknameDraft, setNicknameDraft] = useState<string>("");
  const [hostPassword, setHostPassword] = useState<string>("");
  const [showHostPassword, setShowHostPassword] = useState<boolean>(false);
  const [inviteInput, setInviteInput] = useState<string>("");
  const [joinPassword, setJoinPassword] = useState<string>("");
  const [showJoinPassword, setShowJoinPassword] = useState<boolean>(false);
  const [shortcutDraft, setShortcutDraft] = useState<string>("Ctrl+Shift+M");
  const [copiedFlag, setCopiedFlag] = useState(false);
  const [reportCopied, setReportCopied] = useState(false);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );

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

  const {
    autoEnabled: monitorEnabled,
    setAutoEnabled: setMonitorEnabled,
    intervalSec: monitorIntervalSec,
    setIntervalSec: setMonitorIntervalSec,
    summary: monitorSummary,
    formatDuration,
    buildMarkdownReport,
  } = useCallMonitor(roomState, stats, muted);

  useEffect(() => {
    if (loaded) {
      setShortcutDraft(settings.mute_shortcut);
      setMaxMembersDraft(settings.max_room_members);
      setNicknameDraft(settings.nickname);
    }
  }, [loaded, settings.mute_shortcut, settings.max_room_members, settings.nickname]);

  useEffect(() => {
    if (adapters.length === 0) return;
    if (
      settings.preferred_interface_ip &&
      adapters.some((a) => a.ip === settings.preferred_interface_ip)
    ) {
      setSelectedIp(settings.preferred_interface_ip);
      return;
    }
    if (!selectedIp || !adapters.some((a) => a.ip === selectedIp)) {
      setSelectedIp(adapters[0].ip);
    }
  }, [adapters, settings.preferred_interface_ip, selectedIp]);

  const handleStartHost = async () => {
    if (!selectedIp) return;
    const parsedPort = Number.parseInt(listenPort, 10);
    const port = Number.isFinite(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 0;
    await updateSettings({
      preferred_interface_ip: selectedIp,
      max_room_members: maxMembersDraft,
      nickname: nicknameDraft,
    });
    await startHost(
      selectedIp,
      port,
      settings.cert_mode,
      channelMode,
      maxMembersDraft,
      nicknameDraft,
      hostPassword || undefined,
      settings.strict_subnet_only,
    );
  };

  const handleCopyInvite = async () => {
    if (!roomState.invite_code) return;
    await navigator.clipboard.writeText(roomState.invite_code);
    setCopiedFlag(true);
    window.setTimeout(() => setCopiedFlag(false), 1500);
  };

  const handleJoinRoom = async () => {
    if (!inviteInput.trim()) return;
    await updateSettings({ nickname: nicknameDraft });
    await joinRoom(inviteInput.trim(), nicknameDraft, joinPassword || undefined);
  };

  const handleStopRoom = async () => {
    setHostPassword("");
    setJoinPassword("");
    await stopRoom();
  };

  const handleSaveNickname = async () => {
    const cleaned = nicknameDraft.trim().slice(0, 24);
    setNicknameDraft(cleaned);
    await updateSettings({ nickname: cleaned });
    if (roomState.active) {
      await updateNickname(cleaned);
    }
  };

  const handleUpdateMaxMembers = async (nextMax: number) => {
    setMaxMembersDraft(nextMax);
    if (roomState.active && roomState.role === "host") {
      try {
        await setMaxMembers(nextMax);
        await updateSettings({ max_room_members: nextMax });
      } catch {
        // Error banner already displays backend validation message; revert draft
        setMaxMembersDraft(roomState.max_members);
      }
    } else {
      await updateSettings({ max_room_members: nextMax });
    }
  };

  const handleApplyShortcut = async () => {
    try {
      await applyMuteShortcut(shortcutDraft);
    } catch (err) {
      appendLog("error", "desktop", String(err));
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-6">
      <div className="max-w-7xl mx-auto space-y-4">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border border-slate-800 bg-slate-900/80 rounded-xl px-4 py-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-sky-300">
              LAN Voice — 阶段 0 最小技术验证控制台
            </h1>
            <p className="text-xs text-slate-400">
              TLS 1.3 + SHA-256 指纹固定 WSS 信令 · WebView2 WebRTC (iceServers: []) · 全局快捷键防抖
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={`px-2.5 py-1 rounded-full font-medium ${
                roomState.active
                  ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                  : "bg-slate-800 text-slate-300 border border-slate-700"
              }`}
            >
              状态: {roomState.active ? `${roomState.role.toUpperCase()} 在线` : "空闲"}
            </span>
            {roomState.active && (
              <>
                {roomState.password_protected && (
                  <span className="px-2 py-1 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-medium">
                    已设密码
                  </span>
                )}
                <span className="px-2 py-1 rounded bg-slate-800 text-slate-300 font-mono">
                  gen={roomState.generation}
                </span>
                <span className="px-2 py-1 rounded bg-slate-800 text-slate-300 font-mono">
                  WSS RTT: {roomState.last_rtt_ms !== null ? `${roomState.last_rtt_ms}ms` : "--"}
                </span>
                <button
                  onClick={() => void handleStopRoom()}
                  disabled={busy}
                  className="px-3 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium cursor-pointer"
                >
                  断开 / 停止
                </button>
              </>
            )}
          </div>
        </header>

        {(() => {
          const brokenPeers = stats.peerStats.filter(
            (p) => p.iceConnectionState === "disconnected" || p.iceConnectionState === "failed",
          );
          const showAlert =
            !isOnline ||
            !networkStatus.ok ||
            networkAlert !== null ||
            unexpectedDisconnect ||
            (roomState.active && brokenPeers.length > 0);
          if (!showAlert) return null;

          let alertTitle = "网络连接异常，当前无法通话";
          let alertDetail = "请检查 Radmin VPN 或本地网络连接。";

          if (!isOnline) {
            alertTitle = "本机网络已离线";
            alertDetail = "操作系统报告当前无可用网络连接，请检查网卡或 Radmin VPN。";
          } else if (!networkStatus.ok) {
            alertTitle =
              networkStatus.kind === "radmin_down"
                ? "本机 Radmin VPN 网卡已断开"
                : networkStatus.kind === "heartbeat_timeout"
                  ? "与房主信令心跳超时"
                  : "监听网卡已下线";
            alertDetail = networkStatus.reason;
          } else if (networkAlert) {
            alertTitle =
              networkAlert.kind === "heartbeat_timeout"
                ? "与房主信令心跳超时"
                : networkAlert.kind === "auth_err"
                  ? "加入房间被拒绝"
                  : "网络信令异常";
            alertDetail = networkAlert.message;
          } else if (unexpectedDisconnect) {
            alertTitle = "信令连接意外断开";
            alertDetail = "与房主的 WSS 连接已中断，请重新启动或加入房间。";
          } else if (brokenPeers.length > 0) {
            alertTitle = "部分成员语音通道中断";
            alertDetail = `以下成员语音连接异常: ${brokenPeers
              .map((p) => `${p.peerId} (${p.iceConnectionState})`)
              .join("、")}`;
          }

          return (
            <div className="flex flex-wrap items-center justify-between gap-3 border-2 border-rose-500 bg-rose-950/90 text-rose-100 rounded-xl px-4 py-3 shadow-lg">
              <div className="space-y-0.5">
                <div className="text-sm font-semibold text-rose-200">{alertTitle}</div>
                <div className="text-xs text-rose-300">{alertDetail}</div>
              </div>
              {roomState.active && roomState.peers.length > 1 && (
                <button
                  onClick={() => void restartIce()}
                  className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white cursor-pointer"
                >
                  重连异常语音通道
                </button>
              )}
            </div>
          );
        })()}

        {roomState.active && roomState.mesh_warnings.length > 0 && (
          <div className="border-2 border-amber-500/80 bg-amber-950/70 text-amber-100 rounded-xl px-4 py-2.5 space-y-1">
            {roomState.mesh_warnings.map((w) => (
              <div key={`${w.peer_a_id}-${w.peer_b_id}`} className="text-xs font-medium">
                ⚠️ {w.peer_a_name} 与 {w.peer_b_name} 之间无法直连语音，请确认两人已加入同一个 Radmin VPN 网络
              </div>
            ))}
          </div>
        )}

        {error && (() => {
          const friendly = toFriendlyError(error);
          return (
            <div className="border border-rose-500/50 bg-rose-950/50 text-rose-100 text-xs rounded-lg px-4 py-2.5 space-y-1">
              <div className="font-semibold text-rose-300">{friendly.title}</div>
              <div className="text-rose-200">{friendly.detail}</div>
              <div className="text-amber-200">建议：{friendly.suggestion}</div>
              <div className="text-[11px] font-mono text-rose-300/70 break-all pt-0.5">
                原始信息: {friendly.raw}
              </div>
            </div>
          );
        })()}

        {/* Top Row: Host & Join */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Host Panel */}
          <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-200">1. 网卡选择与房主启动</h2>
              <button
                onClick={() => void refreshAdapters()}
                className="text-xs px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
              >
                刷新网卡
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs text-slate-400">监听 IPv4 网卡（优先标记 Radmin VPN）</label>
              <select
                value={selectedIp}
                onChange={(e) => setSelectedIp(e.target.value)}
                disabled={roomState.active}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-slate-100"
              >
                {adapters.map((a) => (
                  <option key={`${a.name}-${a.ip}`} value={a.ip}>
                    {a.is_radmin ? "[Radmin VPN 推荐] " : a.is_loopback ? "[Loopback] " : ""}
                    {a.ip} — {a.name} ({a.description})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div>
                <label className="block text-xs text-slate-400 mb-1">端口 (0=随机)</label>
                <input
                  type="number"
                  min={0}
                  max={65535}
                  value={listenPort}
                  disabled={roomState.active}
                  onChange={(e) => setListenPort(e.target.value)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">最大人数 (2–10)</label>
                <select
                  value={roomState.active && roomState.role === "host" ? roomState.max_members : maxMembersDraft}
                  disabled={roomState.active && roomState.role !== "host"}
                  onChange={(e) => void handleUpdateMaxMembers(Number(e.target.value))}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs"
                >
                  {[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                    <option key={n} value={n}>
                      {n} 人
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">证书模式 (伏笔 1)</label>
                <select
                  value={settings.cert_mode}
                  disabled={roomState.active}
                  onChange={(e) =>
                    void updateSettings({ cert_mode: e.target.value as CertModeSetting })
                  }
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs"
                >
                  <option value="persistent_device">PersistentDevice (默认)</option>
                  <option value="ephemeral">Ephemeral</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">频道模式 (伏笔 3)</label>
                <select
                  value={channelMode}
                  disabled={roomState.active}
                  onChange={(e) => setChannelMode(e.target.value as ChannelMode)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1.5 text-xs"
                >
                  <option value="ephemeral">Ephemeral</option>
                  <option value="persistent">Persistent</option>
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs text-slate-400">
                房间密码（可选，留空无密码，仅存内存不落盘）
              </label>
              <div className="flex gap-2">
                <input
                  type={showHostPassword ? "text" : "password"}
                  maxLength={64}
                  value={hostPassword}
                  disabled={roomState.active}
                  onChange={(e) => setHostPassword(e.target.value)}
                  placeholder="留空则创建公开无密码房间"
                  className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => setShowHostPassword((v) => !v)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
                >
                  {showHostPassword ? "隐藏" : "显示"}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-950/80 border border-slate-800 px-3 py-2">
              <div>
                <div className="text-xs text-slate-200">仅允许同子网 / 同 Radmin 成员加入</div>
                <div className="text-[11px] text-slate-500">
                  默认开启，非同子网来源将被房主直接拒绝（本机 127.0.0.1 测试免检）
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.strict_subnet_only}
                disabled={roomState.active}
                onChange={(e) => void updateSettings({ strict_subnet_only: e.target.checked })}
                className="h-4 w-4 accent-sky-500 cursor-pointer"
              />
            </div>

            <button
              onClick={() => void handleStartHost()}
              disabled={busy || roomState.active || !selectedIp}
              className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:bg-slate-800 disabled:text-slate-500 text-xs font-semibold text-white cursor-pointer"
            >
              启动房主 WSS 服务
            </button>

            {roomState.invite_code && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>邀请码（{roomState.invite_code.length} 字符，含完整 256-bit 指纹）</span>
                  <button
                    onClick={() => void handleCopyInvite()}
                    className="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
                  >
                    {copiedFlag ? "已复制" : "复制邀请码"}
                  </button>
                </div>
                <textarea
                  readOnly
                  rows={2}
                  value={roomState.invite_code}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 p-2 text-[11px] font-mono text-emerald-300 break-all"
                />
                <div className="text-[11px] font-mono text-slate-400 break-all">
                  <div>channel_id: {roomState.channel_id}</div>
                  <div>host_instance_id: {roomState.host_instance_id}</div>
                  <div>fp (SHA-256): {roomState.fingerprint}</div>
                </div>
              </div>
            )}
          </section>

          {/* Join Panel */}
          <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-200">2. 昵称、加入房间与成员列表</h2>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">我的昵称（最多 24 字，房内可随时修改）</label>
                <input
                  type="text"
                  maxLength={24}
                  value={nicknameDraft}
                  onChange={(e) => setNicknameDraft(e.target.value)}
                  placeholder="留空自动分配（如 房主-xxxx / 成员-xxxx）"
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
                />
              </div>
              <button
                onClick={() => void handleSaveNickname()}
                className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-medium text-white cursor-pointer"
              >
                {roomState.active ? "更新昵称" : "保存昵称"}
              </button>
            </div>
            <div className="space-y-1.5">
              <label className="block text-xs text-slate-400">
                输入 lv2: / lv1: 邀请码（支持向下兼容）
              </label>
              <textarea
                rows={2}
                value={inviteInput}
                disabled={roomState.active}
                onChange={(e) => setInviteInput(e.target.value)}
                placeholder="lv2:... 或 lv1:..."
                className="w-full rounded-lg bg-slate-950 border border-slate-700 p-2.5 text-xs font-mono text-slate-100"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs text-slate-400">房间密码（如房主已设置）</label>
              <div className="flex gap-2">
                <input
                  type={showJoinPassword ? "text" : "password"}
                  maxLength={64}
                  value={joinPassword}
                  disabled={roomState.active}
                  onChange={(e) => setJoinPassword(e.target.value)}
                  placeholder="无密码房间可留空"
                  className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
                />
                <button
                  type="button"
                  onClick={() => setShowJoinPassword((v) => !v)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
                >
                  {showJoinPassword ? "隐藏" : "显示"}
                </button>
              </div>
            </div>

            <button
              onClick={() => void handleJoinRoom()}
              disabled={busy || roomState.active || !inviteInput.trim()}
              className="w-full py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 text-xs font-semibold text-white cursor-pointer"
            >
              校验指纹并加入房间
            </button>

            {recentRooms.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs text-slate-400">最近房间 (JsonFileStorage):</div>
                <div className="flex flex-wrap gap-1.5">
                  {recentRooms.slice(0, 4).map((r) => (
                    <button
                      key={r.channel_id}
                      disabled={roomState.active}
                      onClick={() => setInviteInput(r.invite_code)}
                      className="text-[11px] px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 font-mono cursor-pointer"
                    >
                      {r.host}:{r.port} ({r.mode})
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Peer list */}
            <div className="border-t border-slate-800 pt-2">
              <div className="text-xs text-slate-400 mb-1">
                当前成员 ({roomState.peers.length}/{roomState.max_members}) — local: {roomState.local_peer_id || "--"}
              </div>
              <div className="space-y-1.5">
                {roomState.peers.map((p) => {
                  const isSelf = p.peer_id === roomState.local_peer_id;
                  const peerVoice = stats.peerStats.find((ps) => ps.peerId === p.peer_id);
                  const ice = peerVoice?.iceConnectionState;
                  const statusLabel = isSelf
                    ? "本机"
                    : ice === "connected" || ice === "completed"
                      ? "已连通"
                      : ice === "disconnected" || ice === "failed"
                        ? "已断开"
                        : "连接中";
                  const statusCls = isSelf
                    ? "bg-slate-800 text-slate-300"
                    : ice === "connected" || ice === "completed"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : ice === "disconnected" || ice === "failed"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-amber-500/20 text-amber-300";
                  const pVol = peerVolumes[p.peer_id] ?? 1.0;

                  return (
                    <div
                      key={p.peer_id}
                      className="text-xs bg-slate-950/70 border border-slate-800 rounded px-2.5 py-1.5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-slate-100 truncate">
                            {p.nickname || p.peer_id}
                          </span>
                          <span className="text-[10px] font-mono text-slate-500">
                            ({p.role === "host" ? "房主" : "成员"} · {p.peer_id.slice(-4)})
                          </span>
                          {p.is_mic_muted && (
                            <span className="text-[10px] px-1 rounded bg-amber-500/20 text-amber-300">
                              闭麦
                            </span>
                          )}
                          {p.is_deafened && (
                            <span className="text-[10px] px-1 rounded bg-rose-500/20 text-rose-300">
                              闭听筒
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0 font-mono">
                          {!isSelf && peerVoice?.rttMs !== null && peerVoice?.rttMs !== undefined && (
                            <span className="text-[11px] text-slate-400">{peerVoice.rttMs}ms</span>
                          )}
                          <span className={`px-1.5 py-0.5 rounded text-[11px] ${statusCls}`}>
                            {statusLabel}
                          </span>
                        </div>
                      </div>
                      {!isSelf && (
                        <div className="flex items-center gap-2 text-[11px] text-slate-400">
                          <span>Ta的音量:</span>
                          <input
                            type="range"
                            min={0}
                            max={200}
                            step={5}
                            value={Math.round(pVol * 100)}
                            onChange={(e) => setPeerVolume(p.peer_id, Number(e.target.value) / 100)}
                            className="flex-1 h-1.5 accent-indigo-400 cursor-pointer"
                          />
                          <span className="w-10 text-right font-mono text-slate-200">
                            {Math.round(pVol * 100)}%
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>

        {/* Middle Row: Audio Devices, Mute & Shortcut, WebRTC getStats() */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Audio & Shortcut */}
          <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-200">3. 音频设备、静音与全局快捷键</h2>
              <button
                onClick={() => void refreshDevices()}
                className="text-xs px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
              >
                刷新设备
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="block text-xs text-slate-400 mb-1">输入设备 (麦克风)</label>
                <select
                  value={settings.input_device_id ?? ""}
                  onChange={(e) => {
                    const id = e.target.value || null;
                    void updateSettings({ input_device_id: id });
                    void changeInputDevice(id);
                  }}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs"
                >
                  <option value="">系统默认麦克风</option>
                  {inputDevices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `麦克风 ${i + 1}`}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">输出设备 (setSinkId)</label>
                <select
                  value={settings.output_device_id ?? ""}
                  onChange={(e) => {
                    const id = e.target.value || null;
                    void updateSettings({ output_device_id: id });
                    void changeOutputDevice(id);
                  }}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs"
                >
                  <option value="">系统默认扬声器</option>
                  {outputDevices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `扬声器 ${i + 1}`}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                  <span>输入音量 (麦克风增益)</span>
                  <span className="font-mono text-slate-200">
                    {Math.round(settings.input_gain * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={200}
                  step={5}
                  value={Math.round(settings.input_gain * 100)}
                  onChange={(e) => {
                    const gain = Number(e.target.value) / 100;
                    changeInputGain(gain);
                    void updateSettings({ input_gain: gain });
                  }}
                  className="w-full accent-sky-500 cursor-pointer"
                />
              </div>
              <div>
                <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                  <span>输出音量 (听筒/扬声器)</span>
                  <span className="font-mono text-slate-200">
                    {Math.round(settings.output_volume * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={200}
                  step={5}
                  value={Math.round(settings.output_volume * 100)}
                  onChange={(e) => {
                    const vol = Number(e.target.value) / 100;
                    changeOutputVolume(vol);
                    void updateSettings({ output_volume: vol });
                  }}
                  className="w-full accent-emerald-500 cursor-pointer"
                />
              </div>
            </div>

            {/* Dual Real-time Amplitude-Time Scrolling Waveforms */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <WaveformChart
                title="本地麦克风输入波形 (6s)"
                sampleFn={sampleInputAmplitude}
                active={roomState.active}
                inactiveState={muted ? "muted" : null}
                strokeColor="#38bdf8"
                fillColor="rgba(56, 189, 248, 0.25)"
              />
              <WaveformChart
                title="远端语音输出波形 (6s)"
                sampleFn={sampleOutputAmplitude}
                active={roomState.active}
                inactiveState={!roomState.active || roomState.peers.length < 2 ? "disconnected" : null}
                strokeColor="#34d399"
                fillColor="rgba(52, 211, 153, 0.25)"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                onClick={() => toggleMute(false)}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold cursor-pointer ${
                  muted
                    ? "bg-amber-600 hover:bg-amber-500 text-white"
                    : "bg-emerald-600 hover:bg-emerald-500 text-white"
                }`}
              >
                {muted
                  ? "已静音 (track.enabled = false)"
                  : "开麦中 (track.enabled = true)"}
              </button>
              <button
                onClick={toggleDeafen}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold cursor-pointer ${
                  deafened
                    ? "bg-rose-600 hover:bg-rose-500 text-white"
                    : "bg-slate-700 hover:bg-slate-600 text-slate-100"
                }`}
              >
                {deafened ? "听筒已静音 (Deafened)" : "听筒静音 (Deafen)"}
              </button>
              <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={settings.default_unmuted_on_join}
                  onChange={(e) =>
                    void updateSettings({ default_unmuted_on_join: e.target.checked })
                  }
                  className="accent-emerald-500 cursor-pointer"
                />
                入房默认开麦
              </label>
              <span className="text-xs text-slate-400">
                快捷键触发次数: <strong className="text-slate-200">{shortcutToggleCount}</strong>
              </span>
            </div>

            <div className="flex items-end gap-2 pt-1">
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">
                  全局一键静音快捷键（防长按重复触发）
                </label>
                <input
                  type="text"
                  value={shortcutDraft}
                  onChange={(e) => setShortcutDraft(e.target.value)}
                  placeholder="例如 Ctrl+Shift+M 或 Alt+M"
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs font-mono"
                />
              </div>
              <button
                onClick={() => void handleApplyShortcut()}
                className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-medium text-white cursor-pointer"
              >
                应用快捷键
              </button>
            </div>
          </section>

          {/* WebRTC getStats() Diagnostics */}
          <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-200">
                4. WebRTC getStats() 诊断面板 ({stats.peerStats.length} 路 Mesh)
              </h2>
              {iceRestartState.status !== "idle" && (
                <span
                  className={`text-[11px] px-2 py-0.5 rounded ${
                    iceRestartState.status === "succeeded"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : iceRestartState.status === "failed"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-amber-500/20 text-amber-300"
                  }`}
                >
                  {iceRestartState.message}
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
              <div className="bg-slate-950 border border-slate-800 rounded p-2">
                <div className="text-slate-400">Connection</div>
                <div className="font-mono text-sky-300">{stats.connectionState}</div>
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded p-2">
                <div className="text-slate-400">ICE State</div>
                <div className="font-mono text-sky-300">{stats.iceConnectionState}</div>
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded p-2">
                <div className="text-slate-400">JitterBuffer</div>
                <div className="font-mono text-amber-300">
                  {stats.jitterBufferDelayMs !== null ? `${stats.jitterBufferDelayMs} ms` : "-- ms"}
                </div>
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded p-2">
                <div className="text-slate-400">发送字节 / 包</div>
                <div className="font-mono text-emerald-300">
                  {formatBytes(stats.bytesSent)} ({stats.packetsSent})
                </div>
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded p-2">
                <div className="text-slate-400">接收字节 / 丢包</div>
                <div className="font-mono text-emerald-300">
                  {formatBytes(stats.bytesReceived)} (lost {stats.packetsLost})
                </div>
              </div>
            </div>

            <div className="bg-slate-950 border border-slate-800 rounded p-2.5 text-xs font-mono space-y-1">
              <div className="text-slate-400">selectedCandidatePair:</div>
              {stats.selectedCandidatePair ? (
                <>
                  <div className="text-emerald-300">
                    state={stats.selectedCandidatePair.state}, nominated=
                    {String(stats.selectedCandidatePair.nominated)}, RTT=
                    {stats.selectedCandidatePair.currentRoundTripTimeMs ?? "--"}ms
                  </div>
                  <div>
                    Local: [{stats.selectedCandidatePair.localCandidateType}/
                    {stats.selectedCandidatePair.localProtocol}]{" "}
                    {stats.selectedCandidatePair.localAddress}
                  </div>
                  <div>
                    Remote: [{stats.selectedCandidatePair.remoteCandidateType}/
                    {stats.selectedCandidatePair.remoteProtocol}]{" "}
                    {stats.selectedCandidatePair.remoteAddress}
                  </div>
                </>
              ) : (
                <div className="text-slate-500">尚未选出有效候选对</div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
              <div className="bg-slate-950 border border-slate-800 rounded p-2 max-h-24 overflow-y-auto">
                <div className="text-slate-400 mb-1">
                  本地 ICE 候选 ({stats.localCandidates.length})
                </div>
                {stats.localCandidates.map((c, idx) => (
                  <div key={idx} className="truncate text-slate-300" title={c}>
                    {c}
                  </div>
                ))}
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded p-2 max-h-24 overflow-y-auto">
                <div className="text-slate-400 mb-1">
                  远端 ICE 候选 ({stats.remoteCandidates.length})
                </div>
                {stats.remoteCandidates.map((c, idx) => (
                  <div key={idx} className="truncate text-slate-300" title={c}>
                    {c}
                  </div>
                ))}
              </div>
            </div>

            <details className="bg-slate-950/60 border border-slate-800 rounded-lg p-2.5 text-xs">
              <summary className="cursor-pointer text-slate-400 hover:text-slate-200 select-none">
                高级诊断与手动重连（单路闪断默认由后台静默自动恢复）
              </summary>
              <div className="pt-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-slate-400">
                  仅在跨网卡切换或自动重连耗尽后手动触发：
                </span>
                <button
                  onClick={() => void restartIce()}
                  disabled={
                    !roomState.active ||
                    roomState.peers.length < 2 ||
                    iceRestartState.status === "restarting"
                  }
                  className="text-xs px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-medium cursor-pointer"
                >
                  {iceRestartState.status === "restarting"
                    ? "重连中..."
                    : "手动重试语音连接 (ICE Restart)"}
                </button>
              </div>
            </details>
          </section>
        </div>

        {/* Monitor Panel */}
        <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-200">
                5. 30 分钟通话自动监视器（JSONL 持续落盘）
              </h2>
              <p className="text-[11px] text-slate-400">
                入房后自动按间隔采样 WebRTC getStats() 与 WSS 心跳并追加写入本地 JSONL，无需人工值守盯屏
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={monitorIntervalSec}
                onChange={(e) => setMonitorIntervalSec(Number(e.target.value))}
                className="rounded bg-slate-950 border border-slate-700 px-2 py-1 text-xs"
              >
                <option value={5}>每 5 秒采样</option>
                <option value={10}>每 10 秒采样</option>
                <option value={30}>每 30 秒采样</option>
              </select>
              <button
                onClick={() => setMonitorEnabled(!monitorEnabled)}
                className={`px-3 py-1 rounded font-medium cursor-pointer ${
                  monitorEnabled
                    ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                    : "bg-slate-700 hover:bg-slate-600 text-slate-200"
                }`}
              >
                {monitorEnabled ? "自动监视: 开启" : "自动监视: 关闭"}
              </button>
              <button
                onClick={async () => {
                  await navigator.clipboard.writeText(buildMarkdownReport());
                  setReportCopied(true);
                  window.setTimeout(() => setReportCopied(false), 1500);
                }}
                disabled={monitorSummary.sampleCount === 0}
                className="px-3 py-1 rounded bg-sky-600 hover:bg-sky-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-medium cursor-pointer"
              >
                {reportCopied ? "已复制 Markdown 报告" : "复制 Markdown 报告"}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
            <div className="bg-slate-950 border border-slate-800 rounded p-2">
              <div className="text-slate-400">监视状态 / 时长</div>
              <div className="font-mono text-sky-300">
                {monitorSummary.recording ? "记录中" : "待机"} ·{" "}
                {formatDuration(monitorSummary.elapsedSec)}
              </div>
            </div>
            <div className="bg-slate-950 border border-slate-800 rounded p-2">
              <div className="text-slate-400">采样数 / 异常数</div>
              <div
                className={`font-mono ${
                  monitorSummary.anomalyCount > 0 ? "text-rose-400" : "text-emerald-300"
                }`}
              >
                {monitorSummary.sampleCount} / {monitorSummary.anomalyCount}
              </div>
            </div>
            <div className="bg-slate-950 border border-slate-800 rounded p-2">
              <div className="text-slate-400">RTT (min/avg/max)</div>
              <div className="font-mono text-slate-200">
                {monitorSummary.minRtcRttMs ?? "--"} / {monitorSummary.avgRtcRttMs ?? "--"} /{" "}
                {monitorSummary.maxRtcRttMs ?? "--"} ms
              </div>
            </div>
            <div className="bg-slate-950 border border-slate-800 rounded p-2">
              <div className="text-slate-400">最近间隔增量</div>
              <div className="font-mono text-emerald-300">
                ↑{formatBytes(monitorSummary.lastSample?.bytes_sent_delta ?? 0)} ↓
                {formatBytes(monitorSummary.lastSample?.bytes_received_delta ?? 0)}
              </div>
            </div>
            <div className="bg-slate-950 border border-slate-800 rounded p-2">
              <div className="text-slate-400">JSONL 日志文件</div>
              <div
                className="font-mono text-[11px] text-slate-300 truncate"
                title={monitorSummary.logPath ?? "尚未生成"}
              >
                {monitorSummary.logPath ?? "入房后自动创建"}
              </div>
            </div>
          </div>

          {monitorSummary.recentAnomalies.length > 0 && (
            <div className="bg-rose-950/30 border border-rose-500/40 rounded p-2 text-[11px] font-mono text-rose-200 max-h-24 overflow-y-auto">
              {monitorSummary.recentAnomalies.map((a, idx) => (
                <div key={idx}>
                  [{a.ts} @ {formatDuration(a.elapsedSec)}] {a.flags.join(", ")}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Logs */}
        <section className="border border-slate-800 bg-slate-900/60 rounded-xl p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">6. 连接与信令实时日志</h2>
            <div className="flex items-center gap-2 text-xs">
              <button
                onClick={() => setLoggingEnabled(!loggingEnabled)}
                className={`px-2.5 py-1 rounded font-medium cursor-pointer ${
                  loggingEnabled
                    ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                    : "bg-slate-700 hover:bg-slate-600 text-slate-200"
                }`}
              >
                {loggingEnabled ? "记录日志：开启" : "记录日志：已暂停"}
              </button>
              <button
                onClick={clearLogs}
                className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
              >
                清除日志
              </button>
            </div>
          </div>
          <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 h-52 overflow-y-auto font-mono text-[11px] space-y-1">
            {logs.length === 0 ? (
              <div className="text-slate-500">暂无日志...</div>
            ) : (
              logs.map((entry, idx) => (
                <div
                  key={idx}
                  className={
                    entry.level === "error"
                      ? "text-rose-400"
                      : entry.level === "warn"
                        ? "text-amber-300"
                        : entry.level === "debug"
                          ? "text-slate-400"
                          : "text-slate-200"
                  }
                >
                  [{entry.ts}] [{entry.source}] {entry.message}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
