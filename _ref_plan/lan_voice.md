# LAN Voice 开发方案书（V1 临时语音房 · 兼容 V2 长期频道演进）

**文档状态：** 可执行工程方案（开发基线）  
**更新日期：** 2026-12-05  
**目标平台：** Windows 10 / Windows 11 (x64)  
**开发工具：** Google Antigravity（分阶段增量开发 + 真机验收）  
**技术栈：** Tauri v2 + Rust + React + TypeScript + Vite + Tailwind CSS + WebView2 WebRTC  

---

## 一、产品演进路线：双模式并存架构

本软件采用**“底层通信引擎统一、上层频道模式并存”**的演进策略：

* **V1（当前开发目标 — 可靠纯语音闭环）**：
  * **核心能力**：无账号建房/进房、Radmin VPN 局域网 WebRTC Mesh 多人语音（设计上限 10 人，发布人数以实测为准）、自由麦 + 独立麦/听筒静音、全局组合键一键静音（Toggle）、独立输入/输出设备选择、TLS 指纹固定与房间密码认证、主动“交接并重连”、系统托盘与独立安装包。
  * **明确不做**：游戏内按住说话（PTT，后续独立立项验证）、文字聊天与 SQLite 7 天同步、自动房主选举、视频/屏幕共享、云服务器。
* **V2（后续叠加 — 常驻秘密基地）**：
  * 在 V1 引擎之上直接叠加**常驻频道（Persistent Channel）**、群友 IP/设备指纹名录自动探测（动态轮值主机）、以及挂载 SQLite 的 **7 天文字聊天双向增量同步**。
* **最终并存形态**：
  * 首页同时保留**「常驻频道列表」**（固定开黑小队一键探测/轮值启动）与**「快速创建临时房」**（拉临时队友开黑，散场即销毁，不暴露常驻频道密码与历史记录）。

> **相比纯防御型草案的三处实战微调**：
> 1. **允许持久化设备证书**：支持“一次性临时证书”与“持久化设备身份证书”两种模式，避免每次重启房主都要全员重新复制 64 位指纹，让“最近房间”真正可用。
> 2. **软化路径检查门禁**：默认进房静音并展示媒体路径状态（已验证 Radmin / 无法确认 / 网络已变更）；当 WebView2 因 mDNS 或统计字段缺失导致“无法确认”时，弹出警告并允许用户手动确认后开麦，避免误锁死麦克风。
> 3. **克制的故障兜底**：静音确认超时时明确提示故障并触发停止本地采集/断开音频会话，不在 V1 编写复杂的动态销毁并重建 WebView 逻辑。

---

## 二、技术架构与项目目录规划

### 2.1 通信拓扑
* **信令与控制面（Rust 层）**：房主启动嵌入式 WSS（TLS 1.3）服务端；成员端通过 Rust `tokio-tungstenite` + `rustls` 连接房主，前端通过 Tauri IPC 收发结构化指令，避免 WebView2 自签名证书与跨域拦截问题。
* **语音媒体面（WebView2 WebRTC Mesh）**：房主同时作为普通语音成员，**不转发音频流量**。所有成员间两两建立 DTLS-SRTP 直连（$N$ 人共 $N(N-1)/2$ 条连接），客户端维护单一本地麦克风采集轨道供所有 PeerConnection 共享。

### 2.2 模块划分与目录结构

Rust 后端精简为 5 个清晰职责模块（4 个业务核心 + 1 个为 V2 预留的存储抽象层），房间成员表由单个 Tokio Actor 任务独占维护，严禁在持有锁期间执行网络 I/O、Argon2id 计算或磁盘读写：

```text
lan-voice/
├── docs/
│   ├── DECISIONS.md          # 协议字段、证书规则与架构决策（变更时更新）
│   ├── PROGRESS.md           # 阶段进度、阻塞项与已知问题
│   └── TESTING.md            # 自动化测试与真机实测记录表
├── src/                      # React + TypeScript 前端
│   ├── ui/                   # 页面与组件 (Home, Room, Settings, Modals)
│   ├── voice/                # WebRTC Mesh 管理器、统一静音控制器、设备管理
│   ├── session/              # Tauri IPC 桥接、房间与成员状态 Store
│   └── settings/             # 偏好设置与诊断导出界面
└── src-tauri/src/            # Rust 后端
    ├── main.rs / lib.rs      # Tauri 入口与 IPC Command 注册
    ├── network/              # 网卡枚举、Radmin 识别、IP 校验、连接诊断
    ├── security/             # TLS 证书管理(临时/持久)、指纹固定、Argon2id + 限流
    ├── room/                 # WSS 服务端/客户端、协议信封路由、Actor 状态机、交接流程
    ├── storage/              # [伏笔3] 存储抽象 Trait + V1 JsonFileStorage 实现
    └── desktop/              # 全局快捷键 Toggle、系统托盘、窗口隐藏/退出生命周期
```

