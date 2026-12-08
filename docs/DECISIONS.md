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

## 6. `v0.3.0-stage2` 契约增量快照

### 6.1 能力、会话与存储

- `SignalEnvelope.v = 1`。`CAPABILITIES = ["voice_mesh_v1", "host_handover_v1"]`。房主只能向声明交接能力的在线成员发起交接。
- `RoomStateSnapshot.signaling_reconnecting` 是默认值为 `false` 的布尔字段。信令暂断时成员维持活动房间和现有媒体连接，按 2、4、8、15 秒退避。重连仍使用所选邀请码的完整 TLS 1.3 SHA-256 固定指纹，握手成功后接受新成员身份并重发昵称和语音状态。
- `AppSettings.minimize_to_tray_on_close` 和 `auto_mute_on_lock` 均默认为 `true`。前者保留供旧版读取，后者控制锁屏或休眠时的单向静音。
- `AppSettings.close_action` 决定主窗口关闭行为，可取 `ask`、`quit`、`minimize`。旧配置缺少该字段时默认 `ask`。
- `RecentRoom.trusted_fingerprints` 为字符串数组，旧记录默认 `[]`。成功入房或建房时按频道合并，最近使用的指纹优先。读取时仅保留 64 位 ASCII 十六进制指纹，转小写、去重，最多 8 个。`Trusted` 表示存在有效历史记录。

### 6.2 已认证 WSS 消息

| 消息 | 方向 | 载荷与处理 |
| --- | --- | --- |
| `handover_req` | 原房主 → 候选成员 | `handover_id, activation_receipt, from_peer_id, from_nickname, channel_id, mode, max_members, password_protected`。请求期限 15 秒，旧载荷缺少 `activation_receipt` 或 `password_protected` 时，对应字段默认为 `false`。受保护的房间接任时须设置新密码或显式确认公开接任。 |
| `handover_ready` | 候选成员 → 原房主 | `handover_id, invite_code, activation_receipt, new_host_instance_id, password_required`。新邀请码须匹配频道和模式，使用新证书和新实例。启用回执时，以 `pong.committed_handover_id` 和 `pong.activated_handover_id` 两个 payload 字段依次确认。 |
| `handover_reject` | 候选成员 → 原房主 | `handover_id, reason`。原房主核对当前请求和目标成员，拒绝后结束待处理交接。 |
| `handover_invite` | 原房主 → 其余成员 | `handover_id, channel_id, new_host_instance_id, new_host_peer_id, new_host_nickname, invite_code, password_required`。需要密码时由成员重新输入。 |
| `member_report` | 成员 → 房主 | `note, metrics`。指标为可空的 `rtt_ms, packet_loss_pct, jitter_ms` 和状态字段 `ice_state, media_path_status`。房主采用已认证身份、清洗备注（最多 160 字符）与指标，并对每位在线成员执行 15 秒冷却。 |

### 6.3 Tauri IPC 与事件

以下参数使用前端 `invoke` 的命名。

| 命令 | 参数 | 成功结果 |
| --- | --- | --- |
| `cmd_retry_signaling` | 无 | 唤醒正在等待重连的成员，返回空值 |
| `cmd_request_handover` | `targetPeerId, stayAsPeer` | 交接 ID |
| `cmd_accept_handover` | `handoverId, bindIp, port, certMode, channelMode, channelId, maxMembers, nickname, password, strictSubnetOnly` | 完成交接后返回空值 |
| `cmd_reject_handover` | `handoverId, reason?` | 空值 |
| `cmd_confirm_close` | `action`（`quit` 或 `minimize`）、`remember` | 按需保存选择、同步托盘策略后执行退出或隐藏 |
| `cmd_sync_tray_state` | `muted, inRoom` | 更新托盘菜单和提示后返回空值 |
| `cmd_remove_recent_room` | `channelId` | 删除后的最近房间列表 |
| `cmd_send_member_report` | `note, metrics` | 成员将报告送入信令队列后返回空值 |

- `room://handover` 携带 `handover_id` 和 `status`，状态包括 `incoming_request`、`migrating`、`rejected`、`timeout`、`failed`、`completed`。迁移事件还携带新邀请码、`from_host_instance_id` 和 `stay_as_peer`。
- `room://member-report` 发往房主前端，字段为 `id, ts, host_instance_id, from_peer_id, from_nickname, note, metrics`。诊断页仅保留当前房主实例最近 100 条。
- `desktop://close-requested` 仅在询问模式下发送至主窗口，取消关闭后显示并聚焦窗口，等待用户选择。托盘菜单退出始终直接退出。
- `desktop://force-mute` 的 `reason` 为 `session_lock` 或 `system_suspend`。解锁和恢复时，`desktop://mute-guard-released` 携带相同的 `reason`，分别解除锁屏或休眠保护。全部保护解除后，房内仍须显式开麦，空闲时下次入房使用 `default_unmuted_on_join`。

