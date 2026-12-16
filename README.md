<div align="center">

# AGY WebUI

**Zero-dependency, localhost-first WebUI workbench for Antigravity CLI (`agy`)**

3-Engine Hybrid Routing (`ACP` × `Gemini REST API` × `Local LLM`) · 3-Tier Starcloud Memory + AutoDream · Zero-Tunnel Discord Remote Control · Reddit / CDP Radar & Silent Page Reader · Sandboxed Canvas Drawer · Passive Cache TTL Alerts

**English** · [繁體中文](./README.zh-TW.md)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](https://www.python.org/)
[![Dependencies: Zero](https://img.shields.io/badge/Dependencies-Zero_(stdlib)-2ea44f.svg)](#prerequisites)
[![Release](https://img.shields.io/badge/Release-v0.14.2-purple.svg)](./CHANGELOG.md)

</div>

<p align="center">
  <img src="./docs/screenshots/workbench.png" alt="AGY WebUI Main Workbench" width="96%" />
</p>

<details>
<summary><strong>More Screenshots: Modular Settings Center &amp; Quota Analytics Dashboard</strong></summary>
<br/>
<p align="center">
  <img src="./docs/screenshots/settings.png" alt="AGY WebUI Modular Settings & External Dependency Probe" width="48%" />
  <img src="./docs/screenshots/analytics.png" alt="AGY WebUI Quota & Usage Analytics Center" width="48%" />
</p>
</details>

> **Smart Diff Upgrade**: This release includes **3 updated core files** (all other core files are unchanged). See [UPGRADE_GUIDE.md](./UPGRADE_GUIDE.md) for 3-way hash-verified upgrades.

---

## Why AGY WebUI?

AGY WebUI wraps the official **Antigravity CLI (`agy`)** into a fast, modular browser workbench without requiring `pip install`, Node.js, or any frontend build step. Everything runs on pure **Python 3.10+ stdlib** and vanilla HTML/CSS/JS — fast, auditable, and strictly localhost-first.

> **Antigravity ToS & Open-Source Transparency**
> - **Single-User Local Personal Use**: AGY WebUI only launches your locally installed official `agy` CLI (`agy acp`) on `127.0.0.1`. It **never** reads, extracts, proxies, or stores OAuth credentials, and is **not** designed for multi-user quota sharing or reselling.
> - **First Public Clean Release**: This repository is the first public clean open-source release after local iteration through `v0.14.2`. All **34 Python modules** (`30` in `agy_webui/` + `4` in `cdp_core/`) are zero-dependency plain-text source files ready for line-by-line inspection.

### Signature Highlights

- **3-Engine Hybrid Routing (`acp_pool.py` × `gemini_api.py` × `openai_client.py`)**: Seamlessly route tasks across **Antigravity CLI (`agy acp`)**, **Google AI Studio (`Gemini REST API`)**, and **Local OpenAI-Compatible LLMs** (`llama.cpp`, `Ollama`, `LM Studio`) with zero cloud quota on local offload.
- **3-Tier Starcloud Long-Term Memory + AutoDream (`memory_engine.py`)**: Combines a lightweight `MEMORY.md` index, an interactive 3D Starfield memory graph, and searchable topic notes with scheduled **AutoDream** consolidation.
- **Zero-Tunnel Discord Remote Control (`discord_bridge.py`)**: Pure Python stdlib Discord Gateway v10 WebSocket + REST bridge (no public port exposure or ngrok needed), featuring hybrid ambient context listening, owner-only controls, and `AGY_DISCORD_BOT_TOKEN` env injection.
- **Reddit / Multi-Source Radar + Silent Incognito CDP Page Reader (`reddit_radar.py`, `web_search_free.py`, `local_harness.py`, `cdp_core/`)**: Keyless web search, anti-prompt-injection sanitizer, and bundled pure-stdlib Chrome CDP incognito `BrowserContext` page reading (never touches your logged-in Chrome tabs; note: Chrome 136+ requires a dedicated `--user-data-dir` when launching `--remote-debugging-port=9222`).
- **Interactive Sandboxed Canvas Drawer & File Preview Studio (`local_canvas_drawer.js`, `file_preview_studio.js`)**: Render HTML/SVG/Markdown artifacts inside sandboxed iframes without same-origin blob escape, alongside quote annotations and pinned messages.
- **Passive Prompt Cache TTL Estimator & Cold-Start Alerts (`cache_ttl.py`, `analytics_engine.py`)**: Zero probe tokens — passively tracks live cache hit rates, estimates model-family TTL windows, and warns on cache cold-starts or provider TTL drift.
- **12 Modular Extensions** (toggleable in `⚙️ Settings`; starts in a clean neutral workspace by default):
  1. **Analytics & Quota** — multi-window token/quota ledgers, pure tok/s rankings, tool-call & subagent telemetry (with automatic `_redact_secrets()`)
  2. **Background Tasks & Process Monitor** — live ACP/local job tracker and scoped workspace process inspector
  3. **Knowledge Memory** — 3-tier Starcloud memory graph, topic notes, and AutoDream consolidation
  4. **Scheduler & Daily Briefings** — cron-like scheduled tasks, GitHub release/RSS watchers, and automated news digests
  5. **System Overview** — zero-token node health probe, 24h schedule timeline, and storage diagnostics
  6. **Video Prep** — `ffmpeg` 4×3 overview sheets + optional offline CPU speech-to-text (`sherpa-onnx`) & OCR (`rapidocr`)
  7. **Handoff Queue** — structured cross-session MCP task handoff board
  8. **Local OpenAI-Compatible LLM** — connect `llama.cpp`, `Ollama`, or `LM Studio` with workspace-jailed tools
  9. **Free Web Search & CDP Radar** — keyless search + fail-closed incognito CDP community monitoring
  10. **Persona Profiles** — customizable assistant profiles, diaries, and workspace templates
  11. **Multi-Agent Chatrooms** — collaborative multi-model rooms with image/video Range streaming
  12. **Floating Chat Dock** — Messenger-style multi-window side-by-side chat overlay

---

## Architecture

```mermaid
flowchart LR
    UI["Browser UI (Vanilla HTML/CSS/JS + Sandboxed Canvas)"] <-->|"127.0.0.1:8765 + X-AGY-Token"| SRV["agy_webui/server.py (Python stdlib)"]
    SRV <--> ACP["Engine 1: ACP Pool (agy CLI)"]
    SRV <--> GEM["Engine 2: Gemini REST API (gemini_api.py)"]
    SRV <--> LOC["Engine 3: Local LLM (llama.cpp / Ollama / LM Studio)"]
    SRV <--> MEM["3-Tier Starcloud Memory + AutoDream + Cache TTL"]
    SRV <--> WEB["Free Web Search & Fail-Closed Incognito CDP Radar"]
    SRV <--> SCH["Scheduler & Daily Briefings"]
    SRV <--> DC["Zero-Tunnel Discord Bridge (Gateway v10, optional)"]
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

1. **Antigravity CLI (`agy`)** — install from [antigravity.google](https://antigravity.google/) and sign in (verify with `agy --version`).
2. **Python 3.10+** — no `pip install` or Node.js required for core features.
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

Download the latest `agy_webui_shell_v0.14.2_*.zip` from [GitHub Releases](https://github.com/saltfish-OuO/agy-webui/releases), extract it, and run `start_webui.bat` (Windows) or `./start_webui.sh` (Linux/macOS).

Then open **`http://127.0.0.1:8765/`** in your browser. Set `AGY_WEBUI_PORT` to customize the port, or `AGY_DATA_DIR` to customize the local data directory.

### Health Check

```bash
python agy_webui/smoke_test.py
```

---

## Security & Privacy

- Built as a **single-user localhost workbench** (`127.0.0.1`). For remote access, keep loopback binding and use **Tailscale**, **Cloudflare Tunnel + Access**, or **SSH port forwarding** rather than exposing ports directly.
- Defense-in-depth protections include `X-AGY-Token` CSRF + `Host`/`Origin` allowlists, per-hop `3xx` private-IP SSRF guards, 39-key child process env whitelist, `_redact_secrets()` telemetry scrubbing, fail-closed incognito CDP reading, and workspace-jailed local LLM tools.
- See [SECURITY.md](./SECURITY.md) for the full security model and vulnerability reporting, and [LICENSE](./LICENSE) (**Apache-2.0**).

---

## Upgrading & Documentation

- **Agent-assisted customization**: Ask your coding agent to read [AGENT_HANDOFF.md](./AGENT_HANDOFF.md).
- **Non-destructive upgrade** (preserves your `agy_webui/data/`): Follow [UPGRADE_GUIDE.md](./UPGRADE_GUIDE.md) using the SHA-256 manifest in `VERSION.json`.
- **Release notes**: See [CHANGELOG.md](./CHANGELOG.md) (`v0.14.2`, built `2026-12-16 19:06:11`).

> **Note for `<= v0.12.0` users**: Versions `v0.12.0` and earlier had known bugs (scheduler ignoring module toggles, Windows console flash on tool runs, and diary compact misfire). Upgrading to `v0.14.2` is strongly recommended.
