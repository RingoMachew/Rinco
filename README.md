# Rinco 1.0.0

Rinco 是 Windows x64 上的私有语音开黑工具。所有人先加入同一局域网或同一虚拟局域网，再用邀请码开聊。房主托管信令，语音经 WebRTC 点对点直连，信令使用 TLS 1.3 和完整证书指纹固定。项目无需账号、公网中心服务器或媒体中继。

- 快速通话与固定频道，含房主最多 10 人，支持房间密码、好友免密与主动交接。
- 麦克风、听筒和成员独立音量控制，支持热插拔保护、全局静音快捷键和断线恢复。
- 本地音频与受支持 Windows 版本上的程序音频共享，支持独立立体声音轨、按需收听及第三路共享波形。
- 房内聊天支持 Emoji、`@` 提及、图片和文件。好友名片、备注和专属音量保存在本机。
- 中英文界面、四套主题、自定义头像和入场音效、托盘以及诊断报告。

## 下载与安装

在项目发布页查找 v1.0.0 的 `Rinco_1.0.0_x64-setup.exe`。在 Windows 10/11 x64 上运行安装程序，按提示补装 WebView2，启动后从「快速通话」开房或粘贴好友发来的邀请码。首次建房遇到防火墙提示时，按使用指南放行 Rinco。[项目发布页](https://github.com/RingoMachew/Rinco/releases) · [中文使用指南](docs/USER_GUIDE.md)

开发者本地打包后的安装程序位于 `src-tauri/target/release/bundle/nsis/Rinco_1.0.0_x64-setup.exe`。同一构建还会生成可直接运行的 `src-tauri/target/release/rinco.exe`，需已安装 WebView2。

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

开发契约、验证结果和历史里程碑分别记录在 [DECISIONS.md](docs/DECISIONS.md)、[TESTING.md](docs/TESTING.md) 与 [PROGRESS.md](docs/PROGRESS.md)。
