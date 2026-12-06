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
