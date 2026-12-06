# LAN Voice 开发进度跟踪 (PROGRESS)

## 当前阶段：阶段 1 — 准备进入 WP-1C

### 阶段 0 里程碑（已归档）
- [x] **0.0 环境检查与文档骨架**
- [x] **0.1 工程初始化与依赖配置**
- [x] **0.2 Rust 后端模块实现**（`network` / `security` / `room` / `storage` / `desktop`）
- [x] **0.3 前端模块与单页调试 UI**（`voice` / `session` / `settings` / `ui`）
- [x] **0.4 编译与 Release 构建**
- [x] **0.5 双机 Radmin VPN 实机验收（WP-0.5A / 0.5B / 0.5C）**
  - 完成 2 人跨物理网络 Radmin VPN 30 分钟连续通话、脱离 Radmin 无法通话及补丁 0.5.1–0.5.3 复测，结果已归档至 `docs/TESTING.md`。

### 阶段 1 里程碑
- [x] **WP-1A：多人 WebRTC Mesh + 5s/15s 心跳超时 + Radmin 掉线检测**
  - Rust 后端：`MAX_ROOM_MEMBERS = 10` 原子检查、确定性 `peers` 排序、`rtc_signal` 服务端强制覆盖 `from`、5s/15s 双向心跳超时判离线、3s 网卡/Radmin 在线监测。
  - 前端：`VoiceEngine` 升级为 `Map<peerId, PeerSession>` 全互联 Mesh（成员严格隔离不互毁）、按 `from` 路由信令与预到达缓冲、聚合输出波图与分成员 `getStats()`、断网横幅与成员状态展示。
- [x] **WP-1B：自定义最大人数 + 昵称系统 + `lv2:` 紧凑邀请码 + 单成员独立音量 + 非全连通 Mesh 提醒**
  - `max_room_members`（2–10）建房设定与房内动态调整（禁止低于当前在线人数）；
  - 昵称系统与房内即时改名（`profile_update`）；
  - `lv2:` 49 字节紧凑二进制邀请码（70 字符，含完整 256-bit `fp` 与 CRC-16/CCITT-FALSE 校验，向下兼容 `lv1:`）；
  - 单成员独立输出音量（0%–200%）、听筒静音（Deafen）与 `voice_state` 同步；
  - `mesh_health` 巡检与非全连通 Mesh 孤岛琥珀色警示条。
- [ ] **WP-1C：房间密码 / Argon2id + 防爆破限流 + Host 来源 IP 子网准入校验**（待后续执行）
- [ ] **WP-1D：正式三页面 UI 美化 / 低延迟 / 热插拔保护**（待后续执行）
