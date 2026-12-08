# LAN Voice 动态待办与后续阶段执行台账 (Roadmap & Backlog)

> **文档定位**：本文件与主方案 [lan_voice.md](./lan_voice.md) 配套使用，集中记录实测暴露的问题、新增用户需求、架构微调以及各阶段待处理事项。  
> **维护规则（必读）**：**后续每一次会话启动前都应先阅读本文件**；每完成一个补丁、工作包、真机验收或新增需求决策后，必须同步更新本文件中的状态、验收证据与变更日志。

**最后更新日期**：2026-12-08  
**当前阶段**：阶段 4 — **`v1.0.0` 正式发布包与全量文档封板验收通过**（WP-4A 完成：`Rinco_1.0.0_x64-setup.exe` 4.28 MiB + `docs/USER_GUIDE.md` + `README.md` + 216 项常规测试 & WASAPI 硬件自测全绿；考前暂告一段落，十二月下旬复工接续干净 PC 冒烟与 V1.5 模式 A 去 Radmin 化穿透）

---

## 一、当前项目基线与实测状态总览

| 里程碑 / 补丁 | 状态 | 核心进展与实测边界 |
| :--- | :---: | :--- |
| **0.0 ~ 0.4 工程骨架与初版 Release** | `[x]` | Tauri v2 + Rust + React/TS 工程完成；三大架构伏笔（双证书模式、WSS 统一信封、`StorageBackend`）就位；可产出 NSIS 安装包与绿色 `lan-voice.exe`。 |
| **补丁 0.5.1（WebRTC 竞态热修）** | `[x]` | 修复 `connectPeer` 并发重入、Pre-PC 信令暂存回放、串行信令队列与 Early ICE 有界缓冲，消除双机 Impolite Offer 死锁。 |
| **补丁 0.5.2（音量与低延迟初版）** | `[x]` | 增加输入 0–200% / 输出 0–100% 音量调节、`playoutDelayHint = 0.02s`、离房清理死连接与初版 ICE Restart。 |
| **0.5 双机 30 分钟 Radmin 通话实测** | `[x]` | **2 人真机验收全部达标**：已跑通 2 人跨物理网络 30 分钟连续通话；实测确认无共同 Radmin VPN 绝无法通话；音量 200%、双波形图、日志开关/清除均正常。仅待 WP-0.5C 文档归档即可正式封存阶段 0。 |
| **补丁 0.5.3（阶段 0 收口补丁）** | `[x]` | **实机复测通过**：输入/输出 200% 音量、双振幅-时间波图、日志开关与清除均正常。实测同时暴露 2 个预期内的阶段 0 边界问题（3 人加入时 1v1 单 `pc` 串台、关闭 Radmin 缺少心跳超时与网卡掉线提示），均已转入阶段 1 第一棒（WP-1A）根治。 |

---

## 二、当前立即处理：补丁 0.5.3（阶段 0 收口前）

本补丁严格聚焦 **P0 Bug 修复 + 音频排障可观测性 + 自然语言报错**，不改动 Rust WSS 协议结构：

