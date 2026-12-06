# LAN Voice (Rinco) 开发进度跟踪 (PROGRESS)

## 当前阶段：阶段 1 — 开发完成，待 3–4 机终验与 `v0.2.0-stage1` 封板

### 阶段 0 里程碑（已归档）
- [x] **0.0 环境检查与文档骨架**
- [x] **0.1 工程初始化与依赖配置**
- [x] **0.2 Rust 后端模块实现**（`network` / `security` / `room` / `storage` / `desktop`）
- [x] **0.3 前端模块与单页调试 UI**（`voice` / `session` / `settings` / `ui`）
- [x] **0.4 编译与 Release 构建**
- [x] **0.5 双机 Radmin VPN 实机验收（WP-0.5A / 0.5B / 0.5C）**
  - 完成 2 人跨物理网络 Radmin VPN 30 分钟连续通话、脱离 Radmin 无法通话及补丁 0.5.1–0.5.3 复测，结果已归档至 `docs/TESTING.md`。

### 阶段 1 里程碑（代码已全部落地，待终验封板）
- [x] **WP-1A：多人 WebRTC Mesh + 5s/15s 心跳超时 + Radmin 掉线检测**
  - Rust 后端：`MAX_ROOM_MEMBERS = 10` 原子检查、确定性 `peers` 排序、`rtc_signal` 服务端强制覆盖 `from`、5s/15s 双向心跳超时判离线、3s 网卡/Radmin 在线监测。
  - 前端：`VoiceEngine` 升级为 `Map<peerId, PeerSession>` 全互联 Mesh（成员严格隔离不互毁）、按 `from` 路由信令与预到达缓冲、聚合输出波图与分成员 `getStats()`、断网横幅与成员状态展示。
- [x] **WP-1B：自定义最大人数 + 昵称系统 + `lv2:` 紧凑邀请码 + 单成员独立音量 + 非全连通 Mesh 提醒**
  - `max_room_members`（2–10）建房设定与房内动态调整（禁止低于当前在线人数）；
  - 昵称系统与房内即时改名（`profile_update`）；
  - `lv2:` 49 字节紧凑二进制邀请码（70 字符，含完整 256-bit `fp` 与 CRC-16/CCITT-FALSE 校验，向下兼容 `lv1:`）；
  - 单成员独立输出音量（0%–200%）、听筒静音（Deafen）与 `voice_state` 同步；
  - `mesh_health` 巡检与非全连通 Mesh 孤岛琥珀色警示条。
- [x] **WP-1C：安全加固、模块化拆分与跨平台隔离（WP-1C.1 / 1C.2 / 1C.3）**
  - **1C.1**：`src-tauri/src/room/` 拆分为 `protocol.rs`、`host.rs`、`client.rs`、`mod.rs`，清零并发/信令/状态锁缺陷；
  - **1C.2**：新增 `room/auth.rs`（Argon2id 纯内存房间密码 + `Semaphore(2)` 并发保护 + 单 IP 指数退避限流 `2s→60s`）、`128 KiB` 消息/帧上限、`5s` 认证超时与认证前消息拦截；
  - **1C.3**：Host 第 0 步 IPv4 子网准入校验（`strict_subnet_only`，Loopback 豁免）、`ipconfig` / `global-shortcut` 跨平台 `cfg(...)` 条件编译隔离。
- [x] **WP-1D：音频内核重构、正式 Rinco UI 接入与保护能力（WP-1D.1 / 1D.2）**
  - **1D.1**：`src/voice/webrtc.ts` 拆分为 `audioPipeline.ts`、`peerSession.ts`、`voiceEngine.ts`、`mediaPath.ts`；新增 Opus 低延迟 SDP Munge、3A 开关与 `playoutDelayHint`、拔麦自动静音、输出设备丢失暂停保护、快捷键注册失败回滚；
  - **1D.2**：接入正式 Rinco 三页面 UI 工作台（`midnight`/`paper`/`cyber`/`arcane` 四主题、`QuickCallView`、`DormantChannelView`、`VoiceRoomView`、`VoiceDock`、`DiagnosticsView`、`SettingsModal`、`CreateChannelModal`、`OutputDeviceLostModal`），删除旧 `DebugPage.tsx`。
- [x] **真机热修与 UX 收口**
  - 修复 Windows `ipconfig::Adapter::prefixes()` `/32` 主机/广播路由导致 `prefix_len` 误判、异机被 `subnet_denied` 拒绝的 P0 缺陷（`extract_ipv4_prefix_len` 仅匹配 `1..=31` 网络前缀）；
  - 修复 `/code-review` 检出的 B1（恢复输出后 `remoteAudio.volume` 卡 `0`）、B2（切回系统默认扬声器未调用 `setSinkId("")`）、W1（Answer 路径单次 `createAnswer -> munge -> setLocalDescription`）、N1（建房/入房失败未捕获 Promise 报错）；
  - `evaluateMediaPath` 扩展为五态（新增 `connecting`），详情展示真实 `localAddress -> remoteAddress`，取消房间顶部常驻黄色横幅，改为点击顶部状态徽标按需展开。
- [ ] **阶段 1 终验与封板**：待完成 3–4 台真机 1 小时 Radmin 开黑终验后打标 `v0.2.0-stage1`（详见 `docs/TESTING.md`）。

---

### 阶段 2 入口（待启动）
| 规划项 | 核心目标 |
| --- | --- |
| **房主交接（Host Handover）** | 房主主动移交房主权限，成员无缝切换新信令 Host（`host_instance_id` 演进） |
| **房主离线保活 / 继任** | 房主异常掉线时房间按约定策略保活或由次席成员接管，避免全员瞬间掉线 |
| **系统托盘与锁屏自动静音** | 最小化到托盘驻留、Windows 锁屏/休眠监听自动触发麦克风静音 |
| **持久化证书一键重连** | 基于 `PersistentDevice` 证书与 `recent_rooms.json` 的固定频道快速重连体验 |
| **节点质量报告（`member_report`）** | 对端 RTT / 丢包 / 抖动指标上报与房间内轻量质量指示 |
