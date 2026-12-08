# LAN Voice (Rinco) 开发进度跟踪 (PROGRESS)

## 当前阶段 · Stage 4 / v1.0.0 正式封板

WP-4A 基线为 `d0dd9ff`。常规自动化基线为 **216 项通过**，含前端 122 项、Rust 单元 81 项和集成 13 项。1 项 WASAPI 硬件自测单独统计。干净 Windows PC 安装冒烟及多人长时压测进度见 [TESTING.md](TESTING.md)。

### Stage 3 里程碑

| 工作包 | 归档交付 |
| --- | --- |
| WP-3A | 合成音频与单机/双机多开压测工具、隔离数据目录及统计汇总 |
| WP-3B | 房主交接实测热修、房内昵称与静音同步、建连与恢复守卫 |
| WP-3C | 说话发光、入场音效、频道删除、诊断返回房间与多 VPN 网卡识别 |
| WP-3D | 简体中文与英语字典、运行时切换、双语托盘 |
| WP-3E.1 | Rinco 二进制命名、可选 TLS 1.3 客户端身份、签名名片与好友后端 |
| WP-3E.2 | 好友工作台、房内双向好友、备注和专属音量、免密开关 |
| WP-3F | 音效、休眠 ID/频道名、手动重连昵称、多人房主离房及窄窗热修 |
| WP-3G | 房内文字聊天、Emoji、未读提示 |
| WP-3H | 频道与临时房入口分流、语言设置收口、头像按需同步 |
| WP-3I.1 | 固定频道工作台、侧栏快捷项、两行邀请粘贴、交互式裁剪 |
| WP-3I.2 | 四色延迟点、20 字素频道名、频道头像、人数可见性 |
| WP-3J.1 | 房主共享权限仲裁、独立 WebRTC 立体声共享轨 |
| WP-3J.2 | 本地文件播放器、共享面板及房主控制 |
| WP-3J.3 | Windows WASAPI 进程回环与程序音频共享 |
| WP-3J.4 | 共享音频九项技术缺陷及拆分收口，含 COM 守卫、选窗、重协商和播放器状态 |
| WP-3K.1 | Rust 超长生产模块等价拆分 |
| WP-3K.2 | 前端超长生产模块等价拆分与 Vite 分块 |
| WP-3K.3 / WP-3K.4 | 深度审查与 12 项修复，含会话取消、隐私静音、媒体路径、信令背压和设备路由 |
| WP-3L.1 | 悬浮通知、双音节常驻音效、密码交接确认、MP4 和三态窗口关闭 |
| WP-3L.2 | 聊天提及与加密 WSS 分片传送、图片预览和按需下载 |
| WP-3L.3 | 成员、固定频道、聊天的桌面右键菜单 |
| WP-3L.4 | 11 项审查收口，含 Blob 生命周期、附件缓冲回收、临时好友静音与音效缓存 |
| WP-3M | 创建表单、单行顶栏及房间管理、两行设备直控与底栏圆钮 |
| WP-3M.2 | 底栏状态色、共享面板横排、按需收听与共享波形 |

### Stage 4 里程碑

| 工作包 | 归档交付 |
| --- | --- |
| WP-4A | 应用版本统一为 1.0.0，中文手册和 README、最终工程契约与测试记录、Windows x64 NSIS 构建 |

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
