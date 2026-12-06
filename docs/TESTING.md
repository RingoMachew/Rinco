# LAN Voice (Rinco) 实机测试与验收记录 (TESTING)

> **注意**：所有实机验收均使用 **Tauri Release 构建产物（WebView2）** 在真实 Windows 电脑 + Radmin VPN 环境下完成。

---

## 阶段 2 验证记录（Rinco 0.3.0）

覆盖 WP-2A.1 信令重连与媒体恢复、WP-2A.2 主动交接、WP-2B 桌面保护、WP-2C 信任历史与成员报告、WP-2D 六项审计修复。

| 命令 | 结果 |
| --- | --- |
| `npm test` | 42 项通过，0 跳过。包含阶段 2 的 9 个前端审计回归用例。 |
| `npm run build` | TypeScript 与 Vite 生产构建通过。 |
| `cargo test --offline --manifest-path "src-tauri/Cargo.toml"` | 38 个单元测试、6 个原有集成测试、3 个阶段 2 集成测试通过，0 忽略。 |
| `npm run tauri build` | 生成 Windows x64 NSIS 安装包 `src-tauri/target/release/bundle/nsis/Rinco_0.3.0_x64-setup.exe`。 |

### 待实机验收

- [ ] 在 Windows x64 安装并启动 0.3.0，用 WebView2 和真实音频设备完成 3–4 台 Radmin 电脑的一小时通话。断开并恢复一台成员的网卡，核对其重连、音频恢复时间及另外两台之间的连续收音。
- [ ] 在加密频道分别接受、拒绝和等待交接超时。在截止时刻断开候选房主，核对各端角色、房主实例及监听端口。切换频道后检查旧交接提示和报告弹窗。
- [ ] 在通话中关闭主窗口、从托盘恢复并退出。锁屏及睡眠后由另一台电脑核对收音和静音状态，解锁及恢复后再次核对，退出后检查进程和托盘图标。
- [ ] 用持久化证书重启房主，从历史重连；轮换证书后用旧邀请码验证明确拒绝，再用新邀请码入房并移除历史。用两名成员分别上报含分数的备注，对照遥测预览、房主诊断页和 15 秒冷却。

## 阶段 0 归档测试记录

> **阶段 0 范围说明**：阶段 0 仅验证 **2 人会话**，3 人及以上多人承载与全互联 Mesh 由阶段 1 / 阶段 3 验收。

### 实机测试结论汇总
- **测试范围**：2 台不同物理网络下的 Windows 电脑，通过 Radmin VPN 组网。
- **核心结论**：
  - [x] **2 人跨物理网络 Radmin VPN 30 分钟连续通话**：通过（WSS TLS 1.3 稳定，WebRTC `iceServers: []` 直连音频收发正常）。
  - [x] **脱离 Radmin 环境验证**：确认脱离 Radmin VPN 后无法建立跨网直连通话（符合纯局域网/虚拟局域网无公网中继设计）。
  - [x] **补丁 0.5.1 – 0.5.3 复测**：通过
    - 200% 输出音量放大与 0%–200% 输入增益调节有效；
    - 本地输入 / 远端输出双「振幅-时间」滚动波形图正常；
    - 日志记录开启/暂停切换与一键清除日志正常；
    - 入房默认开麦可配置开关与全局快捷键防抖 Toggle 正常。
  - [x] **多人通话（3–10 人）**：阶段 0 仅验证 2 人会话，阶段 1 已完成多人 Mesh 实现，待 3–4 机终验。

### 阶段 0 核心验收用例记录

#### 用例 1：Radmin VPN 网卡识别与 `lv1:` 邀请码生成/解析
- **实机结果**：[x] 通过（不依赖硬编码 `26.x.x.x` 即可优先标记 Radmin 适配器，TLS 1.3 WSS 握手正常）。

#### 用例 2：错误证书指纹拒绝（TLS Pinning 校验）
- **实机结果**：[x] 通过（`PinnedFingerprintVerifier` 拒绝指纹不匹配的连接并报错）。

