# Security Policy

## Security Model

AGY WebUI is designed as a **single-user, localhost-first (`127.0.0.1`) developer workbench** with defense-in-depth protections built in:

- **Loopback-Only by Default**: Non-loopback binding (`--host 0.0.0.0`) is refused at startup unless `AGY_ALLOW_REMOTE=1` is explicitly set. There is no built-in multi-user login screen.
- **Recommended Remote Access**: If you need to access AGY WebUI from another device (e.g., phone or laptop), keep `--host 127.0.0.1` and place it behind an authenticated private tunnel rather than exposing ports directly (when fronting with a reverse-proxy/tunnel domain, pass `--allow-host <domain>` or set `AGY_ALLOW_HOSTS=<domain>` so `Host`/`Origin` validation accepts that hostname):
  - **Tailscale** (`tailscale serve` / Tailnet-only access)
  - **Cloudflare Tunnel + Cloudflare Access** (Zero Trust email/OTP policy)
  - **SSH local port forwarding** (`ssh -L 8765:127.0.0.1:8765 <host>`)
- **CSRF, Origin & Browser Isolation**:
  - All state-changing `POST` endpoints require a per-session `X-AGY-Token` header and validate `Host` / `Origin` against localhost (plus any hostnames explicitly allowlisted via `--allow-host` or `AGY_ALLOW_HOSTS`).
  - Global responses enforce `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
  - Uploaded/previewed `.svg`, `.html`, `.xml`, and `.mhtml` files are forced to `Content-Disposition: attachment` + `Content-Security-Policy: sandbox` on raw media endpoints, and rendered inside sandboxed iframes without same-origin blob escape.
- **SSRF & Network Guards**:
  - Outbound fetchers (free web search, RSS/release scheduler, radar, Discord attachment downloader) enforce per-hop `3xx` redirect private-IP blocking (`HTTPRedirectHandler`) and response byte caps.
  - Silent CDP page reading requires an isolated incognito `BrowserContext` (fail-closed; never falls back to shared logged-in Chrome tabs) and re-validates post-navigation URLs.
  - Discord bridge `[[HISTORY]]` queries enforce same-guild / no-DM isolation, Discord CDN-only attachment downloads, and fail-closed empty `allowedChannelIds`.
- **Child Process & Secret Hygiene**:
  - ACP CLI child processes receive a strict environment variable whitelist (39 core system keys + `AGY_` / `GEMINI_` / `GOOGLE_` prefixes, explicitly excluding `AGY_DISCORD_BOT_TOKEN`).
  - Analytics tool-call and subagent detail APIs pass through `_redact_secrets()` before returning previews to the browser.
  - Local LLM file tools are jailed to the active workspace via `is_relative_to()` with sensitive secret file blocking (`AGY_LOCAL_UNSAFE_FS=1` to opt out); `run_command` defaults to a shell-free read-only command whitelist (`AGY_LOCAL_ALLOW_SHELL=1` to opt out).
  - Never commit `agy_webui/data/`, `.env`, `local_provider.json`, `gemini_api_config.json`, `discord_config.json`, or API keys. Prefer environment variables (e.g., `AGY_DISCORD_BOT_TOKEN`, which is kept out of plaintext disk saves).

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public issue with exploit details. Instead, use GitHub Private Vulnerability Reporting (Security Advisories) or contact the repository maintainer privately with reproduction steps.
