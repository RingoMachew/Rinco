import { localizeMessage, translate, type Translator, type AppLanguage } from "../i18n/translate.ts";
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

function matchAdapter(address: string, adapters: NetworkAdapterInfo[]): NetworkAdapterInfo | undefined {
  const ip = extractIpFromAddress(address);
  if (parseIpv4(ip) === null) return;
  return adapters.find(a => a.ip === ip) ?? adapters.find(adapter => {
    const prefix = adapter.prefix_len ?? (adapter.is_radmin ? 8 : 32);
    return prefix > 0 && isSameSubnet(adapter.ip, ip, prefix);
  });
}

export function evaluateMediaPath(
  roomState: RoomStateSnapshot,
  stats: VoiceStatsSnapshot,
  adapters: NetworkAdapterInfo[],
  networkStatus: NetworkStatusEvent,
  language?: AppLanguage,
): MediaPathState {
  const t: Translator = (key, params) => translate(language ?? "zh-CN", key, params);
  if (!roomState.active || stats.peerStats.length === 0) {
    return {
      status: "idle",
      label: t("noActiveCall"),
      detail: t("noActivePeerSession"),
    };
  }

  if (!networkStatus.ok) {
    return {
      status: "network_changed",
      label: t("networkChanged"),
      detail: (language !== "en" && localizeMessage(language ?? "zh-CN", networkStatus.reason)) || t("vpnAdapterOffline"),
    };
  }

  const virtualAdapters = adapters.filter(a => a.is_radmin || a.vpn_name);

  const pairs = stats.peerStats
    .map((p) => p.selectedCandidatePair)
    .filter((pair): pair is NonNullable<typeof pair> => pair !== null);

  if (pairs.length === 0) {
    return {
      status: "connecting",
      label: t("connecting"),
      detail: t("iceNegotiationHint"),
    };
  }

  for (const pair of pairs) {
    const adapter = matchAdapter(pair.localAddress, virtualAdapters) ?? matchAdapter(pair.remoteAddress, virtualAdapters);
    if (adapter) {
      const vpnName = adapter.vpn_name ?? "Radmin";
      return {
        status: "verified_radmin",
        label: translate(language ?? "en", "vpnVerified", { vpn: vpnName }),
        detail: translate(language ?? "en", "directMediaViaVpnPair", { vpn: vpnName, pair: `${pair.localAddress} -> ${pair.remoteAddress}` }),
      };
    }
  }

  const primaryPair = pairs[0];
  const hasOtherVpn = virtualAdapters.some(a => !a.is_radmin);
  const pair = `${primaryPair.localAddress} -> ${primaryPair.remoteAddress}`;
  const isMdnsHidden =
    primaryPair.localAddress.includes(".local") ||
    primaryPair.localAddress.includes("?") ||
    primaryPair.remoteAddress.includes(".local") ||
    primaryPair.remoteAddress.includes("?");

  return {
    status: "unverified",
    label: t("pathUnverified"),
    detail: t(isMdnsHidden ? "mdnsPathHint" : hasOtherVpn ? "noMatchingLocalVpnAdapterPair" : "noRadminMatch", { pair }),
  };
}