---

## 三、为 V2 预留的三大核心架构伏笔（接口契约）

为确保 V1 完成后无缝接入 V2 的“长期频道 + 轮值主机 + 7 天文字同步”，以下三个设计契约必须在阶段 0/1 即固化到位：

### 伏笔 1：解耦「设备身份证书」与「房间生命周期」

在 `security` 模块中将身份标识拆分为三个独立维度，不再将“重启房主”写死为“身份失效”：

* **`channel_id`（逻辑频道 ID）**：临时房每次建房随机生成；长期频道创建时生成一次并持久保存。
* **`host_instance_id`（单次主持会话 ID）**：每次启动房主服务时新生成，用于区分“房主网络抖动重连”与“房主软件重启”。
* **`CertMode`（证书模式枚举）**：
  * `Ephemeral`（临时房默认）：内存生成临时自签名证书（SAN 包含选定监听 IP），关房即销毁。
  * `PersistentDevice`（常用房主/V2 长期频道）：首次生成设备自签名证书与私钥并安全存放在本地应用数据目录（支持用户在设置中一键重置）；朋友首次核验通过后，本地保存 `{ host_ip, cert_fingerprint, alias }`，后续“最近房间”或 V2 轮值主机探测即可实现免重复核验的一键重连。

**统一邀请码格式（`Base64URL` 编码的 JSON，前缀 `lv1:`）**：

```json
{
  "v": 1,
  "mode": "ephemeral",
  "host": "26.10.0.1",
  "port": 24680,
  "channel_id": "ch_9f8a7b6c",
  "fp": "sha256:4a7d1ed414474e4033ac29ccb8653d9b..."
}
```

*(说明：邀请码默认不含房间密码，密码经可信渠道另行告知；`mode` 字段已为 V2 的 `"persistent"` 留好位置。)*

---

### 伏笔 2：可扩展的 WSS 信令信封与能力协商（`capabilities`）

所有 Rust 客户端与房主之间的 WSS 文本帧必须采用统一版本信封，禁止裸发扁平 JSON：

```json
{
  "v": 1,
  "id": "msg_uuid_optional",
  "type": "auth_hello",
  "payload": {}
}
```

**V1 必须实现的最小消息类型表**：

| 方向 | `type` | 核心 `payload` 字段与用途 |
| :--- | :--- | :--- |
| C → H | `auth_hello` | `{ protocol_version, channel_id, password, local_user_id, nickname, capabilities: ["voice_mesh_v1"] }` |
| H → C | `auth_ok` / `auth_err` | 成功返回 `{ member_session_id, host_instance_id, mode, server_capabilities, members[] }`；失败返回错误码且不泄露成员名单 |
| H → C | `room_state` | 成员加入、离开、房主变更后的权威成员快照 |
| C ↔ H | `rtc_signal` | `{ target_session_id, from_session_id, kind: "offer" \| "answer" \| "ice", data, generation }`（房主强制校验并覆盖 `from_session_id`，防冒充） |
| C ↔ H | `voice_state` | `{ is_mic_muted, is_deafened }`（自报状态，与前端真实接收音量分离显示） |
| H ↔ C | `handover_req` / `handover_invite` | 主动交接请求、确认，以及向全体成员广播新房间邀请码 |
| C ↔ H | `ping` / `pong` | 5 秒心跳，连续 15 秒无响应判定房主信令离线 |

**V2 扩展方式（零破坏升级）**：未来升级 V2 时，只需在 `capabilities` 中追加 `"text_7d_sync_v1"` 和 `"peer_directory_v1"`，并在同一条 WSS 连接上新增 `chat_msg`、`sync_manifest`、`sync_batch`、`peer_list_update` 四类 `type`，V1 底层通信代码无需任何重构。

---

### 伏笔 3：数据层隔离（`StorageBackend` Trait）与 `ChannelMode` 枚举

