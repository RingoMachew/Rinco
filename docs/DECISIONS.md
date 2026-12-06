# LAN Voice 架构与技术决策记录 (DECISIONS)

## 1. 技术栈与核心约束
- **桌面壳与后端**：Tauri v2 + Rust（`x86_64-pc-windows-msvc`）
- **前端与媒体栈**：React + TypeScript + Vite + Tailwind CSS + Windows WebView2 原生 WebRTC
- **验收底线**：
  - 严禁使用模拟数据冒充 WebRTC 音频。
  - 严禁使用 Chrome 浏览器替代 Tauri WebView2 验收。
  - 严禁关闭 TLS 校验或启用 `--disable-web-security`。

## 2. 阶段 0 架构伏笔决策

### 伏笔 1：证书与身份解耦 (`src-tauri/src/security`)
- **决策**：使用 `rcgen` + `rustls` 实现 TLS 1.3 WSS 服务端与客户端。
- **模式设计**：定义 `CertMode::Ephemeral` 与 `CertMode::PersistentDevice` 两种证书生成模式；阶段 0 实现二者接口，并默认使用 `PersistentDevice` 以便测试重连与指纹固定。
- **校验策略**：客户端自定义 `rustls::client::danger::ServerCertVerifier`，在**严格保留标准 TLS 1.3 握手签名校验**的前提下，将服务端叶证书的 SHA-256 指纹与 `lv1:` 邀请码中的 `fp` 字段进行固定比对（Pinning）。

### 伏笔 2：可扩展信令信封 (`src-tauri/src/room` / `src/session`)
- **决策**：所有 WSS 信令消息统一封装为：
  ```json
  { "v": 1, "id": "...", "type": "...", "payload": {} }
  ```
- **握手扩展字段**：握手消息（`hello` / `room_state`）包含 `capabilities: ["voice_mesh_v1"]`，并将 `channel_id` 与 `host_instance_id` 显式分离，为后续房主交接、多端能力协商预留结构。
- **阶段 0 消息集合**：`hello`、`room_state`、`rtc_signal`（支持 `offer` / `answer` / `ice` 转发及 `generation` 字段）、`ping` / `pong`。

### 伏笔 3：存储抽象层 (`src-tauri/src/storage`)
- **决策**：定义 `ChannelMode { Ephemeral, Persistent }` 枚举与异步/同步 `StorageBackend` trait。
- **阶段 0 实现**：使用原子写入（临时文件 + `rename`）的 `JsonFileStorage` 保存基础配置（设备偏好、快捷键、监听网卡）与最近房间记录；严禁在阶段 0 引入 SQLite。

## 3. 网络与 WebRTC 决策
- **网卡枚举 (`src-tauri/src/network`)**：枚举本机 Windows IPv4 网卡并优先标记 Radmin VPN 适配器（通过适配器名称/描述关键字识别，不硬编码 `26.x.x.x`）。
- **邀请码格式**：`lv1:<base64url(json)>`，载荷包含 `v, mode, host, port, channel_id, fp`。
- **WebRTC 配置 (`src/voice`)**：`iceServers: []`（纯局域网/虚拟局域网直连）、Trickle ICE、Perfect Negotiation；支持独立输入/输出设备选择（`setSinkId`）、输入/输出 0%–200% 音量调节与双「振幅-时间」滚动波形图，并通过 `getStats()` 观测 `selectedCandidatePair`、收发字节数与 `jitterBufferDelayMs`。
- **全局快捷键 (`src-tauri/src/desktop`)**：集成 `tauri-plugin-global-shortcut` 实现防重复触发（debounce / 按下状态去重）的组合键一键静音 Toggle，并同步状态到前端调试 UI。

## 4. 阶段 0 实测确认的决策微调（WP-0.5C 归档）
- **入房默认开麦可配置开关**：阶段 0 原设计强制入房静音；实测确认用户更习惯入房即开麦，因此在 `AppSettings` 中新增 `default_unmuted_on_join: bool`（默认 `true`），并在离房时强制恢复静音安全态。
- **邀请码指纹编码演进**：阶段 0 `lv1:` 邀请码中 `fp` 当前采用 64 位小写 hex 字符串，便于阶段 0 调试与篡改测试；WP-1B 已升级为 `lv2:` 49 字节紧凑二进制大端编码（`flags(1B) + ipv4(4B) + port(2B) + channel_id(8B) + fp(32B 完整 256-bit) + crc16(2B)` -> `lv2:<Base64URL>` 固定 70 字符），并保留 `lv1:` 向下兼容解码。
- **多人 Mesh 隔离原则**：进入阶段 1（WP-1A）后，多人通话采用全互联 `Map<peerId, PeerSession>` 架构，新增或离开成员仅操作对应 `PeerSession`，严禁因他人进出重置已有健康通话连接。

