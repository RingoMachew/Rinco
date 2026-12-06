# LAN Voice (Rinco) 开发进度跟踪 (PROGRESS)

## 当前阶段：阶段 2 开发完成，进入 Windows 多机验收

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

### 阶段 2 开发归档（Rinco 0.3.0）

| 工作包 | 已交付 |
| --- | --- |
| WP-2A.1 | WSS 保活、固定指纹重连、按对端执行 ICE Restart 和连接重建 |
| WP-2A.2 | 房主主动交接、候选人确认、成员迁移与密码重输 |
| WP-2B | Windows 托盘、关闭到托盘、锁屏或休眠时自动静音 |
| WP-2C | 频道证书信任历史、一键重连、成员报告与房主诊断页 |
| WP-2D | 修复信任标记、自动重建冷却、跨房交接提示、交接目标选择、报告弹窗归属和分数备注过滤，将 12 个审计用例纳入默认测试 |

阶段 2 自动化基线共 89 项（前端 42、Rust 47）。Windows 多机通话、交接临界时序和电源事件的验收步骤见 [TESTING.md](TESTING.md)。
