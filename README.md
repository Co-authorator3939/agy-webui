# AGY WebUI 0.15.0

**Upgrading from 0.14.x?** Back up your installation first. Use a new folder and follow the [migration guide](UPGRADE_V014.md). The previous code remains available on the [0.14 branch](https://github.com/saltfish-OuO/agy-webui/tree/release/v0.14).

[繁體中文與操作步驟](README.zh-TW.md) · [Daily guide](DAILY_GUIDE.md) · [Migration](UPGRADE_V014.md)

A local browser workspace for AGY, Codex CLI and OpenAI-compatible local models. The interface is in Traditional Chinese. Try chat, image attachments, PDF page selection, workspace previews, queued turns, usage reports, schedules and feed monitoring.

**Installation** · Install in a new folder. Read [what changed](CHANGELOG.md) and [privacy notes](SECURITY.md). Desktop users can review AGY child tasks, archive or categorize sessions, save pinned messages as Markdown, browse local skills and move draft cards between chats. The temporary shelf is cleared on reload.

**Privacy changes in 0.15.0.** Web verification requires confirmation. Removing a conversation clears its saved pin text. Archive it or download Markdown first. File forwards now use the Git-ignored attachments directory. Review old copies separately.

**Codex account display.** The desktop quota panel queries the local CLI and may show your ChatGPT email. Use the eye button before screen sharing. After switching accounts, refresh the panel and restart the WebUI once active tasks finish. Existing chat processes may retain the previous login.

**Keep 0.14 installed.** Extract 0.15.0 into a separate writable folder. Both versions share native CLI accounts and history. Avoid operating the same conversation or running duplicate schedules in both versions. Start with a new test conversation.

## Quick start

1. Use Python 3.10 or newer (3.12 recommended). For chat, install and sign in to either `agy` or `codex` on PATH, or configure a local model endpoint under Settings. The CLI and model services are separate downloads. Cloud calls use your provider account.
2. On Windows run `start_webui.bat` and open [the local UI](http://127.0.0.1:7865/). Use `start_webui.bat --port 17865` if the port is busy. Linux users can try `sh start_webui.sh`. Linux desktop integration remains experimental.
3. Keep the terminal open. Finish pending tasks before stopping the server with Ctrl+C. The optional mobile pairing feature needs the packages in `app/requirements-mobile.txt` and a trusted private network.

Keep the desktop service on loopback. Paired devices can read chats and submit work with existing conversation permissions. Check attachments before sending them. Back up the app's `data` folder, its `workspaces` folder (or the original sibling folder for existing preview installations), external projects and native CLI records separately. Do not upload credentials, personal logs or pairing codes in bug reports.

## Engines and privacy

The desktop UI needs only Python 3.10+ and a browser. No pip, npm or build step is required for the desktop UI. For cloud chat, follow the [AGY CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) or [Codex CLI](https://developers.openai.com/codex/cli/) setup, reopen the terminal and verify `agy --version` or `codex --version` before launching.


### Install a CLI

Choose one block for your platform. Skip these steps for local models. Download to an empty directory and inspect the official installer before running it. Follow your organization's script policy.

**Windows PowerShell** · [Codex deployment guide](https://learn.chatgpt.com/docs/enterprise/windows-deployment).

```powershell
# AGY
Invoke-WebRequest -UseBasicParsing -Uri https://antigravity.google/cli/install.ps1 -OutFile .\agy-install.ps1
notepad .\agy-install.ps1
# Run after review
.\agy-install.ps1
```

```powershell
# Codex
Invoke-WebRequest -UseBasicParsing -Uri https://chatgpt.com/codex/install.ps1 -OutFile .\codex-install.ps1
notepad .\codex-install.ps1
# Run after review
.\codex-install.ps1
```

**Linux or macOS**

```sh
# AGY
curl -fsSL https://antigravity.google/cli/install.sh -o agy-install.sh
less agy-install.sh
bash agy-install.sh
```

```sh
# Codex
curl -fsSL https://chatgpt.com/codex/install.sh -o codex-install.sh
less codex-install.sh
sh codex-install.sh
```

Reopen your terminal. Run each command in the row for your CLI and follow the sign-in prompts.

| Engine | Verify | Sign in | Check login |
|---|---|---|---|
| AGY | `agy --version` | `agy login` | `agy login --status` |
| Codex | `codex --version` | `codex login` | `codex login status` |

If the command is missing, try `where.exe codex` on Windows or `command -v codex` on Unix. Substitute `agy` for AGY. Follow the installer's PATH instructions and reopen both the terminal and WebUI. For an npm installation with a blocked PowerShell shim, try `codex.cmd --version` from Command Prompt. Verify the account and send “Reply only OK” in a new chat.

### Local chat and restart

From the same installation run `start_webui.bat --restart` or `sh start_webui.sh --restart` with the original port. Finish all work, clear the queue and stop the mobile listener first. Stop older previews manually. Desktop AGY and Codex can store originals up to 500 MiB each in the workspace. The JSON message limit including inline images is 16 MiB. Read the [security notes](SECURITY.md) before pairing or enabling workspace scripts.

For local chat, load a model and enter its base URL, e.g. `http://127.0.0.1:11434/v1`. Only loopback and private LAN endpoints are accepted. Requests bypass proxies and redirects. Use Default for standard requests. Workspace rules are opt-in. Changing endpoints can send recent chat history to the new service. For authentication set both `AGY_LOCAL_LLM_URL` and `AGY_LOCAL_LLM_API_KEY` in the launch environment. API keys require HTTPS outside loopback. Never include secrets in URLs, reports or screenshots.

Scheduling uses Taipei time by default. Set `AGY_BRIEFING_TZ=local` to use the host time zone. Existing Reddit RSS sources must be replaced with public HTTPS RSS or Atom feeds.

## Build the two archives

From the source directory, run the following with Python 3.10 or newer. The build uses explicit file lists. Distribute only the reviewed ZIP files and their checksums. Keep your working directory and Git history private.

    python -B -S -X utf8 scripts/smoke_test.py
    python -B -X utf8 -m unittest discover -s tests
    python -B -S -X utf8 scripts/build_release.py --source

The user package contains the app, documentation, licenses and a content manifest. The source package adds tests, CI and build scripts. Both are written under `_previews/` in the source directory.

## Compatibility

The optional import wizard previews matching titles, pins and emoji from the 0.14.x data layout before writing. Keep backups. Archive status and workspace ordering can also be imported. Use the separate `--local-chats` import for local messages and supported images. Schedules, credentials, permissions and standalone Claude Code data stay in the old installation. Long-term memory, persona journals, split panes, cross-engine delegation and standalone Claude Code and Gemini REST integrations are outside 0.15.0. Discord supports outbound webhook notifications only.

[License](LICENSE) · [Third-party components](THIRD_PARTY.md)
