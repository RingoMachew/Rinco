# AGENTS.md — Rinco (LAN Voice) 项目工程宪章

> 本文件为编码代理（Coding Agent）在 `e:\Antigravity\Chat App` 仓库中开展阶段 2 及后续开发时的最高工程规范与防跑偏护栏。任何修改代码前须先阅读本文件与 `docs/DECISIONS.md`。

---

## 1. 项目定位与技术栈

- **产品定位**：Rinco（原 LAN Voice），面向 Windows 桌面端的纯局域网 / Radmin VPN 私有语音开黑工具（无公网中心服务器、无 STUN/TURN 中继）。
- **基线版本**：阶段 1 开发完成基线（`2fbb7cc` 及其后 WP-1D 尾项修复与 Media Path 体验收口，对应里程碑 `v0.2.0-stage1`）。
- **核心技术栈**：
  - **桌面壳与后端**：Tauri v2 + Rust（`x86_64-pc-windows-msvc`）
  - **前端与 UI**：React 19 + TypeScript + Vite 6 + Tailwind CSS v4（4 套主题：`midnight` / `paper` / `cyber` / `arcane`）
  - **媒体栈**：Windows WebView2 原生 WebRTC（强制 `iceServers: []`，Trickle ICE + Perfect Negotiation + Opus 低延迟 SDP Munge）
  - **信令与安全**：`rustls` TLS 1.3 WSS + 256-bit SHA-256 证书指纹固定（Pinning）+ Argon2id 内存房间密码校验 + 单 IP 指数退避限流 + IPv4 同子网准入校验

---

## 2. 模块化目录地图

### Rust 后端 (`src-tauri/src/`)
| 路径 | 核心职责 |
| --- | --- |
| `lib.rs` | Tauri 入口、`AppState` 管理、`generate_handler!` IPC 命令注册与条件插件初始化 |
| `commands/{rooms,media,settings,friends}.rs` | 房间与交接、媒体、设置及好友 IPC 入口 |
| `network/mod.rs` | 网卡枚举与 Radmin VPN 识别（`#[cfg(target_os = "windows")]` 隔离）、`extract_ipv4_prefix_len`（仅匹配 `1..=31` 网络前缀）、IPv4 子网判定、`lv2:`（49B / 70 字符 + CRC-16）与 `lv1:` 邀请码编解码 |
| `security/mod.rs` | `CertMode`（`Ephemeral` / `PersistentDevice`）、`rcgen` + `rustls` TLS 1.3 服务端/客户端配置与 `PinnedFingerprintVerifier`（256-bit SHA-256 指纹固定） |
| `storage/mod.rs` | `ChannelMode`、`CertModeSetting`、`AppSettings`、`StorageBackend` trait、`JsonFileStorage`（原子写入 `temp + rename` 与监控 JSONL 追加） |
| `storage/{avatar,friends,sounds}.rs` | 头像、好友资料与提示音的校验和存储 |
| `desktop/audio_capture/{mod,targets,wasapi}.rs` | 捕获线程管理、窗口进程树枚举与 WASAPI 采集 |
| `desktop/mod.rs` | 全局静音快捷键管理器（`ShortcutManager`），注册失败时自动回滚至旧快捷键；非移动端 `cfg` 隔离 |
| `room/mod.rs` | `RoomManager` 门面，管理 Host/Client 生命周期、Session 代次与外部事件转发 |
| `room/protocol.rs` | 协议常量（`PROTOCOL_VERSION=1`、`CAPABILITIES`、`MAX_ROOM_MEMBERS=10`、`AUTH_TIMEOUT=5s`、`MAX_WS_MESSAGE_BYTES=128KiB`）、`SignalEnvelope`、事件数据结构与 `emit_*` 辅助函数 |
| `room/{chat_files,chat_transfer}.rs` | 房主内存附件缓存、分片校验、逐片确认上传与按需单播下载 |
| `room/auth.rs` | `RoomAuthenticator`（纯内存 16B `OsRng` 盐 + Argon2id、`spawn_blocking`、`Semaphore(2)` 并发保护）与 `IpRateLimiter`（2 次免费后 `2s→4s→8s→16s→32s→60s` 退避） |
| `room/host/{mod,lifecycle,handshake,session,snapshot,outbox}.rs` | WSS 服务端、`HostRuntime`、5 步严格握手顺序（子网准入 → 限流 → `channel_id` → Argon2id → `try_register_peer`）、`from` 权威覆写、5s/15s 心跳巡检、`mesh_health` 孤岛检测 |
| `room/client/{mod,handshake,session}.rs` | WSS 客户端握手（`auth_hello` -> `auth_ok` / `auth_err`）、`rtc_signal` / `profile_update` / `voice_state` / `mesh_health` 转发与心跳 |

