import { en } from "../i18n/en.ts";
import { localizeMessage, translate, type AppLanguage } from "../i18n/translate.ts";

export interface FriendlyError {
  title: string;
  detail: string;
  suggestion: string;
  raw: string;
}

export function toFriendlyError(raw: string, lang: AppLanguage = "en"): FriendlyError {
  const lower = raw.toLowerCase();
  const message = raw.replace(/^Error: /, "");
  for (const code of ["share_host_only", "share_blocked", "share_limit_reached", "invalid_share_request",
    "share_host_stopped", "share_limit_reduced", "invalid_capture_target",
    "app_audio_unsupported", "app_audio_capture_failed"] as const) {
    if (message === code) return {title: translate(lang, code), detail: "", suggestion: "", raw};
  }
  if ([en.noAdapterHint, en.noAdapter, en.missingChannelInvite, en.removeChannelFailed].some(text => text === message)) {
    return { title: localizeMessage(lang, message), detail: "", suggestion: "", raw };
  }

  if (lower.includes("subnet_denied") || raw.includes("不在同一子网")) {
    return {
      title: translate(lang, "errorSubnetTitle"),
      detail: raw,
      suggestion: translate(lang, "errorSubnetHint"),
      raw,
    };
  }

  if (lower.includes("invalid_password") || raw.includes("密码错误")) {
    return {
      title: translate(lang, "errorPasswordTitle"),
      detail: raw,
      suggestion: translate(lang, "errorPasswordHint"),
      raw,
    };
  }

  if (lower.includes("rate_limited") || raw.includes("过于频繁")) {
    return {
      title: translate(lang, "errorLimitTitle"),
      detail: raw,
      suggestion: translate(lang, "errorLimitHint"),
      raw,
    };
  }

  if (lower.includes("room_full") || raw.includes("人数已达上限")) {
    return {
      title: translate(lang, "errorFullTitle"),
      detail: raw,
      suggestion: translate(lang, "errorFullHint"),
      raw,
    };
  }

  if (lower.includes("auth_timeout") || raw.includes("握手认证超时")) {
    return {
      title: translate(lang, "errorTimeoutTitle"),
      detail: translate(lang, "errorTimeoutDetail"),
      suggestion: translate(lang, "errorTimeoutHint"),
      raw,
    };
  }

  if (lower.includes("server_busy") || raw.includes("鉴权繁忙")) {
    return {
      title: translate(lang, "errorBusyTitle"),
      detail: translate(lang, "errorBusyDetail"),
      suggestion: translate(lang, "errorBusyHint"),
      raw,
    };
  }

  if (raw.includes("指纹固定校验失败") || /fingerprint.*(?:changed|mismatch)|mismatch.*fingerprint/.test(lower)) {
    return {
      title: translate(lang, "errorPinTitle"),
      detail: translate(lang, "errorPinDetail"),
      suggestion: translate(lang, "errorPinHint"),
      raw,
    };
  }

  if (
    raw.includes("超时") ||
    raw.includes("TCP 连接") ||
    lower.includes("timed out") ||
    lower.includes("connection refused") ||
    lower.includes("10060") ||
    lower.includes("10061")
  ) {
    return {
      title: translate(lang, "errorTcpTitle"),
      detail: translate(lang, "errorTcpDetail"),
      suggestion: translate(lang, "errorTcpHint"),
      raw,
    };
  }

  if (lower.includes("notallowederror") || lower.includes("permission denied")) {
    return {
      title: translate(lang, "errorMicTitle"),
      detail: translate(lang, "errorMicDetail"),
      suggestion: translate(lang, "errorMicHint"),
      raw,
    };
  }

  if (lower.includes("notfounderror") || lower.includes("devicesnotfound")) {
    return {
      title: translate(lang, "errorDeviceTitle"),
      detail: translate(lang, "errorDeviceDetail"),
      suggestion: translate(lang, "errorDeviceHint"),
      raw,
    };
  }

  if (lower.includes("invalidstateerror") || lower.includes("wrong state")) {
    return {
      title: translate(lang, "errorStateTitle"),
      detail: translate(lang, "errorStateDetail"),
      suggestion: translate(lang, "errorStateHint"),
      raw,
    };
  }

  if (raw.includes("邀请码") || lower.includes("base64")) {
    return {
      title: translate(lang, "errorInviteTitle"),
      detail: translate(lang, "errorInviteDetail"),
      suggestion: translate(lang, "errorInviteHint"),
      raw,
    };
  }

  if (lower.includes("ice") || raw.includes("断开") || raw.includes("关闭")) {
    return {
      title: translate(lang, "errorIceTitle"),
      detail: translate(lang, "errorIceDetail"),
      suggestion: translate(lang, "errorIceHint"),
      raw,
    };
  }

  return {
    title: translate(lang, "errorUnknownTitle"),
    detail: translate(lang, "errorUnknownDetail"),
    suggestion: translate(lang, "errorUnknownHint"),
    raw,
  };
}