- [x] **P0 修复 ICE Restart 报错 (#5)**：移除 `restartIce()` 中 `pc.restartIce()` 与手动 `createOffer({ iceRestart: true })` 同时调用导致的双发 Offer 缺陷；在 `processSignal()` 中补齐 `answer` 状态守卫（非 `have-local-offer` 状态下安全忽略重复/过期 answer，消除 `InvalidStateError: Called in wrong state: stable`）。
- [x] **ICE Restart 状态反馈 (#6)**：追踪 `idle / restarting / succeeded / failed` 状态并在 UI 明确提示重连中、重连成功或重连失败原因。
- [x] **输出音量提至 200% + 双实时振幅-时间波图 (#1, #7)**：
  - `AppSettings.output_volume` 上限提至 `2.0`（0%–200%）；
  - 远端输出改经 Web Audio `GainNode`（注意挂载静音隐藏 `<audio muted autoplay>` 驱动解码，规避 Chromium WebRTC 远端流进 Web Audio 无声陷阱）再输出到 `remoteAudio` 以保留 `setSinkId` 兼容；
  - 新增**本地麦克风输入**与**远端语音输出**两路**「振幅-时间」滚动波形图**（基于 `AnalyserNode` + `<canvas>` 环形缓冲，保留最近约 5–6 秒历史振幅曲线，窗口隐藏时暂停绘制以零化游戏 CPU 开销），消除“短暂无声时分不清是网络问题还是对方没出声”的盲区。
- [x] **入房默认开麦可配置开关 (#2)**：`AppSettings` 新增 `default_unmuted_on_join: bool`（默认 `true`），满足熟人开黑零摩擦体验；设备异常/离房仍保持安全静音处理。
- [x] **独立网络断连报错横幅 (#4)**：当 WSS 意外断连、系统触发 `offline`、或 ICE `disconnected/failed` 导致无法通话时，顶部显示独立高对比度「网络断连无法通话」警示条与一键重连入口。
- [x] **自然语言报错翻译层 (#11)**：新建 `src/session/errorTranslator.ts`，将底层技术报错映射为通俗中文提示 + 排查建议（同时保留原始技术详情供排障）。
- [x] **日志控制 (#9, #10)**：日志面板新增「记录日志：开启/暂停」开关与「清除日志」按钮。
- [x] **补丁 0.5.3 真机快速复测**：已实机验证输入/输出音量调节与双振幅-时间波图正常、日志开关与清除正常、错误邀请码/篡改校验拒绝正常、脱离 Radmin 网络无法语音；同时发现「非预期网络下输入正确邀请码仍能建 WSS 进房（无语音）」，需在日志核查 `remote_addr` 来源 IP 并在阶段 1 补齐子网准入校验 + 密码鉴权；3 人串台与关闭 Radmin 无提示已转入 WP-1A。
- [x] **阶段 0 正式结项归档（WP-0.5C）**：已完成 `docs/TESTING.md`、`docs/PROGRESS.md`、`docs/DECISIONS.md` 归档，阶段 0 正式封存。

---

## 三、阶段 1：基础语音闭环（按实战痛点重排为 4 个小步工作包）

> **重排说明（2026-12-06）**：由于已有 3 人真机联测条件，且实测最痛点为「第 3 人加入后单连接串台失声」与「关闭 Radmin 无断网提示」，将**多人 Mesh + 断网心跳超时**提升为阶段 1 第一棒（WP-1A），先打通 3–10 人稳定通话，再依次补齐昵称/紧凑码、密码安全与正式三页面 UI。

### WP-1A（第 1 棒 — 已开发，3 人同网全连通待终验）：多人 WebRTC Mesh + 断网/Radmin 掉线精准告警
- [x] **多人 WebRTC Mesh 引擎重构（根治 3 人加入 B/C 失声问题 #5）**：
  - 已完成 `VoiceEngine` 从单路 `pc` 重构为 `Map<peerId, PeerSession>` 全互联 Mesh，并实测验证 A 同时与 B、C 两条独立 WebRTC 通道正常双向交流（不串台、不互毁）；
  - Rust 端已完成确定性 `peers` 排序、`rtc_signal.from` 服务端强制覆盖与 10 人原子上限检查。
- [x] **关闭 Radmin / 断网精准检测与弹窗提示（根治现象 #3）**：
  - 已完成 Rust 5 秒心跳 + 15 秒无 `pong` 超时主动判离线、3 秒监听网卡/Radmin 在线状态监测与前端醒目警示横幅。
- [x] **弱化晦涩的手动 ICE Restart（采纳用户反馈 #2）**：已降级为后台静默自愈，手动入口收进诊断区。
- [ ] **WP-1A 真机终验**：让 B 与 C 加入**同一个 Radmin VPN 网络**，确认 A↔B、A↔C、B↔C 三方两两全连通；验证任意一人关闭 Radmin 后 3–15 秒内弹出断网提示，以及 B 离房重连不影响 A↔C。

### WP-1B（第 2 棒 — 已开发完成）：昵称系统 + `lv2:` 紧凑邀请码 + 自定义房间人数上限 + 单成员独立音量
- [x] **房主自定义/动态更改房间最大人数（新增需求）**：已落地 `max_room_members`（2–10 人）、`cmd_set_max_members`（不低于当前人数、绝不踢出已在房成员）及 `room_state` 广播。
- [x] **用户昵称系统（解决分不清谁是谁）**：已落地持久化 `nickname`、`profile_update` 房内随时改名及全员广播。
- [x] **`lv2:` 紧凑二进制邀请码编解码器（解决 246 字符过长问题）**：已落地 49 字节紧凑二进制 + CRC16（总长 70 字符，完整保留 256-bit 指纹，向下兼容 `lv1:`）。
- [x] **单成员独立音量与听筒静音**：已落地每成员独立 `peerVolume`（0%–200%）、听筒静音（Deafen）及 `voice_state` 同步。
- [x] **非全连通 Mesh 局部孤岛提醒**：已落地 `mesh_health` 上报与房主侧聚合警示条。

### WP-1C（第 3 棒 — 拆分 3 步小步推进，打包全部 `/code-review` 缺陷修复）：安全准入、模块拆分与网络边界加固

#### WP-1C.1（第 1 步 — 已验收通过）：`room/` 模块拆分 + Code Review 全部 Blocker/Warning 清零（零新协议功能）
- [x] **拆分 `src-tauri/src/room/`**（原 1,748 行单文件）：已拆分为 `mod.rs`（241 行）、`protocol.rs`（158 行）、`host.rs`（1,046 行，含 171 行单测）、`client.rs`（581 行，含 66 行单测），职责边界清晰。
- [x] **修复 B1（服务端权威 ID）**：房主服务端统一签发唯一 `member_session_id`（`peer-xxxx`），无视客户端自报 `peer_id`；同一连接禁止重复 `hello` 防止覆盖/幽灵成员。
- [x] **修复 B2（同步等待握手响应）**：`perform_client_handshake` 在发出 `hello` 后带 6 秒超时同步等待房主首帧响应（`hello` 或 `auth_err`），被拒时直接返回 `Err`，绝不闪进房间或污染 `recent_rooms`。
- [x] **修复 B3（解耦 Mesh 协商代次）**：`PeerSession` 改用 `localGen = 1` + `lastAcceptedRemoteGen` pair-local 追踪，补齐回归单测并通过。
- [x] **修复 B4 + W2 + W3 + W4**：
  - 房主状态收拢至单一原子锁 `RwLock<HostState>`（无持锁跨异步 I/O），accept 路径每次 `tasks.retain(|h| !h.is_finished())` 消除 `JoinHandle` 泄漏，补齐并发上限单测；
  - `PeerRuntime` 四路后台任务均订阅 `shutdown_tx` 统一退出；
  - `list_ipv4_adapters()` 巡检在 Host 与 Client 两侧均已移至 `tokio::task::spawn_blocking`；
  - `useVoice.ts` 用 `inputDeviceIdRef` 解耦拓扑 `useEffect`，切房间清空 `peerVolumes`。
- **检查验证记录**：`npm test` 6/6 通过、`cargo test --offline` 13/13 通过、`npm run build` 通过；发现 2 个极细微 Nit（未认证前应拦截 `ping`/`pong` 防修改 `last_rtt_ms`、`client.rs` `write_task` 报错退出时顺手发 `shutdown_tx`），已顺延至 WP-1C.2 一并封口。

#### WP-1C.2（第 2 步 — 已验收通过）：Argon2id 房间密码、防爆破限流、协议护栏与日志脱敏
- [x] **新增 `src-tauri/src/room/auth.rs`（270 行）**：引入纯 Rust `argon2 = "0.5"` + `rand_core = "0.6"`，建房生成 16B 随机盐、`spawn_blocking` 派生 32B 内存哈希、常量时间比对；`Semaphore(2)` 并发闸门（1.5s 超时返 `server_busy`）；单来源 IP 指数退避限流（第 3 次起 2s→60s，登录成功清零、自动清理过期项）。
- [x] **升级 `auth_hello` / `auth_ok` / `auth_err` 鉴权与连接护栏**：严格按「限流 → `channel_id` → Argon2id → 原子人数上限」顺序校验，失败绝不泄露成员列表；未认证连接 **5 秒超时**自动断开且认证前拦截一切非握手消息（封死 WP-1C.1 Nit #1）；服务端/客户端统一配置 **128 KiB** WS 消息与帧上限；`client.rs` `write_task` 写失败联动 `shutdown_tx`（封死 WP-1C.1 Nit #2）；常规日志与 JSON 解析错误路径严格脱敏（W5 清零）。
- [x] **前端密码输入与人话错误映射**：`cmd_start_host` / `cmd_join_room` 仅内存透传 `password` 不落盘；`DebugPage.tsx` 补齐建房/入房密码框（支持显示/隐藏）；`errorTranslator.ts` 新增 5 类鉴权/限流/满员/超时/繁忙中文映射并更新 `lv2: / lv1:` 文案。
- **检查验证记录**：`npm test` 6/6 通过、`npm run build` 通过、`cargo test --offline` **21/21 通过**（新增 8 个密码/限流/并发/超时/超长包/未认证拦截测试）。

#### WP-1C.3（第 3 步 — 已验收通过）：Host 来源 IP 子网准入校验 + 跨平台隔离收口
- [x] **Host 来源 IP 子网准入校验（默认开启）**：`network/mod.rs` 准确提取 IPv4 `prefix_len` 并实现 `normalize_ipv4` + `is_same_ipv4_subnet`；`AppSettings` 持久化 `strict_subnet_only`（默认 `true`，兼容旧配置）；`host.rs` 在鉴权第 0 步校验同子网（排除 loopback 自测），异网直接返回 `auth_err(code="subnet_denied")` 并记录来源 IP 与期望 CIDR，绝不泄露成员列表；`errorTranslator.ts` 补齐中文提示。
- [x] **跨平台代码隔离伏笔**：`Cargo.toml` 已将 `ipconfig` 移至 `cfg(windows)`、`tauri-plugin-global-shortcut` 移至 `cfg(not(any(android, ios)))`；`network/mod.rs`、`desktop/mod.rs`、`lib.rs` 均完成条件编译封装；核查 `room/`、`security/`、`storage/` 对 Windows 专用 API 零直接引用。
- **检查验证记录**：`npm test` 6/6 通过、`npm run build` 通过、`cargo test --offline` **24/24 通过**（新增 3 个子网判定与准入拦截测试）。

### WP-1D（第 4 棒 — 拆分为 WP-1D.1 内核与 WP-1D.2 正式 UI 接入）：`webrtc.ts` 拆分、低延迟调优、设备保护与 Stitch UI 底座接入
- **WP-1D.1（音频内核瘦身与保护 — 已验收通过）**：
  - [x] 已将千行 `src/voice/webrtc.ts` 拆分为 `audioPipeline.ts`（242 行）、`peerSession.ts`（554 行）、`voiceEngine.ts`（516 行）、`mediaPath.ts`（98 行）及 13 行门面 `webrtc.ts`；
  - [x] 已落地 Opus 低延迟 SDP 调优（`mungeOpusLowLatencySdp`）、可调 `playout_delay_ms`（0–200ms 默认 20ms）、3A（AEC/NS/AGC）独立开关并持久化至 `AppSettings`（向下兼容旧配置，3A 变更平滑 `replaceTrack` 不重建连接）；
  - [x] 已落地麦克风拔出自动锁定静音（`inputDeviceLost`）、输出设备拔出暂停播放防切外放（`outputDeviceLost` + `resolveOutputDeviceLoss`）、全局快捷键注册冲突自动回滚保留原键、媒体路径四态软警告计算（`evaluateMediaPath`）。
  - **检查验证记录**：`npm test` **10/10 通过**、`npm run build` 通过、`cargo test --offline` **25/25 通过**。
- **WP-1D.2（接入 `_ref_ui/` 正式 UI 底座并按扩展架构重构 — 已验收通过）**：
  - [x] 已接入 4 主题 CSS 变量系统（`midnight`/`paper`/`cyber`/`arcane`）、零依赖 SVG 图标与双模式布局，淘汰旧 `DebugPage.tsx`；按可扩展子目录拆分为 `layout/`、`home/`、`room/`（含独立 `VoiceDock.tsx`）、`diagnostics/`、`modals/`（含独立 `OutputDeviceLostModal.tsx`）；
  - [x] 全部 6 项审计缺口与 WP-1D.1 能力均已挂载：`networkStatus` + `navigator.onLine` 断网横幅及 `alertFingerprint` 自动重置、房内动态改人数（2–10 含奇数）、清除 `"Ringo"`/`24680`/`lv1:` 硬编码、密码显隐按钮、`evaluateMediaPath` 四态软警告徽标、`SettingsModal` 3A/Opus/Playout Delay 与快捷键回滚提示、`OutputDeviceLostModal` 防切外放弹窗。
  - **检查验证记录**：`npm test` **10/10 通过**、`npm run build` 通过、`cargo test --offline` **25/25 通过**，`"Ringo"|24680|DebugPage` 扫描 0 残留。

### 阶段 1 强制验收门槛
- 至少 **3–4 台独立电脑** 经 Radmin VPN 稳定完成 **1 小时实际游戏开黑**；
- 错误密码、非同子网与超上限人数被正确拒绝；
- 单人强退或断网重连不影响其余成员通话；
- 设备拔出不漏音、不自动切外放。

### 阶段 1 → 阶段 2 交接准备（Director + GPT 编码协作基建）
- [x] **Git 版本库初始化与封板 Tag**：已完成 `.gitignore`、Git 仓库初始化并推送阶段 1 基线与封板文档至 `Rinco`（`main`），并打上 `v0.2.0-stage1` 封板 Tag。
- [x] **代码模块化瘦身**：已完成 `room/mod.rs` 拆分为 `protocol.rs / auth.rs / host.rs / client.rs`、`webrtc.ts` 拆分为 `audioPipeline.ts / peerSession.ts / voiceEngine.ts / mediaPath.ts`，前端拆分为 `layout/home/room/diagnostics/modals` 独立目录与小组件，大幅提升后续 GPT 编码准确率。
- [x] **编写项目宪章（`AGENTS.md`）**：已在根目录沉淀模块目录图、6 条不可违背工程红线、三大 V2 架构伏笔保护、UI/模块化规范与交付门禁命令，供后续 GPT Coder 开工加载。
- [x] **冻结阶段 1 契约快照（`docs/DECISIONS.md`）**：已在第 5 节固化全部 WSS 信令协议与错误码、`lv2:` 49 字节格式、15 个 Tauri IPC 命令与 6 个事件、16 个 `AppSettings` 字段及 `evaluateMediaPath` 五态契约，并同步归档 `docs/PROGRESS.md` 与 `docs/TESTING.md`。

---

## 四、阶段 2：房主交接、桌面体验与反馈闭环

- [x] **主动「交接并重连」（WP-2A.2 已验收通过）**：已完成 `handover_req` / `handover_ready` / `handover_reject` / `handover_invite`（及防脑裂激活回执）完整流程；独立拆分为 `room/handover.rs`、`useHandover.ts`、`HandoverModal.tsx`；严格验证新 256-bit TLS 指纹、密码零广播、目标拒绝/15s 超时/绑定失败无损保留原房间通话。
- [x] **房主异常离线保活与弱网两级自愈（WP-2A.1 已验收通过）**：WSS 断连或 15s 心跳超时后保持 `active=true`、`signaling_reconnecting=true`，**绝不销毁仍在正常通话的成员间 WebRTC 会话**；后台按 `2s→4s→8s→15s` 严格验 256-bit 指纹自动重连（网卡恢复/手动重试可立即唤醒，致命鉴权拒绝自动熔断）；前端落地 WebRTC 两级自愈（ICE `disconnected` 4s 主动重启 + 连续失败仅原地重建故障 `PeerSession`、严格不波及健康对端）。
- [x] **系统托盘与桌面生命周期（WP-2B 已验收通过）**：已完成 `desktop/tray.rs`（左键恢复窗口、托盘菜单同步静音与入房态、可配置关闭最小化到托盘 `minimize_to_tray_on_close`）与 `desktop/power.rs`（Windows 隐藏消息窗口监听锁屏 `WTS_SESSION_LOCK` 与休眠 `PBT_APMSUSPEND`，触发 `desktop://force-mute` 仅静音绝不自动开麦，`auto_mute_on_lock` 可配置）。
- [x] **持久化设备证书一键重连（WP-2C 已验收通过）**：`RecentRoom` 扩展向下兼容 `trusted_fingerprints`（每频道最多 8 个去重 256-bit 指纹）与 `remove_recent_room`，支持 Quick Call `Trusted` 标记、一键重连与移除；全程保持 TLS 1.3 256-bit 指纹固定校验，指纹变更时给出明确重新索取邀请码提示。
- [x] **成员一键反馈问题给房主（WP-2C 已验收通过）**：新增 `room/report.rs`、`useMemberReports.ts`、`ReportIssueModal.tsx`，实现已认证 `member_report` 消息（房主权威覆写发送者、进程密钥防密码泄露 + 路径/SDP 清洗、160 字截断、指标范围钳位、每成员 15s 防刷屏冷却），房主端顶栏实时提醒并在 Diagnostics 新增 `Reports (N)` 查看页。

---

## 五、阶段 3：多人容量与性能压测（重点验证多人承载）

- [x] **WP-3A（合成音频压测模式 + 单机/双机多开自动化工具链 — 已验收通过）**：
  - 新增 `src-tauri/src/stress.rs`（`RINCO_DATA_DIR` / `RINCO_STRESS_*` 环境变量隔离、密码一次性交付与 `Debug` 脱敏、`disable_tray` 跳过托盘安装）；
  - 新增 `src/voice/syntheticAudio.ts`（Web Audio 载波 + 3 Hz 调制连续音轨避免 Opus DTX 空载，完整复用 `InputAudioPipeline` 与 `replaceTrack`）、`src/session/useStressConfig.ts` 与 `STRESS MODE (Synthetic Audio)` 徽标；
  - 新增 `scripts/stress-launch.ps1`（独立 `RINCO_DATA_DIR` + `WEBVIEW2_USER_DATA_FOLDER` + `--autoplay-policy=no-user-gesture-required` + `CloseMainWindow` / `taskkill /T /F` 进程树清理）与 `scripts/stress-summary.mjs`（自动解析 `data/monitors/*.jsonl` 汇总 RTT 均值/P95、丢包增量、抖动与连通率）；
  - 验收结果：`npm test` 46/46、`npm run build`、`cargo test --offline` 50/50（共 **96 项**）全绿，并已生成 `src-tauri/target/release/lan-voice.exe`。
- [x] **WP-3B（房主交接实测缺陷定点热修 — 已验收通过）**：修复交接后新房主昵称丢回 `房主-xxxx`、迁移后丢失静音/耳聋同步、交接成功后误弹黄色 `Signaling reconnecting...`、多人迁移单对端卡 `new` 无初始 8s 超时自愈、交接失败提示条醒目化，以及根治「转移房主选择 Leave room 退出房间」后旧 `RoomManager.session` 未清空及前后端快照竞态问题；`npm test` 53/53、`npm run build`、Rust 43 单元 + 集成回归全过（共 **105 项**测试基线），并已重编 `lan-voice.exe`。
- [x] **WP-3C（v1.0.0 前高频体验与交互打磨包 — 已验收通过）**：
  - **说话时头像发光（Speaking Indicator）**：复用现有本地/远端 `AnalyserNode` 每 90ms 采样（阈值 `0.06`、约 200ms 回落、静音即熄、后台隐藏暂停采样），零额外采集开销；
  - **进场/离场音效（内置 + 本地存储）**：内置 Web Audio 提示音（`self_join` / `peer_join` / `peer_leave`，首次全量名单不连播，耳聋/压测/关开关静默），支持 ≤ 2 MiB PCM WAV / MP3 自定义音效原子持久化存储、试听与恢复默认；
  - **频道删除**：休眠频道支持二次确认删除，同步清理 `localStorage` 与后端最近房间并自动返回 Quick Call，活跃房间严格保护；
  - **诊断页一键速返房间**：通话期间顶栏显示 `Back to Voice Room`，临时房与持久化频道均可直返；
  - **多虚拟网卡识别泛化 + 冷开机测试修复**：覆盖 Radmin / Tailscale / ZeroTier / EasyTier / WireGuard / Wintun 且优先排序，同时修复 `audit_repro` 冷开机 `Instant` 下溢；`npm test` 58/58、`npm run build`、`cargo test --offline` 55/55（共 **113 项**）全绿。
- [x] **WP-3D（中英文多语言切换 i18n — 已验收通过）**：落地零依赖强类型 `en` / `zh-CN` 字典层（`src/i18n/`），覆盖全部正式页面、弹窗、按钮、托盘与错误提示；支持侧栏 `中文 / EN` 一键热切换与 Settings 语言持久化（旧配置默认 `en`，`zh` / `zh-cn` 归一 `zh-CN`），通话中热切换绝不重建连接；`npm test` 60/60、`npm run build`、`cargo test --offline` 56/56（共 **116 项**）全绿。
- [x] **WP-3E（彻底改名 Rinco + 零服务器设备指纹好友系统 — 已全部验收通过）**：
  - [x] **WP-3E.1（后端改名 + Optional mTLS + 好友存储、签名名片码与信令协议 — 已验收通过）**：`Cargo.toml` / `package.json` 统一更名 `rinco` / `rinco_lib` / `rinco.exe`（保留 `com.rinco.app`）；`security/mod.rs` 实现 TLS 1.3 `OptionalClientCertVerifier`（关闭 TLS 1.3 session tickets 确保每次连接实时验私钥）；落地 `storage/friends.rs`（`friends.json` 原子持久化）、`room/friends.rs`（带 ECDSA 签名的 `rncf:` 名片码防篡改）、`room/friend_signaling.rs`（房主权威覆写 + 120s 有效期 + 3s 冷却）与 `allow_friends_password_bypass` 实时免密校验；8 个新 IPC 就位，`npm test` 60/60、`npm run build`、`cargo test --offline` 62/62（共 **122 项**）全绿，产出 `rinco.exe`。
  - [x] **WP-3E.2（前端好友页面、房内双向添加、专属音量自动记忆、房主免密开关与双语接入 — 已验收通过）**：新增 `useFriends.ts`、`useFriendRequests.ts`、`FriendsView.tsx` 与 `friends.test.ts`，支持复制/添加 `rncf:` 名片、备注编辑、0%–200% 专属音量自动套用与 300ms 防抖持久化（含 revision 防回跳）、房内 `Friend` 徽标与双向请求提示条、房主免密开关实时同步及全量中英文词条；`npm test` 65/65、`npm run build`、`cargo test --offline` 62/62（共 **127 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3F（实机 Bug 定点热修 — 已验收通过）**：修复进场音效被进房 `useEffect` 掐断、`setSinkId` 失败回退默认输出与 0.28 峰值增益、MP3/WAV 真实文件校验与显式上传按钮；修复休眠频道复用合法 `ch_<16 hex>` 消除幽灵频道并随 `room_state` 与交接同步 `channel_name`；压测 Bot 手动重连保留昵称；多人房房主点 Leave 弹出「转交房主 / 直接离开 / 取消」保护确认；休眠页窄窗截断与滚动适配；`npm test` 69/69、`npm run build`、`cargo test --offline` 64/64（共 **133 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3G（房内实时文字聊天 + Unicode Emoji 表情面板 — 已验收通过）**：新增 `room/chat.rs`（`room_chat_v1`、500 Unicode 字符校验、每成员 5s/5 条滑动窗口限流、房主权威身份覆写、聊天正文零落盘零日志）、`useRoomChat.ts`（200 条 FIFO + 未读角标 + 离房/换房清空）、`ChatPanel.tsx`（含中文输入法 `isComposing`/`keyCode !== 229` 防误发、好友备注显示）与 `EmojiPicker.tsx`（48 个零依赖 Unicode 表情）；`npm test` 70/70、`npm run build`、`cargo test --offline` 66/66（共 **136 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3H（频道整理与分离、语言下拉收口及自定义头像上传同步 — 已验收通过）**：快速通话限定临时房并拦截错贴频道码、侧栏新增按频道名/ID 搜索与双标签「创建/加入频道」弹窗、语言切换统一收口至 Settings 下拉框；新增 `storage/avatar.rs`（≤48 KiB PNG/JPEG/WebP 魔数校验 + 双槽位原子写 + 损坏自愈）、`room/avatar.rs`（`room_state` 仅带 64 位 SHA-256 哈希、按需单播拉取、背压保护与限流、离房/换图清缓存）、`session/avatarCrop.ts`（`128×128` 居中裁剪压缩）、`AvatarImage.tsx` 与 `AvatarSettings.tsx`；`npm test` 75/75、`npm run build`、`cargo test --offline` 70/70（共 **145 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3I.1（固定频道一级工作台、侧栏展开与上下互换、ID+邀请码智能复制粘贴、交互式头像裁剪器 — 已验收通过）**：纯前端改造、零依赖新增。侧栏顶层并列「快速通话 / 固定频道 / 好友」，固定频道（默认展开）与好友（默认收起）支持独立箭头展开快捷列表与搜索，点击好友可定位高亮；新增 `ChannelsView.tsx` 与 `ChannelJoinForm.tsx` 淘汰 `CreateChannelModal.tsx`，实现频道 ID + 邀请码双校验、两行一键复制与整段粘贴自动拆分，休眠页同步锁定当前频道 ID；侧栏左上角改为用户真实头像（点击直达外观设置）+ 行内改名 + 主题/设置 + 网卡状态，左下角展示 Rinco 标识与 Live 徽标；新增 `AvatarCropModal.tsx` 支持 `1.0×–4.0×` 滚轮/按钮/滑块/键盘与拖拽无黑边圆形裁剪；`npm test` 80/80、`npm run build`、`cargo test --offline` 70/70（共 **150 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3I.2（频道外观与属性精修 — 已验收通过）**：去掉侧栏 `#` 与「休眠」副标题、四色延迟状态点（`channelDot.ts`：灰/绿 `<60ms`/黄 `60–149ms` 或重连中/红 `≥150ms` 或异常，悬浮显示状态与 RTT）；`channelName.ts` 实现 20 可见字素 Emoji 频道名安全截断（含防 Zalgo 标量上限）与内置 Emoji 选择器及标题旁一键复制；复用既有双槽位原子存储（按合法 `ch_<16 hex>` 严格隔离防路径穿越）与 `avatar_get`/`avatar_data` 按需哈希单播同步实现频道自定义头像（未设置不占空位，成员端缓存离房保留，清除即同步移除）；房主可切换 `show_member_count`（默认开启，随 `room_state` 与交接同步，关闭后仅隐藏普通成员视角人数）；`npm test` 83/83、`npm run build`、`cargo test --offline` 71/71（共 **154 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3J.1（共享音频房主权威仲裁 + WebRTC 独立高音质立体声 `share` 第二音轨底座 — 已验收通过）**：零新增依赖。Rust 新增 `room/audio_share.rs` 与 `audio_share_tests.rs`，接入 `audio_share_v1`、`allow_all`（默认开）、`max_concurrent`（默认 1）、单成员禁用、房主强停、离房清理与交接延续；前端改造 `audioPipeline.ts` 按 `m=audio` 分段独立 Munge（人声低延迟单声道 vs 共享轨 Opus 立体声 `maxaveragebitrate=128000`），`PeerSession` / `VoiceEngine` / `sharePlayback.ts` / `useAudioShare.ts` 实现零中断独立第二轨挂载与按共享者独立 0–200% 音量/静音/耳聋/拔设备保护；`npm test` 87/87、`npm run build`、`cargo test --offline` 73/73（共 **160 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3J.2（本地音频文件放歌播放器 + 共享音频控制栏 UI — 已验收通过）**：纯前端改造、零新增依赖。新增 `voice/localAudioPlayer.ts`、`voice/useLocalAudioPlayer.ts`、`ui/room/AudioSharePanel.tsx` 与 `voice/localAudioPlayer.test.ts`，落地多文件本地歌单、播放/暂停/进度条/切歌/移除与 `URL.revokeObjectURL` 清理、共享期间无缝切歌复用同一发送轨、远端恒定 1.0 增益与本机 0–200% 监听支路解耦（耳聋/拔设备仅静音监听），以及房间可折叠共享音频控制栏（按共享者逐行独立控音/静音 + 房主策略/并发上限/单成员禁允/强停）；`npm test` 90/90、`npm run build`、`cargo test --offline` 73/73（共 **163 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3J.3（Windows 原生 WASAPI 进程级单游戏/单软件捕获 — 已验收通过）**：严格 `#[cfg(target_os = "windows")]` 隔离在 `src-tauri/src/desktop/audio_capture.rs`，仅启用已有 `windows-sys 0.61` Win32 features（零新增依赖）；枚举可见窗口应用按同名进程树合并并排除 Rinco 自身、子进程与祖先进程（窗口标题仅本机展示，房间广播进程名保隐私）；WASAPI Process Loopback 按 48 kHz 立体声 20 ms（3,840 B）二进制 `Channel` 推送，前端 `appAudioCapture.ts` 通过 Pull-based `AudioWorklet` + 120 ms 有界 `StereoPcmRing` 注入独立 `share` 轨（零本机回放支路防回声），接入 `AudioSharePanel` 双标签页与切源/撤销/离房/交接自动清理；`npm test` 93/93、`npm run build`、`cargo test --offline` 76/76（+ 1 项 Windows 真实 WASAPI 硬件自测在 Build 26300 实跑通过，共 **169+ 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3J.4（WP-3J Code Review 缺陷全量清零与 `audio_capture` 拆分 — 已验收通过）**：修复 B1（`OpenProcess` `ERROR_ACCESS_DENIED` 权限降级兼容反作弊/管理员游戏 + 快照校验兼容托盘软件）、B2（WebRTC 多人并发 Glare transceiver 复用与 `m=audio >= 2` 接收/SDP 处理）、B3（COM 指针非空守卫）、W1（100ms WASAPI 缓冲防 15.6ms 时钟溢出）、W2（UWP `ApplicationFrameHost.exe` `CoreWindow` 子窗口反查）、W3（`Promise.allSettled` 单对端隔离）、W4（面板重开与托盘项保留）、N1–N3（`AudioWorklet` 声道守卫、消除重复 `cmd_stop_audio_share`、`audio_capture` 拆分为 `mod.rs` 141 行 / `targets.rs` 310 行 / `wasapi.rs` 313 行 / `wasapi_tests.rs` 98 行），并将 500 行单文件准则写入 `AGENTS.md`；`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（+ 1 项 Windows 真实 WASAPI 硬件测试实跑通过，共 **175 项**常规全绿），已更新 `rinco.exe`。
- [x] **WP-3K.1（Rust 后端 4 个超 500 行生产文件行为等价拆分 — 已验收通过）**：`src-tauri/src/` 全部 39 个非测试生产 `.rs` 文件 0 个超 500 行（`room/host/`、`room/client/`、`storage/`、`commands/`、`lib.rs` 125 行），51 个 IPC 签名与顺序 100% 保持，锁纪律与 5 步鉴权原样保留；`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（共 **175 项**）全绿。
- [x] **WP-3K.2（前端 6 个超 500 行生产文件行为等价拆分 + Vite 拆包优化 — 已验收通过）**：全仓 `src/`（78 个）与 `src-tauri/src/`（39 个）合计 117 个生产源码文件 **0 个超 500 行**（`RincoApp.tsx` 330 行、`voiceEngine.ts` 389 行、`peerSession.ts` 458 行、`SettingsModal.tsx` 139 行、`VoiceRoomView.tsx` 263 行、`DiagnosticsView.tsx` 360 行）；Vite 拆出 React vendor 块（222.40 kB + 入口 280.93 kB）消除 500 kB 告警；`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（共 **175 项**）全绿，已更新 `rinco.exe`。
- [x] **WP-3K.3 + WP-3K.4（Stage 3 深度实证复审与全量 12 项审查发现清零 — 已验收通过）**：修复 B1（`RoomManager` 改用单调代次可取消机制并统一协调 `accept_handover`，彻底消除跨 I/O 持锁与停房 20s 阻塞）、B2（`privacyMute` 空闲解锁与离房后正确复位）、B3（单人房与网卡离线路径详情横幅回退单行诊断）、W1（多人房 `evaluateMediaPath` 优先暴露 `unverified`）、W2（`PeerOutbox` 扩至 256 槽容纳 10 人 Trickle ICE 突发）、W3（`LocalChannelItem` 下沉至 `session/types.ts`，`useLocalChannels.ts` 迁至 `src/ui/` 消除倒置依赖）、W4（`HostState::remove_peer_locked` 统一清理 `friend_requests`）、W5（输出设备切换回滚与到达音轨重试最新 sink、`SharePlayback` 失败联动）、W6（补齐 4 项新增护栏回归测试）及 N1–N3（同步 `AGENTS.md`/`DECISIONS.md`、交接中返可重试 `server_busy`、输入密码复位无密码确认）；全仓 121 个生产文件（前端 81 + Rust 40）**0 个超过 500 行**，`npm test` 104/104、`npm run build`（最大块 282.69 kB）、`cargo test --offline` 89/89（共 **193 项**常规全绿），已更新 `rinco.exe`。
- [x] **WP-3L.1（实机反馈包 A — 已验收通过）**：悬浮警告/提示浮层（不挤压界面）、入场音效常驻 `AudioContext` + 40ms 唤醒缓冲 + 0.45s 清晰双音节提示音、交接弹窗加密提醒与防误开无密码确认 + `tests/friends.rs` 删好友/关开关免密回归、本地音频支持 `.mp4`/`.m4a`、三态窗口关闭询问（每次询问/直接关闭/最小化到托盘，默认询问且支持记住选择，旧配置升级默认询问）；`npm test` 107/107、`npm run build`（最大块 286.47 kB）、`cargo test --offline` 90/90（共 **197 项**常规全绿），全仓 120 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [x] **WP-3L.2（实机反馈包 B — 已验收通过）**：房内聊天 `@` 成员提及（补全/`@所有人`/高亮提醒与未读 `@` 强调，房主权威过滤去重并排除发送者）+ 加密 WSS 内存安全分片发送图片（≤4 MiB，魔数校验、可视区懒加载缩略图与灯箱预览）与文件（≤16 MiB，文件名清洗、点击按需拉取保存），采用独立附件队列与语音信令优先 `biased select`、逐片确认上传、64 MiB 在途+存储共享预算（最多 32 个 FIFO 淘汰）；`npm test` 110/110、`npm run build`（最大块 297.23 kB）、`cargo test --offline` 93/93（共 **203 项**常规全绿），全仓 125 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [x] **WP-3L.3（实机反馈包 C — 已验收通过）**：桌面级自定义右键菜单（通用单实例 `ContextMenu.tsx` + 视口防溢出翻转、键盘导航与全局默认右键屏蔽/输入区与选区放行；覆盖成员卡片静音恢复/重置音量/`@` 提及/好友/房主共享与交接预选、侧栏频道进入/复制/受保护删除、聊天消息复制/`@` 提及/保存附件）；纯前端零依赖，`npm test` 113/113、`npm run build`（最大块 305.33 kB）、`cargo test --offline` 93/93（共 **206 项**常规全绿），全仓 126 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [x] **WP-3L.4（WP-3L `/code-review` 全部 11 项收口修复 — 已验收通过）**：修复 B1（`ChatAttachmentView` 单调懒加载不因滚出视口关灯箱/吊销 URL、临时下载 Blob URL 放宽至 60s 并按 timer 清理）、B2（`file_worker` 4 槽队列 + `reserve().await` + 退出 abort、分片出错立即释放 `uploads` 避免 30s 锁死）、W1–W6（文本输入判定收窄排除滑块/复选框、剪贴板/菜单操作错误提示解耦、`cmd_confirm_close` `spawn_blocking` 写盘与退出容错、好友右键临时静音不覆盖磁盘音量、`chatAttachments.ts` 按真实字节分配帧、`soundEffects.ts` 重建已关闭上下文并共享缓存自定义音效解码）及 N1–N3；`npm test` 116/116、`npm run build`（最大块 306.47 kB）、`cargo test --offline` 94/94（共 **210 项**常规全绿），全仓 126 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [x] **WP-3M（UI 布局精修包 — 已验收通过）**：创建频道表情按钮移至名称输入框同行最右侧；语音房间顶部三栏收敛为单顶栏 + 房主「房间管理 ▾」下拉面板（`RoomManageMenu.tsx`，释放频道名空间，支持点外部/`Esc`/切房关闭）；共享音频（`IconMusic`）与聊天（`IconMessage`）移至底部栏与麦/听筒齐平为 4 颗纯图标圆钮，共享音频面板改在底部栏正上方就近展开；底部栏改紧凑两行一体化布局直接展示麦克风/扬声器下拉、增益/主音量滑块与刷新设备按钮（移除设备弹出浮窗）；纯前端零依赖，`npm test` 119/119、`npm run build`（最大块 307.29 kB）、Rust 94 项零回归（共 **213 项**常规全绿），全仓 127 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [x] **WP-3M.2（UI 色彩统一、共享面板横向紧凑布局与共享音频按需接入 + 第 3 波形图 — 已验收通过）**：底栏 4 颗圆钮激活统一蓝色、麦/扬声器关闭统一红色、检测不到设备才显黄色；共享音频文案改为「本地音频 / 程序音频」且面板两侧均改左右横排防向上撑高；新增「接入共享音频」总开关（默认不自动接入，静默防打扰），接入或本机共享时在波形行同行显示第 3 个「共享音频」实时波形图（新增只读 `ShareMeter`，本机发送支路无扬声器连接防回声）；纯前端零依赖，`npm test` 122/122、`npm run build`（最大块 311.11 kB）、Rust 94 项零回归（共 **216 项**常规全绿），全仓 128 个生产文件 0 个超 500 行，已更新 `rinco.exe`。
- [ ] **3–5 台真机（含低配机）实战游戏 1 小时压测**：监控 CPU、内存、游戏帧时间与网络抖动，彻底验证多路 UDP 语音流对游戏网络的影响（回应 #3 疑虑）。
- [ ] **10 客户端实验负载压测（无 10 台真机时的标准解法）**：
  - **双机 1+9 跨 Radmin 等价压测法**：电脑 A（被测机）仅运行 **1 个真实客户端**（同时可开游戏测帧率与 CPU/内存）；电脑 B（压力发生器）多开 **5–9 个启用“虚拟合成音频源（Web Audio `OscillatorNode`/预录音频，不抢占麦克风）”的压测客户端**，经 Radmin VPN 连入同一房间。由于 Mesh 拓扑下被测机 A 承担的是 $N-1$ 条真实并发 WebRTC 连接与 9 路并发混音，**电脑 A 的 CPU/内存/网络包速率负载与真实 10 人开黑几乎 100% 等价**；
  - **单机本地多开法**：无第二台电脑时，可在单机启动 6–10 个独立数据目录的压测客户端（形成最多 45 对连接）验证内存泄漏、信令锁竞争与信令广播延迟；
  - **弱网故障注入法**：使用 Windows 开源工具 `clumsy` 在 2 台电脑之间注入 50ms 延迟 / 20ms 抖动 / 2% 丢包 / 5 秒断网，低成本验证高丢包与自动 ICE Restart 恢复能力。
- [ ] **发布人数定标**：明确区分并记录「设计上限 10 人」「10 客户端实验负载」「已验证 $N$ 人真机实战」，将默认人数上限设为实测稳定值 $N$（提供手动开启 10 人实验模式开关）。

---

## 六、阶段 4：Windows 打包交付与 `v1.0.0` 封板

- [x] **WP-4A（`v1.0.0` 正式版本元数据、详尽用户使用指南、文档封板与 NSIS 安装包构建 — 已验收通过）**：统一升版 `1.0.0`，新增完整中文《Rinco 使用指南》（`docs/USER_GUIDE.md`）与根目录 `README.md`，封板归档 `docs/DECISIONS.md` / `docs/PROGRESS.md` / `docs/TESTING.md`，通过 216 项常规自动化测试 + 1 项 WASAPI 硬件自测及全仓 500 行上限扫描（`OVER=0`），正式产出 `Rinco_1.0.0_x64-setup.exe`（4.28 MiB，SHA-256 `c529950ad911178c803bec266a6f8ff4ff2948c5653803ed16489e31b0842007`）与 `rinco.exe`（17.40 MiB）。
- [ ] 在**无开发环境的干净 Windows 电脑**完成安装、建房、入房、选设备、静音开黑全链路回归冒烟测试（可留至十二月下旬考后或分给朋友实测补录）。
- [x] 代码基线打 `v1.0.0` 正式 Tag 并推送至 `origin`。

---

## 七、V1.0 封板后的中长期演进规划

### 方向 A：V1.5 去 Radmin 化网络穿透（模式 A：WebRTC 原生穿透 — **用户高优先级需求**）
- **定位与目标**：回应朋友连不上 Radmin 的真实痛点，在不依赖 Radmin VPN 等第三方虚拟组网的前提下，实现跨外网、跨 NAT 开箱即用；与现有**模式 0（直连 / 虚拟局域网零服务器模式）**并存，用户可按需切换。
- **过渡方案（V1.0 即可用）**：在 WP-3C 中泛化网卡识别支持 Tailscale / ZeroTier / EasyTier / WireGuard 等任意虚拟局域网，无需等公网中继即可替代 Radmin。
- **核心架构（模式 A）**：
  - **信令层抽象**：在 Rust `room` 模块抽离 `SignalingTransport` 接口，支持在「直连 WSS」与「轻量公网信令中继（仅转发加密/封装后的 WSS 信令信封，不触碰音频）」之间切换，上层密码、昵称、Mesh 与 UI 保持复用。
  - **媒体穿透层**：将前端 `RTCPeerConnection` 的 `iceServers` 升级为可配置项，支持注入 STUN（80% 场景 P2P UDP 直连，低延迟）及可选 TURN 中继（对称 NAT / 4G / 5G 校园网兜底）；保持与现有 WebView2 / WebRTC 音频管线 100% 契合。
  - **邀请码兼容**：扩展邀请码标志位或路由字段以区分直连模式与中继房间模式。
- **开发前提**：`v1.0.0` 封板、核心多人 Mesh 与 UI 稳定后启动，禁止在 V1.0 阶段与现有主线并行开发。

### 方向 B：V1.5 移动端迁移专项（黄金窗口：`v1.0.0` 封板后，先 Android 后 iOS）
- **网络前提说明**：Radmin VPN 无手机端；移动端跨外网联机将优先依托上述 **模式 A（轻量信令中继 + STUN/TURN）**，或支持同一物理 Wi-Fi 局域网 / 全平台虚拟组网（Tailscale / ZeroTier / EasyTier / WireGuard）。
- **角色定位**：手机端优先作为**成员（Peer）**，复用 90%+ Rust 核心（`security`、`room`、`storage`）。
- **Phase M1（Android 优先）**：
  - 用跨平台网卡枚举（如 `if-addrs`）替换 Windows 专用 `ipconfig`；
  - 接入 Android 原生 **Foreground Service（`microphone` 前台服务）** 解决切后台/息屏保活与蓝牙 SCO 路由；
  - 支持扫描桌面端 `lv2:` 二维码快速入房；Windows 本机直接编 `.apk` 分发。
- **Phase M2（iOS 跟进）**：
  - 待 Android 稳定且具备 macOS + Xcode + Apple 开发者账号（TestFlight）后启动；
  - 接入原生 `AVAudioSession`（`.playAndRecord` + Background Audio）及系统音频路由。

### 方向 C：V2 常驻秘密基地（长期频道 + 7 天文字同步）
- 首页并存「常驻频道列表」与「快速创建临时房」；
- 群友 IP/设备指纹名录自动探测（动态轮值主机）；
- 新增 `SqliteStorage` 实现 `StorageBackend` + 扩展 `MessageStore`（7 天文字聊天双向增量同步与定时物理删除），在 WSS `capabilities` 中追加 `text_7d_sync_v1` 与 `peer_directory_v1`。

---

## 八、架构决策微调备忘（待同步至 `docs/DECISIONS.md`）

1. **入房默认静音 → 入房默认开麦（可配置，默认开启）**：经 30 分钟实测反馈调整，异常恢复/设备热插拔仍保留防漏音保护。
2. **邀请码演进**：阶段 0 使用 `lv1:` JSON Base64URL（`fp` 为 64 位纯 hex）；阶段 1 升级为 `lv2:` 紧凑二进制编码（~68 字符），保持 `lv1:` 解码兼容。
3. **跨平台隔离约定**：阶段 1 起 Rust 核心业务禁止直接引入 Windows 专用 API，统一经平台适配层封装。

---

## 九、台账维护日志 (Changelog)

| 日期 | 变更摘要 |
| :--- | :--- |
| **2026-12-05** | 初始化台账：汇总阶段 0（含 0.5.1/0.5.2 及 2 人 30 分钟通话实测）基线，整理补丁 0.5.3 立即修复项、阶段 1 四个工作包、阶段 2–4 规划及 V1.5 移动端迁移路线。 |
| **2026-12-05** | 细化补丁 0.5.3 需求：输入/输出电平由普通进度条升级为「振幅-时间」滚动波形图（`<canvas>` 环形缓冲，支持回看最近 5–6 秒断声空窗）。 |
| **2026-12-06** | 补丁 0.5.3 代码与 Release 构建完成，转为待快速复测状态；在阶段 3 补充「双机 1+9 合成音压测法 + 单机多开 + clumsy 弱网注入」高负载测试方案。 |
| **2026-12-06** | 补丁 0.5.3 实测通过（音量/波图/日志/Radmin 边界验证 OK），阶段 0 核心验证达标；记录 3 人串台与关闭 Radmin 无提示根因，重排阶段 1 顺序，将「WP-1A 多人 Mesh + 5s/15s 心跳超时 + Radmin 网卡监听」提至第一棒立即攻坚。 |
| **2026-12-06** | 确认错误邀请码拒绝验证通过；针对「不在 Radmin 仍能凭正确邀请码进房但无语音」现象，补充来源 IP 核查方法与 Host 默认子网准入校验策略。 |
| **2026-12-06** | 阶段 0 正式归档（WP-0.5C 完成）；WP-1A 多人 Mesh 已交付并初测跑通 A↔B 与 A↔C 并发通话；记录「独立 Radmin 网络下 Mesh 局部不可达」现象，并将「房主自定义/动态修改最大人数（2–10 人）」与「非全连通 Mesh 房主侧提示」纳入 WP-1B。 |
| **2026-12-06** | 正式签发阶段 1 第 2 棒（WP-1B）开发指令：自定义/动态房间人数上限、昵称系统、`lv2:` 70 字符二进制紧凑邀请码、单成员独立音量与听筒静音、非全连通 Mesh 孤岛提醒。 |
| **2026-12-06** | 规划阶段 2 起转交 GPT 纯代码开发、由 Antigravity 担任 Director 的交接准备清单（Git 基线、大文件拆分、项目宪章与接口契约冻结）。 |
| **2026-12-06** | WP-1B 开发完成并更新台账；测得核心三文件已突破千行（`room/mod.rs` 1631 行、`webrtc.ts` 1037 行、`DebugPage.tsx` 1003 行），建议由当前 Developer 顺手完成 WP-1C/1D 并拆分大文件、阶段 1 验收封板后再转交 GPT。 |
| **2026-12-06** | 执行全面只读 `/code-review`，检出 4 个 Blocker（B1–B4）与 5 个 Warning（W1–W5）；按用户要求全部打包合并并将 WP-1C 拆分为 3 步（WP-1C.1 拆模块+清缺陷、WP-1C.2 密码与限流、WP-1C.3 子网准入与跨平台隔离），正式签发 WP-1C.1 指令。 |
| **2026-12-06** | 完成 WP-1C.1 项目检查与验收：`room/` 已拆分为 `mod.rs / protocol.rs / host.rs / client.rs`，B1–B4 与 W1–W4 全部验证清零，`npm test` (6/6)、`cargo test --offline` (13/13) 与 `npm run build` 全绿；记录 2 处微小边角项顺延至 WP-1C.2 封口。 |
| **2026-12-06** | 初始化本地 Git（`main` 分支）并绑定 GitHub 远程 `origin`（`Rinco.git`）；完成 **WP-1C.2 验收通过**：新增 `room/auth.rs`（Argon2id + `Semaphore(2)` + 单 IP 指数退避）、5s 未认证超时、128 KiB WS 上限、W5 日志脱敏与 WP-1C.1 遗留 2 项 Nit 全部封口，`cargo test --offline` 21/21、`npm test` 6/6、`npm run build` 全绿。 |
| **2026-12-06** | 完成 **WP-1C.3 验收通过**（WP-1C 三步全部收官）：Host IPv4 子网准入校验（`strict_subnet_only` 默认开启）与跨平台条件编译隔离（`ipconfig` / `global-shortcut` 隔离，核心三模块 0 处 Windows 专用 API 依赖）全部落地，`cargo test --offline` 24/24、`npm test` 6/6、`npm run build` 全绿。 |
| **2026-12-06** | 完成本地首次提交并推送至 `https://github.com/RingoMachew/Rinco.git`（`main` `0b96aa9`）；评审用户提供的 Stitch/Gemini `rinco-ui-kit.zip`（零依赖 Tailwind v4 + 4 主题 + 已对接现有 4 个 Hook），记录 6 项接入前需补齐缺口并将 WP-1D 正式拆分为 WP-1D.1（音频内核与保护）与 WP-1D.2（UI 底座接入与扩展结构化）。 |
| **2026-12-06** | 完成 **WP-1D.1 验收通过**：`webrtc.ts` 拆分为 `audioPipeline.ts / peerSession.ts / voiceEngine.ts / mediaPath.ts` + 13 行门面，落地 Opus 低延迟 SDP、3A 开关、麦克风/输出设备热插拔保护、快捷键冲突回滚与媒体路径四态评估；`npm test` 10/10、`npm run build`、`cargo test --offline` 25/25 全绿。 |
| **2026-12-06** | 完成 **WP-1D.2 验收通过**（阶段 1 全部开发包代码收官）：接入 `_ref_ui/` 正式 UI 底座并按 `layout/home/room/diagnostics/modals` 拆分子目录，淘汰 `DebugPage.tsx`，补齐全部 6 项缺口并挂载 3A/低延迟/媒体路径四态/设备拔出防切外放弹窗；`npm test` 10/10、`npm run build`、`cargo test --offline` 25/25 全绿。 |
| **2026-12-06** | 完成真机 P0 热修与 `/code-review` 尾项清零验收：修复 Windows `Adapter::prefixes()` 误选 `/32` 主机前缀导致跨机全拒（`extract_ipv4_prefix_len` 仅取 `1..=31` 合法网络前缀）；修复拔出输出设备恢复后 `remoteAudio.volume` 卡死在 `0`（B1）、选系统默认未调用 `setSinkId("")`（B2）、Answer 路径 Opus SDP Munge 改为单次设置（W1）及表单异常捕获（N1）；`npm test` 11/11、`npm run build`、`cargo test --offline` 26/26 全绿。 |
| **2026-12-06** | 真机复测跑通新 UI + 密码 + 子网校验 + 正常低延迟语音通话（48ms）；同时实证 2 条真机经验：① 运行期间中途开关代理（TUN 网卡变更）会导致 WebView2 媒体栈状态僵死，重启客户端即恢复（后续纳入使用指引/网卡变更提示）；② `Path Unverified` 在正常通话下（可能因 mDNS `.local` 或 IPv6 候选）默认常驻展开黄条略显干扰，且未区分“未建连”与“已建连未验证”，列为体验微调项。 |
| **2026-12-06** | 完成 **Media Path 五态细分与黄条 UX 收口验收通过**：`mediaPath.ts` 新增 `connecting` 状态区分建连前/后，并在 `detail` 中透出真实 `localAddress -> remoteAddress` 与 mDNS 隐私保护提示；`VoiceRoomView.tsx` 移除常驻黄色横幅，改为点击顶栏路径徽标按需展开/收起；`npm test` 11/11、`npm run build`、`cargo test --offline` 26/26 全绿。 |
| **2026-12-06** | 清理 `.gitignore`（忽略 `_ref_ui_structure/` 与 `source-code.zip`）并推送阶段 1 基线至 `Rinco`（`2fbb7cc`）；完成 **WP-1E 阶段 1 封板文档与交接基建验收通过**：新增根目录 `AGENTS.md`，更新 `docs/DECISIONS.md` 第 5 节契约冻结快照、`docs/PROGRESS.md` 与 `docs/TESTING.md`，业务代码零改动、全量测试与构建绿灯。 |
| **2026-12-06** | 完成双 AI 协同首轮实战（Astra 6.2 实证审计 + **WP-1F 10 项审计缺陷定点修复验收通过**）：修复并发麦克风采集轨泄漏、离房旧对端复活、`joinRoom` 晚到回包覆盖新快照、`emitStats` 竞态空指针、输出设备切换失败提前解除暂停、建房弹窗取消残留密码、Rust 三处锁纪律违规及小房间 IP 限流 TTL 未过期清理；3 份取证测试全部收编进默认回归门禁，`npm test` 18/18、`npm run build`、`cargo test --offline` 32/32 全绿。 |
| **2026-12-06** | 完成 **WP-1G（正式品牌更名 Rinco + 图标替换 + 旧版调试台 7 项功能全量恢复）验收通过**：基于 `Rinco_icon.png` 生成全套 Tauri 图标与轻量前端 Logo，升级 `tauri.conf.json` 为 `Rinco` / `0.2.0` / `com.rinco.app` 并产出 Windows NSIS 安装包 `Rinco_0.2.0_x64-setup.exe`（3.55 MiB）；新 UI 补齐自定义监听端口、首页/侧栏切换与刷新网卡、诊断页房间 TLS 指纹/邀请码/JSONL 路径/周期流量增量/快捷键计数、VoiceDock 快捷音量滑块及最近房间 Fill 回填；50 项全量测试与 Release 构建全绿。 |
| **2026-12-06** | 完成 **WP-2A.1（断联保活、WSS 自动重连与 WebRTC 两级自愈）验收通过**：Rust `client.rs` 重构为 `supervise` 监督循环（断连/15s 超时保活不杀通话、`2s→4s→8s→15s` 退避自动重连、网卡恢复/手动 `cmd_retry_signaling` 立即唤醒、致命鉴权错误熔断、重连后自动重发昵称与语音态）；前端实现 `disconnected` 4s 一级 ICE Restart 与连续失败二级单对端原地重建（8s 冷却/3 次上限，恢复/手动重置预算，健康对端零干扰）；`npm test` 22/22、`npm run build`、`cargo test --offline` 34/34 全绿。 |
| **2026-12-06** | 完成 **WP-2A.2（主动房主交接 Guided Host Handover）验收通过**：新增 `room/handover.rs`、`room/handover_tests.rs`、`useHandover.ts`、`HandoverModal.tsx`，实现 `handover_req` / `handover_ready` / `handover_reject` / `handover_invite` + 防脑裂激活回执；复用原 `channel_id` 并轮换 `host_instance_id` 与 TLS 指纹，无密码自动迁移、有密码弹窗输入并支持 `Retry Migration`，拒绝/15s 超时/绑定失败零中断保留原房间；`npm test` 27/27、`npm run build`、`cargo test --offline` 38/38（共 65 项）全绿。 |
| **2026-12-06** | 完成 **WP-2B（系统托盘、关闭最小化到托盘与 Windows 锁屏/休眠自动静音）验收通过**：新增 `desktop/tray.rs` 与 `desktop/power.rs`（严格 `cfg(desktop)` / `cfg(windows)` 隔离），实现托盘菜单与入房/静音文案同步、`CloseRequested` 零盘 I/O 原子决策、Win32 `WTS_SESSION_LOCK` + `PBT_APMSUSPEND` 自动单向静音保护及 `AppSettings` 向下兼容扩展；`npm test` 31/31、`npm run build`、`cargo test --offline` 41/41（共 72 项）全绿。 |
| **2026-12-06** | 完成 **WP-2C（持久化设备证书信任一键重连 + 成员一键质量反馈 `member_report`）验收通过（阶段 2 全部开发包圆满收官）**：`storage/mod.rs` 引入无持锁写令牌 `WritePermit`、`trusted_fingerprints`（上限 8）与 `remove_recent_room`；新增 `room/report.rs`、`memberReport.ts`、`useMemberReports.ts`、`ReportIssueModal.tsx`，实现权威身份覆写、隐私与指标清洗及 15s 单成员冷却；`npm test` 33/33、`npm run build`、`cargo test --offline` 44/44（共 77 项）全绿。 |
| **2026-12-06** | 完成阶段 2 增量实证审计（0 P0 / 0 P1，仅 6 项 P2 边界问题）与 **WP-2D 封板修复验收通过**：修复空指纹显示 `Trusted`、自动恢复冷却尊重 8s 窗口、跨房清除旧交接状态与报告弹窗、候选人离房重选及分数备注误判；12 个阶段 2 审计用例全部收编进默认回归门禁；更新 `docs/DECISIONS.md` 第 6 节 `v0.3.0-stage2` 契约增量快照、`docs/PROGRESS.md`、`docs/TESTING.md` 并产出 `Rinco_0.3.0_x64-setup.exe`（3.72 MiB）；`npm test` 42/42、`npm run build`、`cargo test --offline` 47/47（共 **89 项**）全绿。 |
| **2026-12-06** | 完成 **WP-3A（合成音频压测模式 + 单机/双机多开自动化工具链）验收通过**：落地 `stress.rs` 环境变量隔离、`syntheticAudio.ts` 调制连续音频源、`scripts/stress-launch.ps1` 与 `scripts/stress-summary.mjs`，`npm test` 46/46、`npm run build`、`cargo test --offline` 50/50（共 **96 项**）全绿；并同步定位单机手动双开房主交接失败系共用持久化设备证书同指纹拦截所致（独立目录或 Ephemeral 模式即可正常交接）。 |
| **2026-12-06** | 签发 **WP-3B（房主交接实测 5 项缺陷定点热修）**；同时收录朋友实战反馈的 6 项体验与连接需求，拆分为 **WP-3C（头像说话发光、内置+本地进场音效、频道删除、诊断页速返房间、多虚拟网卡识别）**、**WP-3D（中英文 i18n 提前至 v1.0.0 前）**，并将 **V1.5 方向 A（模式 A：轻量信令中继 + STUN/TURN 去 Radmin 化穿透）** 标记为 `v1.0.0` 封板后最高优先级演进项。 |
| **2026-12-07** | 完成 **WP-3B（房主交接实测 5 项缺陷定点热修）验收通过**：后端 `handover.rs` 离房按指针身份清空 `RoomManager.session`、`client.rs` 主动关闭/迁移退出重连循环并附带 `host_instance_id`、前端保留房内昵称与重发静音/耳聋状态、新建 `PeerSession` 补齐 8s 建连超时守卫、失败提示升级为红底警告条；`npm test` 53/53、`npm run build`、Rust 43 单元测试 + `stage2_audit_repro` 3/3 全绿，已重编 `lan-voice.exe`（顺记：Windows 刚开机不足 5 分钟时 `audit_repro` 中 `Instant::now() - 301s` 会触发下溢，后续顺手改为相对未来时间测试）。 |
| **2026-12-07** | 已推送 WP-3A + WP-3B 至 `origin/main`（`92b635d`）并签发 **WP-3C**；通过 `/grill-me` + `/plan` 敲定 **WP-3E（彻底改名 `rinco.exe` / `rinco_lib` 保留 `com.rinco.app` + 基于 TLS 1.3 Optional mTLS 的零服务器好友名录、双向加好友、`rncf:` 名片码、专属音量记忆与房主好友免密开关）** 实施计划，排期定为 `WP-3C → WP-3D（中英文 i18n）→ WP-3E`。 |
| **2026-12-07** | 完成 **WP-3C（说话头像发光、内置+本地进场音效、频道删除、诊断页速返房间、多虚拟网卡识别与冷开机测试修复）验收通过**：新增 `storage/sounds.rs`（WAV/MP3 结构校验、≤2 MiB、双槽位原子替换）、`voice/soundEffects.ts`、`voice/speaking.ts`、`modals/SoundSettings.tsx`，`npm test` 58/58、`npm run build`、`cargo test --offline` 55/55（共 **113 项**）全绿。 |
| **2026-12-07** | 已推送 WP-3C 至 `origin/main`（`6ea77e7`）；完成 **WP-3D（中英文多语言切换 i18n）验收通过**：新增零依赖强类型 `src/i18n/`（`en` / `zh-CN` 字典完整性与占位符一致校验）、Windows 托盘双语菜单与 Tooltip 同步、通话中侧栏与设置页热切换零断音回归，`npm test` 60/60、`npm run build`、`cargo test --offline` 56/56（共 **116 项**）全绿。 |
| **2026-12-07** | 已推送 WP-3D 至 `origin/main`（`df46b2d`）；完成 **WP-3E.1（彻底改名 `rinco`/`rinco_lib`/`rinco.exe` + TLS 1.3 Optional mTLS + 好友存储、签名 `rncf:` 名片码与信令协议）验收通过**：零新增 Cargo 依赖，关闭 TLS 1.3 会话票据确保每次连接实时验私钥，新增 `tests/friends.rs` 4 项真实 mTLS/免密安全集成测试，`npm test` 60/60、`npm run build`、`cargo test --offline` 62/62（共 **122 项**）全绿。 |
| **2026-12-07** | 已推送 WP-3E.1 至 `origin/main`（`fa7ab12`）；完成 **WP-3E.2（前端好友工作台、房内双向加好友、专属音量自动记忆、房主免密开关与双语接入）验收通过**：新增 `useFriends.ts`、`useFriendRequests.ts`、`FriendsView.tsx` 与 `friends.test.ts`，`npm test` 65/65、`npm run build`、`cargo test --offline` 62/62（共 **127 项**）全绿，已产出最新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3E.2 至 `origin/main`（`4772bee`）；实机复测定位 4 项问题并签发 **WP-3F（实机 Bug 定点热修）**；同时将新提出的 4 项体验需求（UI 整理与频道分离、房内文字聊天+Emoji、自定义头像上传、独立音轨放歌/共享直播音频）系统录入 `WP-3G+` 规划池。 |
| **2026-12-07** | 完成 **WP-3F（实机 Bug 定点热修）验收通过**：修复进场音效播放生命周期与真实 MP3/WAV 校验、休眠频道 `channel_id` 复用与 `channel_name` 全员/交接同步、Bot 手动重连昵称保留、多人房主点 Leave 交接确认弹窗与休眠页窄窗滚动，`npm test` 69/69、`npm run build`、`cargo test --offline` 64/64（共 **133 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3F 至 `origin/main`（`b0be37b`）；完成 **WP-3G（房内实时文字聊天 + Unicode Emoji 表情面板）验收通过**：新增 `room/chat.rs`、`useRoomChat.ts`、`ChatPanel.tsx`、`EmojiPicker.tsx` 与 `roomChat.test.ts`，`npm test` 70/70、`npm run build`、`cargo test --offline` 66/66（共 **136 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3G 至 `origin/main`（`a6f83ab`）；完成 **WP-3H（频道整理与分离、语言下拉收口及自定义头像上传按需同步）验收通过**：新增 `storage/avatar.rs`、`room/avatar.rs`、`session/avatarCrop.ts`、`useAvatars.ts`、`AvatarImage.tsx`、`AvatarSettings.tsx` 与 `channelAvatar.test.ts`，`npm test` 75/75、`npm run build`、`cargo test --offline` 70/70（共 **145 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3H 至 `origin/main`（`f80eafb`）；完成 **WP-3I.1（固定频道一级工作台、侧栏展开与上下互换、ID+邀请码智能复制粘贴、交互式头像裁剪器）验收通过**：纯前端改动，新增 `ChannelsView.tsx`、`ChannelJoinForm.tsx`、`channelInvite.ts`、`AvatarCropModal.tsx` 并淘汰 `CreateChannelModal.tsx`，`npm test` 80/80、`npm run build`、`cargo test --offline` 70/70（共 **150 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3I.1 至 `origin/main`（`68d324b`）；完成 **WP-3I.2（频道外观精修、四色延迟状态点、20 字素 Emoji 频道名与复制、频道自定义头像按需同步、房主对外显示人数开关）验收通过**：新增 `channelDot.ts`、`channelName.ts`、`useChannelPictures.ts`、`CopyChannelName.tsx`，后端零新依赖复用 `avatar_get`/`avatar_data` 单播与 `ch_<16 hex>` 严格路径校验，`npm test` 83/83、`npm run build`、`cargo test --offline` 71/71（共 **154 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3I.2 至 `origin/main`（`664d0f5`）；完成 **WP-3J.1（共享音频房主权威仲裁 + WebRTC 独立高音质立体声第二音轨底座）验收通过**：新增 `room/audio_share.rs`、`audio_share_tests.rs`、`voice/sharePlayback.ts`、`voice/useAudioShare.ts` 与 `useAudioShare.test.ts`，`npm test` 87/87、`npm run build`、`cargo test --offline` 73/73（共 **160 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3J.1 至 `origin/main`（`d2ff252`）；完成 **WP-3J.2（本地音频文件放歌播放器 + 共享音频控制栏 UI）验收通过**：纯前端改动，新增 `localAudioPlayer.ts`、`useLocalAudioPlayer.ts`、`AudioSharePanel.tsx` 与 `localAudioPlayer.test.ts`，`npm test` 90/90、`npm run build`、`cargo test --offline` 73/73（共 **163 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 已推送 WP-3J.2 至 `origin/main`（`b4fb9ce`）；完成 **WP-3J.3（Windows 原生 WASAPI 进程级单游戏/单软件捕获）验收通过**：零新增外部依赖，新增 `desktop/audio_capture.rs`、`voice/appAudioCapture.ts`、`ui/room/AppCaptureControls.tsx`，`npm test` 93/93、`npm run build`、`cargo test --offline` 76/76（+ 1 项真实 WASAPI 硬件测试实跑通过，共 **169 项**常规全绿），已更新 `rinco.exe`。 |
| **2026-12-07** | 完成 **WP-3J.4（WP-3J `/code-review` 全量缺陷修复 B1–B3/W1–W4/N1–N3 + `audio_capture` 拆分 + `AGENTS.md` 500 行准则写入）验收通过**：`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（+ 1 项真实 WASAPI 硬件测试实跑通过，共 **175 项**常规全绿），已更新 `rinco.exe`；同步扫描全仓超 500 行文件共 12 个（Rust 5 个、前端 7 个）纳入 **WP-3K** 分步瘦身与深度复审。 |
| **2026-12-07** | 已推送 WP-3J.3 + WP-3J.4 备份至 `origin/main`（`51f6df3`）；确立「生产源码单文件硬上限 500 行（测试与纯数据字典豁免）」；完成 **WP-3K.1（Rust 后端 4 个超 500 行生产文件行为等价拆分）验收通过**：39 个 Rust 生产文件全部 ≤ 500 行（`lib.rs` 125 行），`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（共 **175 项**）全绿。 |
| **2026-12-07** | 完成 **WP-3K.2（前端 6 个超 500 行生产文件行为等价拆分 + Vite 拆包优化）验收通过**：全仓 117 个生产文件（Rust 39 + 前端 78）**0 个超过 500 行**，Vite 消除 500 kB 提示（入口 280.93 kB + React 222.40 kB），`npm test` 96/96、`npm run build`、`cargo test --offline` 79/79（共 **175 项**）全绿，已更新 `rinco.exe`。 |
| **2026-12-07** | 完成 **WP-3K.3 + WP-3K.4（Stage 3 深度审查 B1–B3 / W1–W6 / N1–N3 全部 12 项清零）验收通过**：全仓 121 个生产文件 **0 个超 500 行**，`npm test` 104/104、`npm run build`（最大块 282.69 kB）、`cargo test --offline` 89/89（共 **193 项**常规全绿），已更新 `rinco.exe`。 |
| **2026-12-05** | 纳入长期规划：在 V1.0 封板后的演进路线中新增「模式 A：WebRTC 原生穿透（轻量公网信令中继 + 可配置 STUN/TURN）」，与模式 0 并存并为 V1.5 移动端提供跨外网基础。 |
| **2026-12-07** | 本地完成 11 项安全审查修复，涉及握手期限、信令队列与成员上限、严格子网、密码验证与诊断脱敏、频道密码策略、会话切换、输出设备、锁屏静音和多人 VPN 路径。前端 98 项、Rust 83 项通过，Rust 硬件用例 1 项默认忽略，前端生产构建通过。跨机 Radmin 与真实设备验收待执行。 |
| **2026-12-07** | 完成 **WP-3L.1（实机反馈包 A）验收通过**：悬浮告警浮层（`AppBanners.tsx`）、持久 `AudioContext` + 0.45s 双音节入场音效（`soundEffects.ts`）、加密房间交接防误开无密码确认（`handover.rs` + `HandoverModal.tsx`）与 `tests/friends.rs` 实时失效回归、本地放歌支持 `.mp4`/`.m4a`、以及三态窗口关闭行为（`CloseActionSetting` + `CloseConfirmModal.tsx` + `cmd_confirm_close`）；`npm test` 107/107、`npm run build`（286.47 kB）、`cargo test --offline` 90/90（共 **197 项**全绿），全仓生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **WP-3L.2（实机反馈包 B：房内 `@` 提及 + 加密 WSS 图片/文件分片发送）验收通过**：新增 `room/chat_files.rs`、`room/chat_transfer.rs`、`chatMentions.ts`、`chatAttachments.ts`、`ChatAttachmentView.tsx`；落地独立附件写队列与语音信令优先 `biased select`、64 KiB 逐片确认上传、在途+缓存共享 64 MiB/32 条 FIFO 预算、无锁 `spawn_blocking` 魔数/SHA-256 校验、`tauri.conf.json` 关闭原生拖拽拦截以启用 HTML5 拖放；`npm test` 110/110、`npm run build`（297.23 kB）、`cargo test --offline` 93/93（共 **203 项**全绿），全仓 125 个生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **WP-3L.3（实机反馈包 C：桌面级自定义右键菜单）验收通过（实机反馈三批收官）**：纯前端零依赖新增 `src/ui/ContextMenu.tsx`（117 行，全局单实例、视口防溢出翻转、`scope` 切换自动关闭、输入区与选区放行原生菜单），接入成员卡片、侧栏固定频道与聊天消息右键菜单；`npm test` 113/113、`npm run build`（305.33 kB）、Rust 93 项零回归（共 **206 项**全绿），全仓 126 个生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **WP-3L.4（WP-3L `/code-review` B1–B2 / W1–W6 / N1–N3 全部 11 项收口修复）验收通过**：修复聊天图片滚出视口关灯箱与下载 URL 1s 过早吊销、`file_worker` 静默丢包与残缺上传 30s 锁死、右键滑块露出原生菜单、`copyFailed` 误报、退出同步写盘/捕获报错阻断、好友临时静音覆盖磁盘偏好、发送帧预分配越界风险及音效上下文关闭重建/解码缓存；`npm test` 116/116、`npm run build`（306.47 kB）、`cargo test --offline` 94/94（共 **210 项**常规全绿），全仓 126 个生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **WP-3M（UI 布局精修包）验收通过**：创建频道表情按钮移至名称栏最右侧；语音房间顶部三栏收敛为单顶栏 + 房主 `RoomManageMenu.tsx` 下拉面板；共享音频（`IconMusic`）与聊天（`IconMessage`）下沉到底部栏与麦/听筒齐平为 4 颗纯图标圆钮且共享面板紧贴底栏上方就近展开；底部栏改紧凑两行一体化直控设备与 0–200% 音量；纯前端零依赖，`npm test` 119/119、`npm run build`（307.29 kB）、Rust 94 项零回归（共 **213 项**常规全绿），全仓 127 个生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **WP-3M.2（底栏色彩统一、共享面板横向分栏、按需接入共享音频与第 3 波形图）验收通过**：底栏 4 圆钮激活统一主题蓝、关闭统一红、缺设备才显黄；共享面板改「本地音频 / 程序音频」及全横向左右分栏；新增默认静默的「接入共享音频」总开关与无回声只读 `ShareMeter`，接入或本机共享时同行显示第 3 个共享音频实时波形图；纯前端零依赖，`npm test` 122/122、`npm run build`（311.11 kB）、Rust 94 项零回归（共 **216 项**常规全绿），全仓 128 个生产文件 0 个超 500 行，已更新 `rinco.exe`。 |
| **2026-12-08** | 完成 **Stage 4 / WP-4A（`v1.0.0` 正式封板交付与使用指南）验收通过**：版本元数据全量升至 `1.0.0`（零业务代码与外部依赖变动）；新增完整中文手册 `docs/USER_GUIDE.md` 与 `README.md`，封板更新 `docs/DECISIONS.md`（第 7 节 `v1.0.0` 最终契约）、`docs/PROGRESS.md` 与 `docs/TESTING.md`；正式生成 Windows x64 NSIS 安装包 `Rinco_1.0.0_x64-setup.exe`（4.28 MiB）与 `rinco.exe`（17.40 MiB），216 项常规测试 + 1 项 WASAPI 硬件自测全绿，128 个生产文件 `OVER=0`。阶段性收官，十二月下旬复工接续干净 PC 冒烟与 V1.5 演进。 |
