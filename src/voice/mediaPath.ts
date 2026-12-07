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

export function evaluateMediaPath(
  roomState: RoomStateSnapshot,
  stats: VoiceStatsSnapshot,
  adapters: NetworkAdapterInfo[],
  networkStatus: NetworkStatusEvent,
  language?: AppLanguage,
): MediaPathState {
  const t: Translator = (key, params) => translate(language ?? "zh-CN", key, params);
  const members = roomState.peers.filter(p => p.peer_id !== roomState.local_peer_id);
  if (!roomState.active || (members.length === 0 && stats.peerStats.length === 0)) {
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

  const virtualAdapters = adapters.filter(a => a.is_up && (a.is_radmin || a.vpn_name));

  const pairs = stats.peerStats
    .map((p) => p.selectedCandidatePair)
    .filter((pair): pair is NonNullable<typeof pair> => pair !== null);

  const routes = pairs.map(pair => ({
    pair, adapter: virtualAdapters.find(a => a.ip === extractIpFromAddress(pair.localAddress)),
  }));
  const unresolved = routes.find(route => !route.adapter);
  if (unresolved) {
    const primaryPair = unresolved.pair;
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

  if (pairs.length === 0 || pairs.length < stats.peerStats.length ||
      members.some(p => !stats.peerStats.some(stat => stat.peerId === p.peer_id))) {
    return {
      status: "connecting",
      label: t("connecting"),
      detail: t("iceNegotiationHint"),
    };
  }

  const vpn = [...new Set(routes.map(({ adapter }) => adapter?.vpn_name ?? "Radmin"))].join(", ");
  const detail = routes.map(({ pair }) => `${pair.localAddress} -> ${pair.remoteAddress}`).join(", ");
  return {
    status: "verified_radmin",
    label: translate(language ?? "en", "vpnVerified", { vpn }),
    detail: translate(language ?? "en", "directMediaViaVpnPair", { vpn, pair: detail }),
  };
}