### 房内聊天提及与附件（WP-3L.2）

- 已认证的 `chat_msg` 与 `room://chat` 支持 `mentions`（在房权威成员 ID，最多 10 个，排除发送者）和 `mention_all`，旧消息默认空数组和 false。`cmd_send_chat_message(text, mentions?, mentionAll?)` 保持纯文本兼容。
- 新能力 `room_chat_files_v1` 在原 TLS 1.3 固定指纹连接上启用附件。成员上传先发 `chat_attach_init`，再逐片发 `chat_attach_chunk`。每一步必须收到关联原信封 ID 的 `chat_attach_ack`，末片确认表示校验和发布已完成。房主使用同一校验和缓存直接发布。
- `chat_msg.attachment` 仅向支持附件的成员广播 `id, kind, name, mime, size, sha256`。接收者逐片发 `chat_attach_get`，房主单播 `chat_attach_chunk_data`。每连接的附件请求和回复队列各有 4 个槽位。后台任务等待回复槽位后处理分片，信令读取独立运行，写入时信令优先。元信息通知也有独立的 32 条窗口，慢读成员落后超过该窗口时跳过最旧通知。原始分片最大 64 KiB，帧上限仍为 128 KiB。过期返回 `attachment_expired`。
- 图片按 PNG、JPEG、WebP、GIF 签名校验，最大 4 MiB。普通文件最大 16 MiB，按二进制下载。每成员 30 秒最多发起 5 次、同时 1 个上传。房主为在途上传预留容量，与已完成附件共用 64 MiB 预算。已完成附件最多 32 个，按完成顺序淘汰。上传空闲 30 秒过期。缓存随房主实例销毁。
- `cmd_send_chat_attachment` 使用二进制 IPC，前 4 字节为小端元数据长度，后接 UTF-8 JSON（房主实例、类别、文件名、配文及提及）和原始文件字节。`cmd_fetch_chat_attachment(hostInstanceId, attachment)` 核验大小、SHA-256 与类型后返回二进制响应。正文不写入磁盘和日志。

## 7. v1.0.0 最终契约

交付基线为 `d0dd9ff`。应用版本为 1.0.0，WSS 信封版本仍为 1。Windows 产品名为 `Rinco`，标识符为 `com.rinco.app`，打包目标为 NSIS。下表汇总阶段 3 相对于第 5 和第 6 节历史快照的增量。

### 7.1 能力协商与身份

| 能力 | 范围 |
| --- | --- |
| `voice_mesh_v1` | WebRTC 全互联语音 |
| `host_handover_v1` | 房主交接 |
| `friends_v1` | 好友请求和响应 |
| `room_chat_v1` | 房内文字聊天与提及 |
| `avatars_v1` | 成员及固定频道头像按需获取 |
| `audio_share_v1` | 共享音频授权、快照与第二条音轨 |
| `room_chat_files_v1` | 聊天图片及文件附件 |

- TLS 限定 1.3，客户端固定房主完整 SHA-256 证书指纹。TLS 客户端设备证书为可选身份，房主验证握手签名并从实际客户端证书获得 `device_fp`。禁用 TLS 1.3 会话票据，重连重新鉴别设备身份。开启免密时，已验证身份须仍在房主的好友名录中。
- `rncf:` 后接 Base64URL 无填充的 v1 JSON，字段为 `v, fp, nick, cert, signature`，总长度至多 8192 字符。设备证书摘要须等于 `fp`，并使用 ECDSA P-256 SHA-256 签名校验昵称和指纹。名片导入拒绝本机设备身份。
- `PeerSummary` 增加可空 `device_fp`、`avatar_hash`。`RoomStateSnapshot` 增加可空 `channel_name`、`channel_avatar_hash`、默认 true 的 `show_member_count` 和有默认值的 `audio_share`。房主实例和频道 ID 独立。人数可见性控制客户端展示，成员列表仍用于 Mesh。
- 严格 IPv4 子网模式下，无法确定绑定网卡子网时拒绝启动。交接阶段拒绝新注册时返回可重试的 `server_busy`。房间启动、加入、停止和接任由代次协调，过期任务不能安装会话或确认激活。常规成员 outbox 为 256 槽，附件独立流控。

### 7.2 已认证 WSS 增量