### 前端 (`src/`)
| 路径 | 核心职责 |
| --- | --- |
| `App.tsx`, `index.css` | 应用根组件与 Tailwind v4 `@theme` 主题变量 |
| `session/types.ts` | 前后端共享数据结构（`AppSettings`、`RoomStateSnapshot`、`PeerSummary`、`VoiceStatsSnapshot` 等） |
| `session/useSession.ts` | 会话状态机、Tauri IPC 调用与事件订阅（`room://state`、`room://log`、`network://status`、`room://network-alert`） |
| `session/errorTranslator.ts` | 错误码中文翻译（`subnet_denied`、`rate_limited`、`invalid_password`、`room_full`、`auth_timeout`、`server_busy` 等）与建议提示 |
| `settings/useSettings.ts` | 设置读写、全局快捷键绑定回滚反馈、设备枚举 |
| `voice/webrtc.ts` | 向后兼容门面导出 |
| `voice/audioPipeline.ts` | `InputAudioPipeline`（增益/波形采样）、3A 约束构建、`mungeOpusLowLatencySdp` |
| `voice/peerSession.ts` | 单对端 `PeerSession`（Perfect Negotiation、Pair-local 代次、Trickle ICE 缓冲、Opus 单次 Munge、`playoutDelayHint`、`setSinkId`、输出暂停/恢复） |
| `voice/voiceEngine.ts` | 多人全互联 Mesh 管理器（`Map<peerId, PeerSession>`）、`replaceTrack` 热切换、拔麦/拔输出设备保护、聚合波形与 `getStats()` |
| `voice/{voiceDevices,voicePlayback,sharePlayback,outputRoute}.ts` | 设备热切换、人声及共享音轨的独立播放和输出路由 |
| `voice/{peerStats,voiceStats}.ts` | 单对端与 Mesh 汇总统计 |
| `voice/mediaPath.ts` | 纯函数 `evaluateMediaPath` 五态媒体路径判定（`idle` / `connecting` / `verified_radmin` / `unverified` / `network_changed`） |
| `voice/useVoice.ts` | React 语音 Hook，串联 `VoiceEngine`、设备热插拔弹窗状态与统计轮询 |
| `ui/{RincoApp.tsx,useAppAudio.ts,useLocalChannels.ts}` | 顶层路由、音频装配、本地频道持久化与导航 |
| `ui/layout/{Sidebar,AppBanners}.tsx`、`ui/modals/AppModals.tsx` | 侧栏、全局告警与弹窗编排 |
| `ui/home/`、`ui/friends/` | 快速通话、固定频道工作台、休眠频道和好友页 |
| `session/{chatMentions,chatAttachments}.ts` | 聊天提及匹配、附件预检与房间级传输队列 |
| `ui/ContextMenu.tsx` | 桌面右键菜单、键盘导航与原生文本编辑菜单放行 |
| `ui/modals/CloseConfirmModal.tsx` | 桌面退出或隐藏到托盘的确认与选择记忆 |
| `ui/room/ChatAttachmentView.tsx` | 附件按需加载、图片灯箱、下载和 Blob URL 回收 |
| `ui/room/{VoiceRoomView,VoiceRoomHeader,MemberCard,VoiceDock,AudioSharePanel}.tsx` | 通话页、顶栏、成员卡片、设备及音频共享控件 |
| `ui/modals/Settings*Tab.tsx`、`ui/diagnostics/{DiagnosticsView,DiagnosticsInspector}.tsx` | 音频、外观及网络设置，诊断与成员报告 |