在 `src-tauri/src/storage/` 中定义与存储介质无关的 Rust Trait，业务层只能通过该接口读写本地状态：

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ChannelMode {
    Ephemeral,   // V1 临时语音房
    Persistent,  // V2 长期常驻频道
}

pub struct SavedChannelEntry {
    pub channel_id: String,
    pub mode: ChannelMode,
    pub display_name: String,
    pub last_host_ip: String,
    pub last_port: u16,
    pub trusted_fingerprints: Vec<TrustedHost>, // V1 存1个房主；V2 自动扩展为群友轮值名单
    pub updated_at: i64,
}

#[async_trait]
pub trait StorageBackend: Send + Sync {
    async fn load_app_config(&self) -> Result<AppConfig, StorageError>;
    async fn save_app_config(&self, cfg: &AppConfig) -> Result<(), StorageError>;
    async fn list_saved_channels(&self) -> Result<Vec<SavedChannelEntry>, StorageError>;
    async fn upsert_saved_channel(&self, entry: SavedChannelEntry) -> Result<(), StorageError>;
    async fn remove_saved_channel(&self, channel_id: &str) -> Result<(), StorageError>;
}
```

* **V1 实现**：编写 `JsonFileStorage`，使用“写临时文件 + 原子重命名”保存带版本号的 `config.json` 与 `channels.json`，损坏时自动回退安全默认值。
* **V2 升级**：新增 `SqliteStorage` 实现同一套 `StorageBackend` Trait 并扩展 `MessageStore` Trait（含 7 天时间窗口过滤与定时物理删除），上层房主与 UI 代码几乎零改动。

---

## 四、关键子系统实现细则

### 4.1 安全、鉴权与防护边界
* **TLS 固定校验**：使用 `rcgen` 生成自签名证书、`rustls` 运行 TLS 1.3 WSS（禁用 0-RTT）。客户端使用自定义 `ServerCertVerifier`：严格校验证书的 SHA-256 指纹与预期一致，同时**必须保留 `rustls` 标准 TLS 握手签名验证**（确保对端确实持有对应私钥）。
* **密码校验与防爆破**：房主建房时生成 16 字节随机盐，使用 Argon2id 在 `tokio::task::spawn_blocking` 中派生验证哈希并仅存内存；限制同时验证并发数（如最多 2 路），单来源 IP 连续失败触发指数退避限流，未认证连接 5 秒超时断开，单条消息上限 128 KiB。
* **日志脱敏**：常规日志严禁输出房间密码、私钥、完整 SDP 与完整邀请码。

### 4.2 网络管理与 WebRTC 媒体路径
* **网卡识别**：使用 Rust 枚举 Windows 网络接口（ID、名称、状态、IPv4）。按适配器名称/描述优先推荐 Radmin VPN 接口，但不硬编码 `26.x.x.x` 规则；默认仅监听选定的具体 IPv4，不监听 `0.0.0.0`。
* **WebRTC 协商规范**：
  * 采用 **Perfect Negotiation** 模式 + **Trickle ICE**，解决双方同时发 Offer 冲突，对早于 RemoteDescription 到达的 ICE 候选进行有界缓冲，并按协商代次（`generation`）丢弃过期候选。
  * V1 基线先配置 `iceServers: []`（无外部 STUN/TURN）。阶段 0 重点实测 Radmin VPN 下 WebView2 是否因 mDNS 导致跨机建连失败；若失败，按“排查防火墙/权限 → 评估受支持 WebView2 配置 → 评估内网轻量 STUN”顺序定位，禁止静默更换技术栈或关闭系统安全策略。
* **路径诊断（软警告模式）**：通过 `RTCPeerConnection.getStats()` 关联 `selectedCandidatePair` 与本地/远端候选地址，在界面清晰展示“语音经 Radmin 验证”“路径无法确认”或“网络已变化”。若路径无法确认，默认保持静音并弹窗提醒，用户可查看详情后手动确认开麦。

### 4.3 音频系统、统一静音控制器与全局热键
* **自由麦与默认静音原则**：加入房间、重连、设备切换或异常恢复后，一律保持麦克风静音，直到用户主动开麦；获取音频轨后先设 `track.enabled = false` 再附加到 PeerConnection，杜绝漏音窗口。
* **统一静音状态机**：界面按钮、系统托盘菜单与全局快捷键全部发送带递增版本号的“设置静音目标状态”指令到前端 `VoiceController`，确认轨道变更后再回写 UI 与托盘图标（本地变更目标 < 100 ms，远端停声目标 < 500 ms）。
* **设备独立选择与保护**：输入通过 `getUserMedia`、输出通过 `HTMLMediaElement.setSinkId()` 独立配置；麦克风拔出自动锁定静音；输出设备拔出暂停房间播放并弹窗选新设备，防止自动切至电脑外放；支持“蓝牙耳机听声 + 独立麦克风说话”组合。
* **全局一键静音（Toggle）**：采用 `tauri-plugin-global-shortcut`，仅响应 `Pressed` 边沿并做防长按重复去重；默认引导用户设置不与游戏冲突的组合键（如 `Ctrl+Shift+M`），注册冲突时报错并保留原键。

### 4.4 房主交接与断线恢复
* **主动“交接并重连”**：原房主选定目标成员 → 目标同意并在本机启动新房主服务（新 `channel_id`、新密码）→ 原房主验证新服务指纹可达后，通过当前信令向全员下发 `handover_invite` → 成员验证并输入新密码进入新房间（初始静音）后断开旧连接 → 原房主看到迁移进度后最后切入或关闭旧房。
* **房主异常离线**：心跳超时（约 15 秒）后界面提示“信令离线，已有语音可能继续”，**不主动销毁尚正常的成员间 WebRTC 通话**。后台有限次尝试重连原房主（严格核验原证书指纹）；若房主已彻底下线，由朋友协商一人新建房间并分享邀请恢复，不做无中心强行合并。

---

## 五、分阶段开发路线与验收门槛

每阶段仅维护三类产出：**可运行代码（含锁文件）**、`docs/PROGRESS.md` 与 `docs/TESTING.md`；架构或协议有变动时才更新 `docs/DECISIONS.md`。

| 阶段 | 核心开发任务 | 强制验收门槛（不通过不进入下一阶段） |
| :--- | :--- | :--- |
| **阶段 0：最小真实原型** | 初始化 Tauri v2 工程；搭好 `network`、`security`（含伏笔 1 双证书模式）、`storage`（伏笔 3 Trait）骨架；跑通 Rust WSS 固定指纹建连（伏笔 2 信封）与双机 WebView2 WebRTC 语音、静音、设备切换、全局 Toggle 与最小调试 UI。 | 两台**不同物理网络、仅经 Radmin VPN 互通**的 Windows 电脑，使用 **release 构建**连续双向通话 30 分钟；真实听清对方声音；验证 `getStats()` 路径；错误证书指纹被拒绝；实测静音延迟与组合键 Toggle 正常。 |
| **阶段 1：基础语音闭环** | 实现 Argon2id 房间密码校验与限流、原子人数上限检查（10 人）、完整 Mesh Perfect Negotiation、单成员断线隔离与 ICE restart、核心三页面（首页、语音房间、设置）。 | 至少 3–4 台独立电脑稳定完成 1 小时实际游戏开黑；错误密码与第 11 人被拒；单人强退或断网重连不影响其余成员通话；设备拔出不漏音、不自动切外放。 |
| **阶段 2：交接与桌面体验** | 实现主动“交接并重连”、房主离线检测与保活提示、系统托盘（关闭窗口区分隐藏与退出、锁屏/休眠自动静音）、配置原子保存、持久化设备证书下的“最近房间”一键重连。 | 主动交接成功及目标不可达/部分失败处理正常；房主强退后已有语音尽可能保持并明确提示；窗口隐藏到托盘仍可正常开闭麦与彻底退出。 |
| **阶段 3：容量与性能验证** | 3–5 台真机（含低配机）实战游戏 1 小时测 CPU/内存/帧时间；启动 10 个真实 WebView2 客户端形成 45 对连接收发测试音频进行实验压测。 | 分开记录“设计上限 10 人”“10 客户端实验负载”“已验证 N 人真机实战”，默认人数上限设为实测 N（允许手动开启 10 人实验模式）；无内存泄漏与持续音频中断。 |
| **阶段 4：打包交付与 V2 准备** | 生成 Windows x64 安装包（含 WebView2 Runtime 检测）、编写极简使用与 Windows 防火墙放行指引、在无开发环境的干净电脑回归冒烟测试。 | 朋友可独立安装、建房、进房、选设备并正常静音开黑；交付支持矩阵与已知限制清单；代码基线打 `v1.0.0` Tag，直接开启 V2 长期频道与 SQLite 7 天文字分支。 |

---

## 六、可直接粘贴进 Antigravity 的「阶段 0 启动指令」

请**不要**把整份长方案一次性丢给 Antigravity 让它自由发挥，直接新建空工作区 `lan-voice`，把下面这段高度聚焦的 **Stage 0 指令** 粘贴进去启动第一关：

```text
你正在协助我开发 Windows 桌面私有语音软件「LAN Voice」（Tauri v2 + Rust + React + TypeScript + Vite + Tailwind CSS + WebView2 WebRTC）。

