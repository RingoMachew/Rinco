# Rinco 1.0.0

[English](README.md) | **简体中文**

Rinco 是 Windows x64 上的私有语音开黑工具。所有人先加入同一局域网或同一虚拟局域网（如 Radmin VPN、Tailscale、ZeroTier、EasyTier、WireGuard），再用邀请码直接开聊。房主托管信令与房内聊天，信令使用 TLS 1.3 与完整 256-bit SHA-256 证书指纹固定，语音经 WebRTC 点对点直连（`iceServers: []`）。无需账号、公网中心服务器或媒体中继。

## 核心特性

- **快速通话与固定频道**：含房主最多 10 人全互联语音，支持 Argon2id 纯内存房间密码、好友实时免密与房主主动交接。
- **一体化音频控制与设备保护**：底栏直控麦克风/扬声器切换、0%–200% 输入增益、主输出音量与单成员独立音量，支持热插拔保护、全局静音快捷键和断线自愈。
- **独立立体声音轨共享**：默认静默的按需「接入共享音频」机制与同行第三路实时波形图，支持本地音频歌单（MP3/WAV/M4A/MP4）与受支持 Windows 版本上的 WASAPI 进程级程序音频捕获（无本机回声）。
- **房内聊天与零服务器好友**：支持 Unicode Emoji、`@` 成员提及（`@所有人`）、加密分片图片（≤ 4 MiB）与文件（≤ 16 MiB）纯内存暂存；签名 `rncf:` 好友名片、备注和专属音量保存在本机。
- **桌面体验打磨**：中英文通话中热切换、四套主题（`Midnight` / `Paper` / `Cyber` / `Arcane`）、圆形裁剪头像与自定义入场音效、自定义右键菜单、系统托盘、锁屏自动静音及实时诊断面板。

## 界面预览

### 快速通话（Midnight 深色主题）
![快速通话](docs/assets/preview-quick-call.jpg)

### 固定频道
![固定频道](docs/assets/preview-channels.png)

### 语音房间、共享音频与房内聊天
![语音房间、共享音频与房内聊天](docs/assets/preview-voice-room.jpg)

### 实时诊断监控（Paper 浅色主题）
![实时诊断监控](docs/assets/preview-diagnostics-paper.jpg)

## 下载与安装

在 [项目发布页](https://github.com/RingoMachew/Rinco/releases) 查找 `v1.0.0` 的 `Rinco_1.0.0_x64-setup.exe`。在 Windows 10/11 x64 上运行安装程序，按提示补装 WebView2，启动后从「快速通话」或「固定频道」开房，或粘贴好友发来的邀请码加入。首次建房遇到 Windows 防火墙提示时，请同时勾选专用网络与公用网络放行，详见 [中文使用指南](docs/USER_GUIDE.md)。

开发者本地打包后的安装程序位于 `src-tauri/target/release/bundle/nsis/Rinco_1.0.0_x64-setup.exe`。同一构建还会生成可直接运行的 `src-tauri/target/release/rinco.exe`（需已安装 WebView2）。

## 本地开发

准备 Node.js 24、npm、Rust MSVC 工具链、Visual Studio C++ Build Tools、Windows SDK 和 WebView2。以下命令从仓库根目录运行。Cargo 离线测试需要已缓存锁定的依赖，首次 NSIS 打包可能需要下载 Tauri 的打包工具。

```powershell
npm ci
npm run tauri dev
npm test
npm run build
cargo test --offline --manifest-path "src-tauri/Cargo.toml"
git diff --check
npm run tauri build
```

## 相关文档

- [中文使用指南](docs/USER_GUIDE.md)
- [开发契约与架构决策 (DECISIONS.md)](docs/DECISIONS.md)
- [测试与验证记录 (TESTING.md)](docs/TESTING.md)
- [历史里程碑与进度 (PROGRESS.md)](docs/PROGRESS.md)