| 消息 | 方向与规则 |
| --- | --- |
| `friend_req` / `friend_resp` | 成员请求指定 `to`，响应还含 `request_id, accepted`。房主按已认证成员绑定 `host_instance_id, request_id, from, from_nickname, from_device_fp, to` 和可选 `accepted`。请求有效期 120 秒，按动作类型实施每发送者 3 秒冷却。接受时两端各保存好友 |
| `avatar_put` / `avatar_clear` | 成员发布或清除自己的头像，上传内容为 `mime, data_base64`。房间快照只同步图片哈希 |
| `avatar_get` / `avatar_data` | 以 `hash` 请求房内有效头像，房主单播 `hash, mime, data_base64`。成员与固定频道可复用同一图片哈希。原始图片上限 48 KiB，接收方校验摘要和类型 |
| `audio_share_start` / `audio_share_stop` | 成员提交 `source, title?` 或空对象。房主以实际成员身份校验 `file` / `app`、仅房主策略、禁用列表及名额。标题去控制字符、最多 48 字符，既有共享者可更新来源和标题。成功后通过 `room_state.audio_share` 更新 |
| `audio_share_err` / `audio_share_revoked` | 房主单播。前者带 `code, message`，错误为 `invalid_share_request`、`share_host_only`、`share_blocked`、`share_limit_reached`。后者带 `reason`，可为 `host_stopped`、`blocked`、`host_only`、`limit_reduced` |
| `chat_msg` / `chat_result` | 成员提交 `text, mentions?, mention_all?`。房主广播权威聊天事件，并以请求 ID 返回结果。事件承载 `id, ts, host_instance_id, from_peer_id, from_nickname, from_device_fp, text, mentions, mention_all, attachment?`。纯文本净化后最多 500 字符，每发送者每 5 秒最多 5 条。提及去重并排除发送者及不在房成员，最多 10 个 |
| `chat_attach_init` / `chat_attach_chunk` / `chat_attach_ack` | 发起时提供 `upload_id, kind, name, mime, size, sha256, total_chunks` 及聊天草稿字段。发送端提供的 MIME 仅作兼容，房主依据实际内容确定类型。上传分片带 `upload_id, index, data_base64`，逐片停等，回复含 `request_id`，失败带 `error`。末片校验大小、摘要与图片签名后发布轻量 `chat_msg`。坏分片释放部分上传，新请求可在限流范围内替换尚未进入校验的上传 |
| `chat_attach_get` / `chat_attach_chunk_data` | 以 `attachment_id, chunk_index` 请求，再单播对应编号的 `total_chunks, data_base64, request_id`，过期以 `error: attachment_expired` 返回。每片 64 KiB，WSS 消息和帧上限保持 128 KiB |
| `handover_req` / `pong` | 交接请求附带 `password_protected` 和 `audio_share_policy`。提交回执可携带最新的策略。新实例继承允许范围与名额，按新房间容量约束，清空共享者与封禁列表。频道名称、头像、人数可见性按当前快照迁移 |

共享策略默认 `allow_all: true`、`max_concurrent: 1`，上限钳位至房间容量。收紧名额时优先保留房主，其次按开始顺序保留。附件继承第 6 节的 4/16 MiB、64 MiB/32 条、5 次/30 秒及会话内存生命周期约束。带附件的消息可使用空正文。发送方离房清理未完成上传，已完成附件随原房主实例结束释放。

### 7.3 Stage 3 新增及变更的 IPC 与事件

参数按前端调用命名。其余命令见第 5、6 节及 [命令注册](../src-tauri/src/lib.rs)。

| 调用 | 含义 |
| --- | --- |
| `cmd_get_stress_config()` | 返回环境配置的前端部分，包含 `syntheticAudio, toneHz, autoJoinInvite, nickname, autoDeafen`，压测密码至多向前端提供一次 |
| `cmd_start_host` | 阶段 3 支持可选的 `channelId, channelName, showMemberCount`，复用固定频道 ID 或生成新频道 |
| `cmd_get_my_friend_card()`、`cmd_load_friends()` | 读取当前设备签名名片及本地好友目录 |
| `cmd_add_friend_by_card(card)`、`cmd_update_friend(deviceFp, note?, preferredVolume?)`、`cmd_remove_friend(deviceFp)` | 导入、更新和删除好友 |
| `cmd_send_friend_request(to)`、`cmd_respond_friend_request(requestId, to, accepted)`、`cmd_set_friends_bypass(enabled)` | 申请返回请求 ID。响应进入房间信令。第三个调用更新当前房主的免密策略，UI 也保存设置 |
| `cmd_save_avatar(imageBase64)`、`cmd_load_avatar()`、`cmd_clear_avatar()`、`cmd_request_avatar(hash)` | 个人头像保存、加载、清除与房内按需请求 |
| `cmd_save_channel_avatar(channelId, imageBase64)`、`cmd_load_channel_avatar(channelId)`、`cmd_clear_channel_avatar(channelId)`、`cmd_set_show_member_count(show)` | 固定频道头像的本机存储以及房主人数可见性控制 |
| `cmd_save_custom_sound(name, audioBase64)`、`cmd_load_custom_sound()`、`cmd_clear_custom_sound()` | 校验并原子保存不超过 2 MiB 的 WAV/MP3，自定义音效读取返回原始字节 |
| `cmd_start_audio_share(source, title?)`、`cmd_stop_audio_share()` | 启动和停止共享。发送轨在权威快照授权后接入 |
| `cmd_set_audio_share_policy(allowAll, maxConcurrent)`、`cmd_set_peer_audio_share_blocked(peerId, blocked)`、`cmd_stop_peer_audio_share(peerId)` | 房主策略、单人禁允与强制停止 |
| `cmd_list_audio_capture_targets()`、`cmd_start_app_audio_capture(pid, channel)`、`cmd_stop_app_audio_capture()` | 枚举 `pid, name, title`，使用二进制 IPC Channel 传送 WASAPI 48 kHz 双声道交错 i16 PCM。同一时间仅有一个捕获实例 |
| `cmd_send_chat_message(text, mentions?, mentionAll?)`、`cmd_send_chat_attachment`、`cmd_fetch_chat_attachment(hostInstanceId, attachment)` | 文本、二进制附件上传和原始字节下载，附件帧格式见第 6 节 |
| `cmd_confirm_close(action, remember)` | 接受 `quit` / `minimize`，按需持久化后退出或隐藏 |

