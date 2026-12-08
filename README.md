# Rinco 1.0.0

**English** | [简体中文](README.zh-CN.md)

Rinco is a private LAN & Virtual-LAN voice chat desktop app for Windows x64. Everyone joins the same local network or virtual LAN (such as Radmin VPN, Tailscale, ZeroTier, EasyTier, or WireGuard) and connects directly with an invite code. The host runs room signaling and in-room chat over TLS 1.3 with full 256-bit SHA-256 certificate fingerprint pinning, while audio streams travel peer-to-peer over WebRTC (`iceServers: []`). No accounts, no public central servers, and no media relays required.

## Core Features

- **Quick Call & Persistent Channels**: Full-mesh voice for up to 10 members (including the host), Argon2id memory-only room passwords, live friend password bypass, and guided host handover.
- **Full Audio Control & Device Protection**: Inline microphone/speaker pickers, 0%–200% input gain, master volume, per-member voice volume, hot-unplug protection, global mute shortcut, and automatic reconnection / ICE recovery.
- **Independent Stereo Audio Sharing**: Opt-in listening (muted by default to avoid interruptions) with a dedicated 3rd real-time waveform, local audio playlists (MP3/WAV/M4A/MP4), and Windows WASAPI process-loopback app audio capture with zero local echo.
- **In-Room Chat & Serverless Friends**: Unicode Emoji, `@` member mentions (`@all`), encrypted chunked image (≤ 4 MiB) & file (≤ 16 MiB) transfers kept in memory, plus signed `rncf:` friend cards with local notes and per-friend volume memory.
- **Desktop Polish**: English / Simplified Chinese hot-switching, 4 themes (`Midnight`, `Paper`, `Cyber`, `Arcane`), custom circular-cropped avatars and join sounds, custom right-click context menus, system tray, lock-screen auto-mute, and live diagnostics.

## Preview

### Quick Call (Midnight Theme)
![Quick Call](docs/assets/preview-quick-call.jpg)

### Persistent Channels
![Persistent Channels](docs/assets/preview-channels.png)

### Voice Room, Audio Sharing & In-Room Chat
![Voice Room, Audio Sharing and In-Room Chat](docs/assets/preview-voice-room.jpg)

### Live Diagnostics (Paper Theme)
![Live Diagnostics in Paper Theme](docs/assets/preview-diagnostics-paper.jpg)

## Download & Installation

1. Grab `Rinco_1.0.0_x64-setup.exe` for `v1.0.0` from the [GitHub Releases](https://github.com/RingoMachew/Rinco/releases) page.
2. Run the installer on Windows 10/11 x64 (WebView2 Runtime is bundled on Windows 11 and bootstrapped automatically on Windows 10 if missing).
3. Launch Rinco, start a room from **Quick Call** or **Persistent Channels**, or paste a friend's invite code to join.
4. When Windows Defender Firewall prompts on first host start, allow Rinco on both **Private** and **Public** networks (virtual LAN adapters are often classified as Public).

For detailed walkthroughs and troubleshooting, see the [User Guide (Chinese)](docs/USER_GUIDE.md).

When building locally from source, the NSIS installer is generated at `src-tauri/target/release/bundle/nsis/Rinco_1.0.0_x64-setup.exe`, alongside the standalone executable `src-tauri/target/release/rinco.exe` (requires WebView2 Runtime).

## Local Development

Prerequisites: Node.js 24, npm, Rust MSVC toolchain (`x86_64-pc-windows-msvc`), Visual Studio C++ Build Tools, Windows SDK, and Microsoft Edge WebView2 Runtime. Run all commands from the repository root (offline Rust tests require cached locked crates; the first NSIS build may download Tauri's NSIS tooling):

```powershell
npm ci
npm run tauri dev
npm test
npm run build
cargo test --offline --manifest-path "src-tauri/Cargo.toml"
git diff --check
npm run tauri build
```

## Documentation

- [User Guide (简体中文)](docs/USER_GUIDE.md)
- [Engineering Decisions & Protocol Contracts](docs/DECISIONS.md)
- [Testing & Verification Records](docs/TESTING.md)
- [Development Progress & Milestones](docs/PROGRESS.md)