---

## 5. 阶段 1 契约冻结快照（`v0.2.0-stage1`）

> 以下契约直接核对自阶段 1 冻结基线源码（`src-tauri/src/{lib.rs, room/, storage/mod.rs, network/mod.rs}`、`src/session/types.ts`、`src/voice/mediaPath.ts`），阶段 2 开发须保持向后兼容。

### 5.1 WSS 信令协议契约（`SignalEnvelope v=1`）
- **基础常量**（`src-tauri/src/room/protocol.rs`）：
  - `PROTOCOL_VERSION = 1`
  - `CAPABILITIES = ["voice_mesh_v1"]`
  - `MAX_ROOM_MEMBERS = 10`（有效范围 `2..=10`）
  - `HEARTBEAT_INTERVAL = 5s`、`HEARTBEAT_TIMEOUT = 15s`、`ADAPTER_CHECK_INTERVAL = 3s`、`AUTH_TIMEOUT = 5s`、`MAX_WS_MESSAGE_BYTES = 128 KiB`
- **统一信封**：`{ "v": 1, "id": "<uuid>", "type": "<msg_type>", "payload": { ... } }`
- **消息集合与关键 Payload 字段**：
  - `auth_hello`（Client -> Host；兼容旧类型名 `"hello"`）：`{ channel_id, nickname?, password?, capabilities? }`
  - `auth_ok`（Host -> Client）：`{ capabilities, role: "host", peer_id, member_session_id, channel_id, host_instance_id, password_protected }`
  - `auth_err`（Host -> Client）：`{ code, message, retry_after_secs? }`
    - 已冻结错误码：`subnet_denied`、`rate_limited`、`channel_mismatch`、`server_busy`、`invalid_password`、`room_full`、`auth_required`、`auth_timeout`
  - `room_state`（Host -> All）：`RoomStateSnapshot`（`active, role, channel_id, host_instance_id, local_peer_id, mode, generation, max_members, password_protected, invite_code, fingerprint, listen_addr, peers: PeerSummary[], mesh_warnings: MeshIsolationWarning[], last_rtt_ms`）
  - `rtc_signal`（双向转发）：`{ kind: "offer" | "answer" | "ice", from, to, generation, data }`（服务端强制以认证态 `assigned_peer_id` 覆写 `from`）
  - `profile_update`（Client -> Host）：`{ nickname }`（后端 `sanitize_nickname` 截断至 24 字符）
  - `voice_state`（Client -> Host）：`{ is_mic_muted, is_deafened }`
  - `mesh_health`（Client -> Host）：`{ unreachable_peer_ids: string[] }`
  - `ping` / `pong`（双向心跳）：`{ ts }`
- **服务端安全护栏**：
  - WebSocket 单帧与单消息上限 `128 KiB`（`ws_config()`）；
  - 未认证连接 `5s` 超时断开（返回 `auth_timeout`）；
  - 认证前拦截除 `auth_hello` / `hello` 外的一切非握手消息（返回 `auth_required`）；
  - Host 握手严格顺序：**第 0 步 IPv4 同子网准入校验**（`strict_subnet_only=true` 时生效，Loopback 豁免；Windows `extract_ipv4_prefix_len` 仅匹配 `1..=31` 合法网络前缀，忽略 `/32` 主机/广播路由）→ **第 1 步单 IP 限流**（2 次免费后按 `2s → 4s → 8s → 16s → 32s → 60s` 指数退避，TTL 300s）→ **第 2 步 `channel_id` 校验** → **第 3 步 Argon2id 内存校验**（`Semaphore(2)` 并发上限，等待 `1500ms` 超时返回 `server_busy`）→ **第 4 步原子注册成员并分配权威 `peer-xxxxxxxx`**。

### 5.2 `lv2:` 紧凑邀请码二进制格式（`src-tauri/src/network/mod.rs`）
- **文本形式**：`lv2:<Base64URL_NoPad(49 bytes)>`（固定 **70** 字符）。
- **49 字节大端布局**：
  - `bytes[0]`：`flags`（高 4 位版本 `0x20`，低位 `mode_bit`：`0 = Ephemeral`，`1 = Persistent`）
  - `bytes[1..5]`：IPv4 4 字节
  - `bytes[5..7]`：TCP 端口（`u16` big-endian，不可为 `0`）
  - `bytes[7..15]`：`channel_id` 8 字节（对应 `ch_<16hex>`）
  - `bytes[15..47]`：完整 256-bit TLS 叶证书 SHA-256 指纹（32 字节）
  - `bytes[47..49]`：`CRC-16/CCITT-FALSE`（覆盖 `bytes[0..47]`，`u16` big-endian）
