<div align="center">

# AGY WebUI

**Zero-dependency, localhost-first WebUI workbench for Antigravity CLI (`agy`)**

ACP multi-session chat · Free web search & CDP radar · Scheduled briefings · Local OpenAI-compatible LLMs · Zero-dependency Discord bridge

**English** · [繁體中文](./README.zh-TW.md)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](https://www.python.org/)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-Zero_(stdlib)-2ea44f.svg)](#prerequisites)
[![Release](https://img.shields.io/badge/Release-v0.14.1-purple.svg)](./CHANGELOG.md)

</div>

---

## Why AGY WebUI?

AGY WebUI wraps the **Antigravity CLI (`agy`)** into a fast, modular browser workbench without requiring `pip install`, Node.js, or any frontend build step. Everything runs on pure **Python 3.10+ stdlib** and vanilla HTML/CSS/JS, designed to stay fast, auditable, and strictly localhost-first.

### Key Features

- **Zero External Dependencies**: Runs out of the box on Python 3.10+ stdlib with zero npm/bundler overhead and zero external CDN calls.
- **ACP Multi-Session Chat Workbench**: Parallel conversation sessions, streaming reasoning & tool-call cards, rich file preview studio, pinned messages, quote annotations, and slash commands (`/compact`, `/usage`, etc.).
- **12 Modular Extensions** (toggleable in `⚙️ Settings`; starts in a clean neutral workspace by default):
  1. **Analytics & Quota** — token/quota usage charts, tool-call and subagent telemetry (with automatic secret redaction)
  2. **Background Tasks & Process Monitor** — live ACP/local job tracker and scoped workspace process inspector
  3. **Knowledge Memory** — local searchable memory store across sessions
  4. **Scheduler & Daily Briefings** — cron-like scheduled tasks, GitHub release/RSS watchers, and automated news digests
  5. **System Overview** — health checks, storage diagnostics, and dependency probe
  6. **Video Prep** — `ffmpeg` frame extraction + optional offline CPU speech-to-text (`sherpa-onnx`) & OCR (`rapidocr`)
  7. **Handoff Queue** — structured cross-session task queue
  8. **Local OpenAI-Compatible LLM** — connect `llama.cpp`, `Ollama`, or `LM Studio` with workspace-jailed tools
  9. **Free Web Search & CDP Radar** — keyless web search + headless/incognito Chrome CDP radar for community monitoring
  10. **Persona Profiles** — customizable assistant profiles and workspace templates
  11. **Multi-Agent Chatrooms** — collaborative multi-model rooms with media support
  12. **Floating Chat Dock** — quick side-by-side chat overlay
- **Zero-Dependency Discord Bridge**: Pure Python stdlib Discord Gateway v10 + REST bridge (disabled by default until configured; supports `AGY_DISCORD_BOT_TOKEN`).
- **Defense-in-Depth Localhost Security**: `127.0.0.1`-only binding by default, `X-AGY-Token` CSRF + `Host`/`Origin` validation, per-hop `3xx` private-IP SSRF guard, 39-key child process env whitelist, `_redact_secrets()` output scrubbing, and workspace-jailed local LLM tools.

---

## Architecture

```mermaid
flowchart LR
    UI["Browser UI (Vanilla HTML/CSS/JS)"] <-->|"127.0.0.1:8765 + X-AGY-Token"| SRV["agy_webui/server.py (Python stdlib)"]
    SRV <--> ACP["ACP Pool (agy CLI)"]
    SRV <--> LOC["Local LLM Client (llama.cpp / Ollama / LM Studio)"]
    SRV <--> WEB["Free Web Search & Incognito CDP Radar"]
    SRV <--> SCH["Scheduler & Daily Briefings"]
    SRV <--> DC["Discord Bridge (Gateway v10, optional)"]
    SRV <--> DATA["agy_webui/data/ (Local State, Git-ignored)"]
```

---

## Platform Support

| Platform | Status | Notes |
| --- | --- | --- |
| **Windows 10 / 11** | ✅ Tested | Primary development & daily-driver platform (`start_webui.bat`) |
| **Linux** | 🧪 Experimental | POSIX-hardened (`start_webui.sh`, no Win32 import crashes); feedback & PRs welcome! |
| **macOS** | ⚪ Untested | Should work on Python 3.10+ (`start_webui.sh`), but not yet verified on real hardware |

---

## Prerequisites

1. **Antigravity CLI (`agy`)** installed and signed in (verify with `agy --version`).
2. **Python 3.10+** (no `pip install` or Node.js required for core features).
3. **Optional external tools** (not bundled; core chat works 100% without them):
   - **Video frame extraction (`videoPrep`)** — `ffmpeg`:
     - Windows: `winget install Gyan.FFmpeg`
     - Ubuntu/Debian: `sudo apt install ffmpeg`
     - macOS: `brew install ffmpeg`
   - **Fast full-text search** — `ripgrep` (`rg`):
     - Windows: `winget install BurntSushi.ripgrep.MSVC`
     - Ubuntu/Debian: `sudo apt install ripgrep`
     - macOS: `brew install ripgrep`
   - **Offline CPU Video ASR / OCR (zero cloud quota)** — `pip install sherpa-onnx` and `pip install rapidocr Pillow` (gracefully skipped when absent).
   - **Local LLM** — any OpenAI-compatible server (`llama.cpp`, `Ollama`, `LM Studio`), zero-local-first (cloud features work identically without it).

Open `⚙️ Settings` in the WebUI to view live dependency status via the built-in dependency probe.

---

## Quick Start

### Option 1: Git Clone

```bash
git clone https://github.com/saltfish-OuO/agy-webui.git
cd agy-webui
```

- **Windows**: Double-click `start_webui.bat`, or run:
  ```powershell
  python agy_webui/server.py --cwd "<your-workspace-path>" --port 8765
  ```
- **Linux / macOS**:
  ```bash
  chmod +x start_webui.sh
  ./start_webui.sh
  ```

### Option 2: Download Release Archive

Download the latest `agy_webui_shell_v0.14.1_*.zip` from [GitHub Releases](https://github.com/saltfish-OuO/agy-webui/releases), extract it, and run `start_webui.bat` (Windows) or `./start_webui.sh` (Linux/macOS).

Then open **`http://127.0.0.1:8765/`** in your browser. Set `AGY_WEBUI_PORT` to customize the port, or `AGY_DATA_DIR` to customize the local data directory.

### Health Check

```bash
python agy_webui/smoke_test.py
```

---

## Security & Privacy

- Built as a **single-user localhost workbench** (`127.0.0.1`). For remote access, keep loopback binding and use **Tailscale**, **Cloudflare Tunnel + Access**, or **SSH port forwarding** rather than exposing ports directly.
- Local LLM file tools default to workspace-only access and read-only whitelisted commands.
- See [SECURITY.md](./SECURITY.md) for the full security model and vulnerability reporting, and [LICENSE](./LICENSE) (**Apache-2.0**).

---

## Upgrading & Documentation

- **Agent-assisted customization**: Ask your coding agent to read [AGENT_HANDOFF.md](./AGENT_HANDOFF.md).
- **Non-destructive upgrade** (preserves your `agy_webui/data/`): Follow [UPGRADE_GUIDE.md](./UPGRADE_GUIDE.md) using the SHA-256 manifest in `VERSION.json`.
- **Release notes**: See [CHANGELOG.md](./CHANGELOG.md) (`v0.14.1`, built `2026-12-16 05:22:21`).

> **Note for `<= v0.12.0` users**: Versions `v0.12.0` and earlier had known bugs (scheduler ignoring module toggles, Windows console flash on tool runs, and diary compact misfire). Upgrading to `v0.14.1` is strongly recommended.
