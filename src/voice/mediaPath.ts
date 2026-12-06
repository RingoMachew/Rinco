import type {
  NetworkAdapterInfo,
  NetworkStatusEvent,
  RoomStateSnapshot,
  VoiceStatsSnapshot,
} from "../session/types";

export type MediaPathStatus =
  | "idle"
  | "connecting"
  | "verified_radmin"
  | "unverified"
  | "network_changed";

export interface MediaPathState {
  status: MediaPathStatus;
  label: string;
  detail: string;
}

function extractIpFromAddress(addr: string): string {
  const trimmed = addr.trim();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx > 1) return trimmed.slice(1, closeIdx);
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && !trimmed.includes("::")) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const oct = Number(part);
    if (oct < 0 || oct > 255) return null;
    num = ((num << 8) | oct) >>> 0;
  }
  return num;
}

function isSameSubnet(a: string, b: string, prefixLen: number): boolean {
  const numA = parseIpv4(a);
  const numB = parseIpv4(b);
  if (numA === null || numB === null) return false;
  if (prefixLen <= 0) return true;
  if (prefixLen >= 32) return numA === numB;
  const mask = (~0 << (32 - prefixLen)) >>> 0;
  return (numA & mask) === (numB & mask);
}

function matchesRadminAdapter(address: string, radminAdapters: NetworkAdapterInfo[]): boolean {
  const ip = extractIpFromAddress(address);
  if (!ip || ip === "?" || ip.endsWith(".local")) return false;
  return radminAdapters.some((adapter) => {
    if (adapter.ip === ip) return true;
    const plen = adapter.prefix_len ?? 8;
    return isSameSubnet(adapter.ip, ip, plen);
  });
}

export function evaluateMediaPath(
  roomState: RoomStateSnapshot,
  stats: VoiceStatsSnapshot,
  adapters: NetworkAdapterInfo[],
  networkStatus: NetworkStatusEvent,
): MediaPathState {
  if (!roomState.active || stats.peerStats.length === 0) {
    return {
      status: "idle",
      label: "未通话",
      detail: "当前未建立远端 P2P 语音会话。",
    };
  }

  if (!networkStatus.ok) {
    return {
      status: "network_changed",
      label: "网络已变化",
      detail: networkStatus.reason || "Radmin VPN 或监听网卡已掉线。",
    };
  }

  const radminAdapters = adapters.filter((a) => a.is_radmin);
  if (roomState.listen_addr) {
    const listenIp = extractIpFromAddress(roomState.listen_addr);
    const listenRadmin = radminAdapters.find(
      (a) => a.ip === listenIp || isSameSubnet(a.ip, listenIp, a.prefix_len ?? 8),
    );
    if (listenRadmin && !radminAdapters.some((a) => a.ip === listenRadmin.ip)) {
      radminAdapters.push(listenRadmin);
    }
  }

  const pairs = stats.peerStats
    .map((p) => p.selectedCandidatePair)
    .filter((pair): pair is NonNullable<typeof pair> => pair !== null);

  if (pairs.length === 0) {
    return {
      status: "connecting",
      label: "正在建连",
      detail: "正在进行 P2P ICE 打洞协商，尚未选中媒体通道。",
    };
  }

  if (radminAdapters.length > 0) {
    const verifiedPair = pairs.find(
      (pair) =>
        matchesRadminAdapter(pair.localAddress, radminAdapters) ||
        matchesRadminAdapter(pair.remoteAddress, radminAdapters),
    );
    if (verifiedPair) {
      return {
        status: "verified_radmin",
        label: "Radmin 直连已验证",
        detail: `媒体通道经 Radmin VPN 直连 (${verifiedPair.localAddress} -> ${verifiedPair.remoteAddress})`,
      };
    }
  }

  const primaryPair = pairs[0];
  const isMdnsHidden =
    primaryPair.localAddress.includes(".local") ||
    primaryPair.localAddress.includes("?") ||
    primaryPair.remoteAddress.includes(".local") ||
    primaryPair.remoteAddress.includes("?");

  return {
    status: "unverified",
    label: "媒体路径未验证",
    detail: isMdnsHidden
      ? `P2P 语音已建连，但 WebView2 mDNS 隐私保护隐藏了明文 IP (${primaryPair.localAddress} -> ${primaryPair.remoteAddress})，属于正常现象`
      : `P2P 语音已建连，当前候选地址未命中本机 Radmin 网卡 (${primaryPair.localAddress} -> ${primaryPair.remoteAddress})`,
  };
}