- `room://friend-request` 和 `room://friend-response` 携带权威好友事件。`room://avatar` 携带已校验的图片数据。`room://chat` 携带权威聊天消息。
- `room://audio-share-error` 和 `room://audio-share-revoked` 均带 `host_instance_id, peer_id`，分别附 `code` 和 `reason`。`room://handover` 的接任请求同步密码保护与共享策略。`desktop://close-requested` 及 `desktop://mute-guard-released` 的触发契约沿用第 6 节。

### 7.4 设置与界面行为

| 持久化字段 | v1.0.0 默认及约束 |
| --- | --- |
| `language` | `en`。接受 `zh` / `zh-CN` 并规范化为 `zh-CN`，其他值回退英语 |
| `allow_friends_password_bypass` | `false`。删除好友或关闭开关对后续认证实时生效 |
| `sound_effects_enabled` / `custom_join_sound_name` | `true` / `None`。自定义名称仅保留经校验的显示名 |
| `close_action` | `ask`，另可选 `quit` / `minimize`。旧版 `minimize_to_tray_on_close` 字段继续可读。托盘菜单退出直接生效 |

- 固定频道工作台处理两行邀请粘贴、本机搜索、20 字素名称与头像裁剪。状态点以 60 和 150 ms 为阈值，重连为黄，断开或恢复失败为红，休眠为灰。删除需确认，当前通话中的频道不能删除。密码保护状态为真或未知时，空密码启动须确认。原房有密码时，空密码接任也须确认。
- 提及用方向键选择、Enter/Tab 插入，Esc 关闭，输入法组合期间不抢键。命中提及高亮并标记未读。图片首次可见后按需拉取，滚出视口仍保留预览。临时下载 Blob 最长保留 60 秒，离房或卸载时立即清理。
- 顶栏房间管理、底栏音频设备直控和四颗圆钮均复用现有会话操作。右键菜单按视口定位并支持键盘；音乐、聊天和菜单只改变对应的界面状态。好友右键临时静音只覆盖房内音量，主动调整或重置才写入偏好。
- WebRTC 首条音频段保留人声配置，其余音频段可承载共享，Opus 立体声最高平均码率参数为 128000。优先复用可用 transceiver，切源使用 `replaceTrack`。远端共享默认静默，用户接入后应用主输出和单人共享增益，仍受单人静音、耳聋和输出丢失保护。离房或切换房主实例时退出收听。
- 语音波形保持 6 秒窗口。接入或本机共享时显示第三路，采样远端共享增益后峰值与本机发送的最大振幅。本机发送采样不接扬声器。程序音频只捕获选中进程树，目标可见窗口标题留在本机。WASAPI 捕获错误包括 `app_audio_unsupported`、`invalid_capture_target`、`app_audio_capture_failed`。本地文件支持 WebView2 可解码的 MP4 等容器，监听音量独立于发送。
- 入场提示通过常驻 AudioContext 播放，区分本人入房、成员加入与离开，自定义音效缓存在当前输出上下文。语言可热切换并同步托盘。悬浮告警提供重连、设置和关闭入口。锁屏或休眠自动静音仍按第 6 节释放保护。
- 压测入口由 `RINCO_DATA_DIR` 与 `RINCO_STRESS_*` 配置，默认不启用。使用合成音源的客户端可验证真实 WebRTC 负载，但硬件、听感和多人实机结论按 [TESTING.md](TESTING.md) 单独记录。
