export interface FriendlyError {
  title: string;
  detail: string;
  suggestion: string;
  raw: string;
}

export function toFriendlyError(raw: string): FriendlyError {
  const lower = raw.toLowerCase();

  if (lower.includes("subnet_denied") || raw.includes("不在同一子网")) {
    return {
      title: "来源 IP 不在房主允许的子网内",
      detail: raw,
      suggestion:
        "请确认双方已加入同一个 Radmin VPN 虚拟局域网并选择正确的 Radmin 网卡；若确需跨网段直连，可请房主在建房面板关闭「仅允许同子网成员加入」。",
      raw,
    };
  }

  if (lower.includes("invalid_password") || raw.includes("密码错误")) {
    return {
      title: "房间密码错误",
      detail: raw,
      suggestion: "请向房主确认房间密码（区分大小写）后重新输入。",
      raw,
    };
  }

  if (lower.includes("rate_limited") || raw.includes("过于频繁")) {
    return {
      title: "密码尝试过于频繁，已被临时限制",
      detail: raw,
      suggestion: "请等待冷却时间结束后再重新尝试加入房间。",
      raw,
    };
  }

  if (lower.includes("room_full") || raw.includes("人数已达上限")) {
    return {
      title: "房间人数已满",
      detail: raw,
      suggestion: "当前房间已达到房主设置的最大人数上限，可请房主调高上限或稍后再试。",
      raw,
    };
  }

  if (lower.includes("auth_timeout") || raw.includes("握手认证超时")) {
    return {
      title: "房间握手认证超时",
      detail: "连接建立后未能在规定时间内完成安全握手认证。",
      suggestion: "请检查网络延迟或 Radmin VPN 连接后重试。",
      raw,
    };
  }

  if (lower.includes("server_busy") || raw.includes("鉴权繁忙")) {
    return {
      title: "房主鉴权繁忙",
      detail: "当前同时加入的请求较多，房主正在处理其他成员的密码验证。",
      suggestion: "请等待 1–2 秒后再次点击加入房间。",
      raw,
    };
  }

  if (raw.includes("指纹固定校验失败") || /fingerprint.*(?:changed|mismatch)|mismatch.*fingerprint/.test(lower)) {
    return {
      title: "安全证书指纹不匹配，已拒绝连接",
      detail: "对方提供的证书指纹与邀请码中的记录不一致，可能是邀请码已过期或被篡改。",
      suggestion: "Host certificate fingerprint changed — please ask the host for a fresh invite code",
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
      title: "无法连接到房主网络地址",
      detail: "TCP 握手超时或被目标主机拒绝，信令通道未建立。",
      suggestion: "请确认双方均已连接 Radmin VPN、房主已点击启动服务，且 Windows 防火墙允许本程序通信。",
      raw,
    };
  }

  if (lower.includes("notallowederror") || lower.includes("permission denied")) {
    return {
      title: "麦克风权限被拒绝",
      detail: "系统或 WebView2 未授予本应用访问麦克风的权限。",
      suggestion: "请在 Windows「隐私和安全性 -> 麦克风」中允许桌面应用访问麦克风后重试。",
      raw,
    };
  }

  if (lower.includes("notfounderror") || lower.includes("devicesnotfound")) {
    return {
      title: "未检测到可用的音频设备",
      detail: "当前系统中没有可用的麦克风或扬声器设备。",
      suggestion: "请检查耳机/麦克风插头或蓝牙连接，然后点击「刷新设备」。",
      raw,
    };
  }

  if (lower.includes("invalidstateerror") || lower.includes("wrong state")) {
    return {
      title: "语音信令状态短暂冲突",
      detail: "双方在网络抖动期间同时发起了协商，导致旧信令包状态不一致。",
      suggestion: "可点击「重试语音连接 (ICE Restart)」重新协商语音通道。",
      raw,
    };
  }

  if (raw.includes("邀请码") || lower.includes("base64")) {
    return {
      title: "邀请码格式无效",
      detail: "粘贴的内容不是有效的 lv2: / lv1: 邀请码，或复制时缺少了首尾字符。",
      suggestion: "请让房主点击「复制邀请码」后完整粘贴。",
      raw,
    };
  }

  if (lower.includes("ice") || raw.includes("断开") || raw.includes("关闭")) {
    return {
      title: "网络连接已中断",
      detail: "与对端的点对点通道或信令连接意外断开。",
      suggestion: "请检查 Radmin VPN 在线状态，或点击「重试语音连接」恢复。",
      raw,
    };
  }

  return {
    title: "操作未能完成",
    detail: "发生未归类异常，请查看下方技术详情或实时日志。",
    suggestion: "如持续出现，请检查 Radmin VPN 网卡与音频设备状态后重试。",
    raw,
  };
}