- **向下兼容**：`decode_invite` 同时支持 `lv2:` 与阶段 0 `lv1:<Base64URL(json)>` 格式。

### 5.3 Tauri IPC Commands & Events 清单（`src-tauri/src/lib.rs` / `protocol.rs` / `desktop/mod.rs`）
- **已注册 Commands（15 个）**：
  - `cmd_list_adapters`、`cmd_load_settings`、`cmd_save_settings`、`cmd_load_recent_rooms`、`cmd_parse_invite`
  - `cmd_start_host`、`cmd_join_room`、`cmd_stop_room`
  - `cmd_set_max_members`、`cmd_update_nickname`、`cmd_update_voice_state`、`cmd_report_mesh_health`、`cmd_send_rtc_signal`
  - `cmd_set_mute_shortcut`、`cmd_append_monitor_log`
- **后端发射 Events（6 个）**：
  - `room://state`、`room://rtc-signal`、`room://log`、`network://status`、`room://network-alert`、`desktop://mute-toggle`

### 5.4 `AppSettings` 持久化字段清单（`src-tauri/src/storage/mod.rs` & `src/session/types.ts`）
所有新增字段均带 `#[serde(default)]` 向后兼容，并在 `AppSettings::sanitized()` 中做边界钳位：
| 字段名 | 类型 | 默认值 / 约束 |
| --- | --- | --- |
| `preferred_interface_ip` | `Option<String>` | `None` |
| `input_device_id` | `Option<String>` | `None` |
| `output_device_id` | `Option<String>` | `None` |
| `mute_shortcut` | `String` | `"Ctrl+Shift+M"` |
| `cert_mode` | `CertModeSetting` | `PersistentDevice`（`"persistent_device"`） |
| `input_gain` | `f32` | `1.0`（clamp `0.0..=2.0`） |
| `output_volume` | `f32` | `1.0`（clamp `0.0..=2.0`） |
| `default_unmuted_on_join` | `bool` | `true` |
| `max_room_members` | `usize` | `10`（clamp `2..=10`） |
| `nickname` | `String` | `""`（trim 后最多 24 字符） |
| `strict_subnet_only` | `bool` | `true` |
| `echo_cancellation` | `bool` | `true` |
| `noise_suppression` | `bool` | `true` |
| `auto_gain_control` | `bool` | `true` |
| `opus_low_latency` | `bool` | `true` |
| `playout_delay_ms` | `u32` | `20`（clamp `0..=200`） |

### 5.5 前端音频引擎与 Media Path 契约（`src/voice/`）
- **Pair-local 代次机制**（`peerSession.ts`）：每个 `PeerSession` 独立维护 `localGen = 1` 与 `lastAcceptedRemoteGen = 0`，避免全局 `generation` 递增导致旧成员跨代拒收新成员信令。
- **Opus 低延迟 SDP Munge**（`audioPipeline.ts` & `peerSession.ts`）：幂等注入 `minptime=10;useinbandfec=1;stereo=0`，Offer 与 Answer 路径均采用单次 `createOffer/createAnswer -> munge -> setLocalDescription`。
- **设备热插拔保护**（`voiceEngine.ts` & `peerSession.ts`）：
  - 采集轨 `rawTrack.onended` 自动触发静音并置 `inputDeviceLost = true`；
  - 输出设备丢失时调用 `pauseOutput()` 暂停播放并置 `outputDeviceLost = true`，用户显式选择设备（含传 `null` 切回系统默认时执行 `setSinkId("")`）后通过 `resumeOutput()` 恢复 `remoteAudio.volume = 1.0` 并继续播放。
- **`evaluateMediaPath` 五态契约**（`mediaPath.ts`）：
  - `"idle"`（未通话）
  - `"connecting"`（已有对端会话但 `selectedCandidatePair` 尚未选中）
  - `"verified_radmin"`（命中本机 Radmin 网卡或同子网，详情含 `${localAddress} -> ${remoteAddress}`）
  - `"unverified"`（已建连但为 mDNS `.local`/`?` 隐藏或未命中 Radmin 网卡，详情含实际候选地址对）
  - `"network_changed"`（`networkStatus.ok === false`）
