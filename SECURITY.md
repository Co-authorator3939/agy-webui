# Security Policy

## Security Model

AGY WebUI is designed as a **single-user, localhost-only (`127.0.0.1`) developer workbench**:

- **No built-in multi-user login**: Do **not** bind `--host 0.0.0.0` or expose the server directly to the public internet without an external authentication proxy (e.g., Cloudflare Access, Tailscale, or reverse proxy with auth). Non-loopback binding is blocked by default unless `AGY_ALLOW_REMOTE=1` is explicitly set.
- **CSRF & Origin Protection**: State-changing `POST` endpoints require `X-AGY-Token` and validate `Host`/`Origin` headers against localhost.
- **Local LLM Tool Sandbox**: Local model file tools are restricted to the active workspace directory by default (`AGY_LOCAL_UNSAFE_FS=1` to opt out), and `run_command` is restricted to a safe read-only command whitelist by default (`AGY_LOCAL_ALLOW_SHELL=1` to opt out).
- **Secrets & Tokens**: Never commit `agy_webui/data/`, `.env`, `discord_config.json`, or API keys. Prefer environment variables (such as `AGY_DISCORD_BOT_TOKEN`) when possible.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public issue with exploit details. Instead, use GitHub Private Vulnerability Reporting (Security Advisories) or contact the repository maintainer directly with reproduction steps.