#### 用例 3：mDNS / ICE 候选观察与直连状态
- **实机结果**：[x] 通过（`iceServers: []` 下双机完成 Trickle ICE 与 Perfect Negotiation，修复 WP-0.5B 并发与缓冲竞态后 `selectedCandidatePair` 稳定连通、字节持续增长）。

#### 用例 4：静音控制、音频设备切换与全局快捷键 Toggle
- **实机结果**：[x] 通过（独立输入/输出设备切换 `setSinkId` 生效，全局快捷键防长按重复触发正常，补丁 0.5.3 已补充可配置「入房默认开麦」开关）。

#### 用例 5：30 分钟连续通话稳定性
- **实机结果**：[x] 通过（2 人跨物理网络 Radmin VPN 30 分钟连续通话通过，无崩溃或单向无声）。

---

## 阶段 1 自动化测试与真机复测记录

### 自动化单测基线（代码冻结基线验证全绿）
- **前端单测**：`npm test`（Node 原生测试运行器 `node --test src/voice/webrtc.test.ts`）— **11 passed, 0 failed**（覆盖 Mesh 成员隔离、Pair-local 代次、早到信令缓冲、Opus 低延迟 SDP Munge、Offer/Answer 单次 Munge、拔麦/拔耳机保护与 `setSinkId("")` 恢复、`evaluateMediaPath` 五态判定）。
- **前端构建**：`npm run build`（`tsc && vite build`）— **通过**（55 modules）。
- **Rust 后端单测**：`cargo test --offline --manifest-path "src-tauri/Cargo.toml"` — **26 passed, 0 failed**（覆盖 `lv2:` 49B/70 字符编解码与 CRC-16 校验、`lv1:` 兼容、`extract_ipv4_prefix_len` 忽略 `/32` 路由、Argon2id 校验与 `Semaphore(2)` 限流、单 IP 指数退避、`128 KiB` 帧上限、`5s` 认证超时、子网准入校验、TLS 1.3 Pinning、快捷键回滚与原子存储）。

### 阶段 1 双机 Radmin 真机复测结果
- [x] **新 UI + 房间密码 + `/32` 子网校验修复跨机复测**：通过
  - 修复 Windows `extract_ipv4_prefix_len` `/32` 主机路由误判后，两台物理分离电脑通过 Radmin VPN 正常建立 TLS 1.3 WSS 握手（含 Argon2id 密码校验与 `lv2:` 70 字符邀请码）及 WebRTC P2P 低延迟语音通话（实测 RTT 约 **48ms**）。
  - 验证媒体路径状态徽标可按需展开查看真实 `localAddress -> remoteAddress` 路径详情，无常驻黄色横幅遮挡。

### 已知环境限制与排障说明
- **系统代理 / TUN 虚拟网卡中途切换**：通话运行期间若中途开启或关闭系统代理 / TUN 虚拟网卡，可能导致 Windows WebView2 底层 ICE 媒体栈状态僵死（无法自动恢复候选收发）。**规避与恢复方式**：保持 Radmin VPN 稳定开启并关闭冲突系统代理后，重启 Rinco 即可恢复正常。

### 待完成的阶段 1 最终门槛验收清单（`v0.2.0-stage1` 封板门槛）
- [ ] **3–4 台真机 1 小时 Radmin 开黑连续通话**：验证 3–4 人全互联 Mesh 音频清晰度、双向波形图、单成员 0%–200% 音量调节与听筒静音（Deafen）正常。
- [ ] **安全拒绝边界实机验证**：验证错误密码拒绝 + 指数退避限流、跨网段/非 Radmin 来源 IP 被 `subnet_denied` 拒绝、房间满员（`max_members`）被 `room_full` 拒绝，且均不泄露成员列表。
- [ ] **单人强退与断网隔离验证**：1 名成员强杀进程或断网后，其余成员通话不中断（现有 `PeerSession` 零重建），并在 15s 心跳超时后自动清理离线成员。
- [ ] **热插拔保护实机验证**：通话中拔出麦克风自动静音并提示 `inputDeviceLost`；拔出耳机/扬声器自动暂停输出并弹出 `OutputDeviceLostModal`，切回系统默认扬声器或新设备后恢复正常出声。