### 严格执行规则
1. 本轮仅执行【阶段 0：最小真实技术验证原型】，严禁提前编写完整产品 UI、房间密码系统、房主交接或 SQLite 数据库。
2. 先检查本地环境（Node.js、Rust、Tauri CLI），在根目录创建 `docs/DECISIONS.md`、`docs/PROGRESS.md`、`docs/TESTING.md` 骨架并列出阶段 0 文件清单，等我确认后再开始写代码。
3. 不得用模拟数据冒充 WebRTC 音频，不得用 Chrome 浏览器替代 Tauri WebView2 验收，不得关闭 TLS 校验或启用 `--disable-web-security`。
4. 遇到未验证行为或无法满足的要求，如实报告并给出证据与备选方案。

### 阶段 0 核心目标与架构伏笔要求
1. **目录结构**：按 `src-tauri/src/{network, security, room, storage, desktop}` 与 `src/{ui, voice, session, settings}` 组织代码。
2. **伏笔 1（证书与身份解耦）**：在 `security` 模块使用 `rcgen` + `rustls` 实现 TLS 1.3 WSS 服务端与客户端。支持 `CertMode::Ephemeral` 与 `CertMode::PersistentDevice` 两种证书生成模式（阶段 0 先完成二者接口并默认使用持久化设备证书以便测试重连）。客户端自定义 `ServerCertVerifier` 固定校验邀请中的 SHA-256 证书指纹，并严格保留标准 TLS 握手签名校验。
3. **伏笔 2（可扩展信令信封）**：WSS 消息统一使用 `{ "v": 1, "id": "...", "type": "...", "payload": {} }` 格式；握手消息包含 `capabilities: ["voice_mesh_v1"]` 与分离的 `channel_id` / `host_instance_id`。阶段 0 实现基础的 `hello`、`room_state`、`rtc_signal`（支持 `offer`/`answer`/`ice` 转发与 `generation` 字段）和 `ping`/`pong`。
4. **伏笔 3（存储抽象层）**：在 `storage` 模块定义 `ChannelMode { Ephemeral, Persistent }` 枚举与 `StorageBackend` trait，并用原子写入的 `JsonFileStorage` 实现配置与最近房间保存。
5. **网络与 WebRTC 最小通话验证**：
   - `network` 模块枚举本机 Windows IPv4 网卡并优先标记 Radmin VPN 适配器（不硬编码 `26.x.x.x`），允许用户选择监听网卡并生成包含 `v, mode, host, port, channel_id, fp` 的 `lv1:` 邀请码。
   - 前端 `voice` 模块实现基于 WebView2 的双机 WebRTC 音频直连（`iceServers: []`、Trickle ICE、Perfect Negotiation）、初始默认麦克风静音（`track.enabled = false` 挂轨）、独立输入/输出设备选择（`setSinkId`），以及通过 `getStats()` 读取并展示 `selectedCandidatePair` 路径状态与收发字节数。
   - `desktop` 模块集成 `tauri-plugin-global-shortcut` 实现一个防重复触发的组合键一键静音（Toggle），并同步更新前端调试 UI。
6. **最小调试页面**：单页即可，包含网卡选择、启动房主/复制邀请码、粘贴邀请码加入、设备选择、静音按钮、快捷键设置、连接日志与 WebRTC `getStats()` 诊断面板。

### 阶段 0 验收准备
代码编译通过并能产出 release 构建后，请给我列出具体的两台 Windows 电脑 Radmin 实机测试步骤清单（覆盖：30 分钟通话、错误证书指纹拒绝、mDNS/ICE 候选观察、静音响应与组合键 Toggle），以便我真机测试并把结果回填到 `docs/TESTING.md`。
```