---

## 3. 六条不可违背的工程红线

1. **锁纪律（严禁持锁跨越异步或重计算）**：严禁在持有 `Mutex` / `RwLock` 期间执行网络 I/O、磁盘 I/O、Argon2id 哈希或 `.await`；CPU 密集型密码学操作必须放入 `tokio::task::spawn_blocking`。
2. **传输与媒体安全底线**：严禁关闭 TLS 1.3 证书指纹固定校验（`PinnedFingerprintVerifier`），严禁启用 `--disable-web-security`，严禁截断 256-bit SHA-256 指纹；V1 阶段必须保持 `iceServers: []`，禁止引入公网 STUN/TURN。
3. **保护三大 V2 架构伏笔**：不得破坏 `CertMode`（`Ephemeral` / `PersistentDevice`）、统一 `SignalEnvelope` + `capabilities`（以及 `channel_id` / `host_instance_id` 分离）、`StorageBackend` trait。
4. **多人 Mesh 成员隔离铁律**：单个成员的加入、离开、改名（`profile_update`）、静音/耳聋同步（`voice_state`）、单人音量调节、房间人数上限调整（`max_members`）或 3A 约束切换，**绝不可**销毁或重建其他健康 `PeerSession`。
5. **跨平台隔离纪律**：`room/`、`security/`、`storage/` 核心模块严禁直接引入 Windows 专用 API（如 `ipconfig`）；平台差异必须通过 `#[cfg(...)]` 隔离在 `network/` 与 `desktop/` 模块内。
6. **密码与隐私零落盘/零泄露**：房间密码、随机盐与 Argon2id 派生哈希**仅存内存**，严禁写入 `settings.json`、`recent_rooms.json`、邀请码或任何日志/报错；任何鉴权或子网拒绝错误（`auth_err`）绝不可返回房间成员列表或 `room_state`。

---

## 4. 代码规范与增量交付纪律

- **UI 文案规范**：界面控件与页面保持**英文文案**（多语言 i18n 后续统一专项接入）；诊断层与 `errorTranslator.ts` / 后端提示可保留中文说明。
- **模块化约束**：保持单文件职责单一。新增或拆分的源码文件每个最多 500 行，新增独立能力优先拆分为清晰子模块与纯函数。
- **测试与构建门禁**：每次改动交付前必须实跑并如实汇报以下校验结果：
  1. `npm test`（Node 原生 TS 测试运行器；注意 `src/voice/` 内部相对导入需保留 `.ts` 后缀以兼容 `node --test` 与 `tsc`）
  2. `npm run build`（`tsc && vite build`）
  3. `cargo test --offline --manifest-path "src-tauri/Cargo.toml"`（Windows 下若沙箱无 MSVC `link.exe` 权限需在沙箱外执行）
  4. 涉及发版或打包验证时加跑 `npm run tauri build`

---

## 5. 契约与规划参考指针

- 修改信令消息、错误码、邀请码格式、`AppSettings` 字段、IPC 命令或音频引擎行为前，**必须先阅读** [`docs/DECISIONS.md`](docs/DECISIONS.md) 第 5 节（阶段 1 契约冻结快照）。
- 查看阶段 2+ 待办规划与演进路线，请参考 [`_ref_plan/roadmap_backlog.md`](_ref_plan/roadmap_backlog.md) 与 [`docs/PROGRESS.md`](docs/PROGRESS.md)。
