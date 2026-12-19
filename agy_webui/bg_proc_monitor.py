"""Safe dialog-spawned background service inspector & stopper for AGY WebUI.

Zero third-party dependencies (Windows PowerShell CIM + NetTCPConnection).
Strictly scopes to independent background services spawned in conversations or
the workspace (e.g. temporary web/file servers, network proxies, tunnels, media
jobs) and persists their originating conversation (sessionId + title) in
`data/bg_service_origins.json` so Ctrl+F5 reloads never lose attribution.

Never exposes or allows terminating AGY WebUI itself, its ACP engine, MCP
servers, user SSH terminals, or unrelated OS/desktop processes.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from security_utils import build_safe_child_env

_CACHE_TTL_SEC = 2.0
_cache_ts: float = 0.0
_cache_data: dict[str, Any] | None = None
_origin_lock = threading.Lock()
_MAX_ORIGINS = 120
_ORIGIN_TTL_SEC = 7 * 24 * 3600

_SERVICE_EXES = {
    "python.exe",
    "pythonw.exe",
    "py.exe",
    "node.exe",
    "cloudflared.exe",
    "caddy.exe",
    "nginx.exe",
    "php.exe",
    "ruby.exe",
    "go.exe",
}

_MEDIA_JOB_EXES = {
    "ffmpeg.exe",
    "ffprobe.exe",
    "yt-dlp.exe",
    "aria2c.exe",
}

_SERVER_CMD_HINTS = (
    "http.server",
    "simplehttpserver",
    "uvicorn",
    "flask",
    "fastapi",
    "gunicorn",
    "aiohttp",
    "tornado",
    "gradio",
    "streamlit",
    "vite",
    "next dev",
    "next start",
    "webpack",
    "live-server",
    "http-server",
    "fileserver",
    "file_server",
    "webserver",
    "web_server",
    "cloudflared",
    "ngrok",
)

_ALWAYS_EXCLUDE_SUBSTRS = (
    "get-ciminstance win32_process",
    "bg_proc_monitor",
    "agy_webui\\server.py",
    "agy_webui/server.py",
    "start_webui.bat",
)

_SECRET_CLI_RE = re.compile(
    r"(?i)(--(?:api[-_]?key|token|access[-_]?token|auth[-_]?token|secret|password)\s*[=\s]\s*"
    r"|authorization\s*[:=]\s*(?:bearer\s+)?"
    r"|bearer\s+)"
    r"(\"[^\"]+\"|'[^']+'|\S+)"
)


def _mask_secret_cmdline(cmd: str) -> str:
    if not cmd:
        return ""
    return _SECRET_CLI_RE.sub(r"\1***", cmd)


def _get_runtime_proc_lists(data_dir: Path | str | None = None) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Merge default server hints / exclude patterns with optional `profile.json` overrides."""
    hints = list(_SERVER_CMD_HINTS)
    excludes = list(_ALWAYS_EXCLUDE_SUBSTRS)
    try:
        from profile_loader import load_profile
        prof = load_profile(data_dir)
        for key, target in (("bgProcServerHints", hints), ("bgProcExcludeSubstrs", excludes)):
            raw = prof.get(key)
            if isinstance(raw, list):
                for item in raw[:24]:
                    s = str(item or "").strip().lower()
                    if s and s not in target:
                        target.append(s)
    except Exception:
        pass
    return tuple(hints), tuple(excludes)

_SCRIPT_RE = re.compile(r"([A-Za-z0-9_.\-]+\.(?:py|js|mjs|ts))", re.IGNORECASE)
_MODULE_RE = re.compile(r"(?:^|\s)-m\s+([A-Za-z0-9_.\-]+)", re.IGNORECASE)
_PORT_RE = re.compile(r"(?:--port\s+|-p\s+|:\s*|\shttp\.server\s+)(\d{2,5})\b", re.IGNORECASE)

_PS_LIST_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$ports = @{}
try {
  Get-NetTCPConnection -State Listen | ForEach-Object {
    $k = [string]$_.OwningProcess
    if (-not $ports.ContainsKey($k)) { $ports[$k] = @() }
    if ($ports[$k] -notcontains [int]$_.LocalPort) { $ports[$k] += [int]$_.LocalPort }
  }
} catch {}
$procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, CreationDate
$out = foreach ($p in $procs) {
  $pidStr = [string]$p.ProcessId
  $created = $null
  if ($p.CreationDate) {
    try { $created = ([DateTime]$p.CreationDate).ToUniversalTime().ToString('o') } catch {}
  }
  [PSCustomObject]@{
    pid = [int]$p.ProcessId
    ppid = [int]$p.ParentProcessId
    name = [string]$p.Name
    cmd = [string]$p.CommandLine
    ramBytes = [int64]($p.WorkingSetSize)
    createdAt = $created
    ports = if ($ports.ContainsKey($pidStr)) { @($ports[$pidStr] | Sort-Object) } else { @() }
  }
}
$out | ConvertTo-Json -Depth 3 -Compress
"""


def _origin_file(data_dir: Path | str | None) -> Path | None:
    if not data_dir:
        return None
    p = Path(data_dir)
    p.mkdir(parents=True, exist_ok=True)
    return p / "bg_service_origins.json"


def _load_origins(data_dir: Path | str | None) -> list[dict[str, Any]]:
    fp = _origin_file(data_dir)
    if fp is None or not fp.exists():
        return []
    try:
        raw = json.loads(fp.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            return [x for x in raw if isinstance(x, dict)]
    except Exception:
        pass
    return []


def _save_origins(data_dir: Path | str | None, items: list[dict[str, Any]]) -> None:
    fp = _origin_file(data_dir)
    if fp is None:
        return
    try:
        tmp = fp.with_suffix(".tmp")
        tmp.write_text(json.dumps(items[-_MAX_ORIGINS:], ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(fp)
    except Exception:
        pass


def _extract_cmd_tokens(cmd_text: str) -> tuple[list[str], list[int]]:
    scripts = sorted({m.group(1).lower() for m in _SCRIPT_RE.finditer(cmd_text)})
    for m in _MODULE_RE.finditer(cmd_text):
        mod = m.group(1).lower()
        if mod not in scripts:
            scripts.append(mod)
    ports: list[int] = []
    for m in _PORT_RE.finditer(cmd_text):
        try:
            v = int(m.group(1))
            if 80 <= v <= 65535 and v not in ports:
                ports.append(v)
        except Exception:
            pass
    return scripts, ports


def record_session_command(
    data_dir: Path | str | None,
    session_id: str,
    cmd_text: str,
    *,
    session_title: str = "",
    is_daemon: bool = False,
) -> bool:
    """Persist a conversation's command launch so spawned services keep attribution across reloads."""
    sid = str(session_id or "").strip()
    cmd = str(cmd_text or "").strip()
    if not sid or not cmd or data_dir is None:
        return False

    cmd_l = cmd.lower()
    server_hints, exclude_substrs = _get_runtime_proc_lists(data_dir)
    if any(ex in cmd_l.replace("/", "\\") for ex in exclude_substrs):
        return False

    scripts, ports = _extract_cmd_tokens(cmd)
    looks_like_service = (
        is_daemon
        or any(h in cmd_l for h in server_hints)
        or any(x in cmd_l for x in ("ffmpeg", "yt-dlp", "aria2c", "cloudflared", "ngrok"))
        or bool(ports)
        or bool(scripts)
    )
    if not looks_like_service:
        return False

    now = time.time()
    entry = {
        "sessionId": sid,
        "sessionTitle": str(session_title or "").strip()[:120],
        "cmd": _mask_secret_cmdline(cmd)[:600],
        "scripts": scripts[:8],
        "ports": ports[:8],
        "isDaemon": bool(is_daemon),
        "startedAt": now,
    }
    with _origin_lock:
        items = _load_origins(data_dir)
        items = [x for x in items if (now - float(x.get("startedAt") or 0)) < _ORIGIN_TTL_SEC]
        # Deduplicate rapid identical command updates from the same session
        if items and items[-1].get("sessionId") == sid and items[-1].get("cmd") == entry["cmd"] and (now - float(items[-1].get("startedAt") or 0)) < 15.0:
            items[-1] = entry
        else:
            items.append(entry)
        _save_origins(data_dir, items)
    return True


def _parse_iso_ts(raw: str) -> float:
    if not raw:
        return 0.0
    try:
        s = raw.replace("Z", "+00:00")
        return datetime.fromisoformat(s).astimezone(timezone.utc).timestamp()
    except Exception:
        return 0.0


def _match_origin(
    proc_item: dict[str, Any],
    origins: list[dict[str, Any]],
) -> dict[str, Any] | None:
    if not origins:
        return None
    p_cmd = str(proc_item.get("cmd") or "").lower()
    p_scripts, _ = _extract_cmd_tokens(p_cmd)
    p_ports = set(proc_item.get("ports") or [])
    p_ts = _parse_iso_ts(str(proc_item.get("createdAt") or ""))

    best: dict[str, Any] | None = None
    best_score = 0.0
    for rec in reversed(origins):
        score = 0.0
        r_scripts = [str(s).lower() for s in (rec.get("scripts") or [])]
        r_ports = set(int(x) for x in (rec.get("ports") or []) if isinstance(x, (int, float)))
        r_cmd = str(rec.get("cmd") or "").lower()

        if p_scripts and r_scripts and any(s in r_scripts for s in p_scripts):
            score += 5.0
        if p_ports and r_ports and (p_ports & r_ports):
            score += 4.0
        for hint in _SERVER_CMD_HINTS:
            if hint in p_cmd and hint in r_cmd:
                score += 3.0
                break
        if score <= 0.0:
            continue

        r_ts = float(rec.get("startedAt") or 0.0)
        if p_ts > 0 and r_ts > 0:
            dt = abs(p_ts - r_ts)
            if dt <= 20.0:
                score += 4.0
            elif dt <= 120.0:
                score += 2.0
            elif dt <= 3600.0:
                score += 0.5
        if rec.get("isDaemon"):
            score += 0.5

        if score > best_score:
            best_score = score
            best = rec
    return best if best_score >= 4.0 else None


def _run_ps_json(script: str, timeout: float = 6.0) -> list[dict[str, Any]]:
    if os.name != "nt":
        return []
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    cp = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
        creationflags=flags,
    )
    raw = (cp.stdout or "").strip()
    if not raw:
        return []
    data = json.loads(raw)
    if isinstance(data, dict):
        return [data]
    return data if isinstance(data, list) else []


def _collect_ancestor_pids(by_pid: dict[int, dict[str, Any]], start_pid: int) -> set[int]:
    anc: set[int] = set()
    cur = start_pid
    for _ in range(16):
        if cur <= 0 or cur in anc:
            break
        anc.add(cur)
        info = by_pid.get(cur)
        if not info:
            break
        cur = int(info.get("ppid") or 0)
    return anc


def _collect_core_and_acp_pids(
    by_pid: dict[int, dict[str, Any]],
    server_pid: int,
) -> tuple[set[int], set[int]]:
    excluded = _collect_ancestor_pids(by_pid, server_pid)
    acp_pids: set[int] = set()

    for pid, info in by_pid.items():
        name_l = str(info.get("name") or "").lower()
        cmd_l = str(info.get("cmd") or "").lower()
        if name_l in ("agy.exe", "antigravity.exe") or (
            int(info.get("ppid") or 0) == server_pid and "acp" in cmd_l
        ):
            acp_pids.add(pid)
            excluded.add(pid)

    for pid, info in by_pid.items():
        ppid = int(info.get("ppid") or 0)
        cmd_l = str(info.get("cmd") or "").lower()
        if ppid in acp_pids and ("mcp" in cmd_l or "language_server" in cmd_l):
            excluded.add(pid)

    return excluded, acp_pids


def _is_descendant_of(
    by_pid: dict[int, dict[str, Any]],
    pid: int,
    roots: set[int],
) -> bool:
    cur = int((by_pid.get(pid) or {}).get("ppid") or 0)
    seen: set[int] = {pid}
    for _ in range(12):
        if cur <= 0 or cur in seen:
            return False
        if cur in roots:
            return True
        seen.add(cur)
        cur = int((by_pid.get(cur) or {}).get("ppid") or 0)
    return False


def _classify_process(
    p: dict[str, Any],
    *,
    by_pid: dict[int, dict[str, Any]],
    excluded_pids: set[int],
    acp_pids: set[int],
    workspace_hint: str,
    data_dir: Path | None = None,
) -> dict[str, Any] | None:
    pid = int(p.get("pid") or 0)
    if pid <= 4 or pid in excluded_pids:
        return None

    name = str(p.get("name") or "").strip()
    name_l = name.lower()
    cmd = str(p.get("cmd") or "").strip()
    cmd_l = cmd.lower()
    cmd_norm = cmd_l.replace("/", "\\")

    if any(ex in cmd_norm for ex in _ALWAYS_EXCLUDE_SUBSTRS):
        return None

    if name_l in ("cmd.exe", "conhost.exe", "ssh.exe", "powershell.exe", "pwsh.exe", "agy.exe", "antigravity.exe"):
        return None

    raw_ports = p.get("ports")
    if isinstance(raw_ports, (int, float)):
        ports = [int(raw_ports)]
    elif isinstance(raw_ports, list):
        ports = [int(x) for x in raw_ports if isinstance(x, (int, float))]
    else:
        ports = []

    ws_l = workspace_hint.lower().replace("/", "\\") if workspace_hint else ""
    is_in_ws = bool(ws_l and ws_l in cmd_norm)
    is_from_acp = _is_descendant_of(by_pid, pid, acp_pids)
    server_hints, exclude_substrs = _get_runtime_proc_lists(data_dir)
    if any(ex in cmd_norm for ex in exclude_substrs):
        return None
    has_server_hint = any(h in cmd_l for h in server_hints)
    can_kill = bool(is_from_acp or is_in_ws)

    category = ""
    category_label = ""
    icon = "🌐"

    if (is_in_ws or is_from_acp) and (name_l == "cloudflared.exe" or any(k in cmd_l for k in ("ngrok", "cloudflared"))):
        category = "proxy"
        category_label = "網路中轉 / 隧道"
        icon = "🔀"
    elif ports and name_l in _SERVICE_EXES and (is_in_ws or is_from_acp or has_server_hint):
        category = "server"
        if "http.server" in cmd_l or "fileserver" in cmd_l or "file_server" in cmd_l:
            category_label = "檔案 / Web 服務"
            icon = "📂"
        else:
            category_label = "本機 Web 服務"
            icon = "🌐"
    elif name_l in _MEDIA_JOB_EXES and (is_in_ws or is_from_acp):
        category = "job"
        category_label = "轉檔 / 下載任務"
        icon = "🎬"
    elif is_from_acp and name_l in _SERVICE_EXES and (ports or ".py" in cmd_l or ".js" in cmd_l or "-m " in cmd_l):
        category = "dialog"
        category_label = "對話背景服務"
        icon = "⚡"
    else:
        return None

    ram_mb = round(int(p.get("ramBytes") or 0) / (1024 * 1024), 1)

    title = name
    if cmd:
        parts = cmd.replace('"', "").split()
        script_hit = next((tok for tok in parts[1:] if tok.endswith((".py", ".js", ".mjs", ".ts"))), "")
        if script_hit:
            title = f"{Path(script_hit).name} ({name})"
        elif "-m" in parts:
            idx = parts.index("-m")
            if idx + 1 < len(parts):
                title = f"{parts[idx + 1]} ({name})"

    return {
        "pid": pid,
        "ppid": int(p.get("ppid") or 0),
        "name": name,
        "title": title,
        "cmd": _mask_secret_cmdline(cmd)[:500],
        "ramMb": ram_mb,
        "createdAt": p.get("createdAt") or "",
        "ports": ports[:8],
        "category": category,
        "categoryLabel": category_label,
        "icon": icon,
        "sessionId": "",
        "sessionTitle": "",
        "protected": not can_kill,
        "protectReason": "" if can_kill else "非本工作區或對話啟動的行程，僅供檢視",
        "canKill": can_kill,
    }


def list_bg_processes(
    workspace_hint: str = "",
    *,
    data_dir: Path | str | None = None,
    session_title_resolver: Callable[[str], str] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    global _cache_ts, _cache_data
    now = time.time()
    if os.name != "nt":
        return {
            "ok": True,
            "unsupported": True,
            "reason": "Background process monitor is currently supported on Windows only",
            "serverPid": os.getpid(),
            "count": 0,
            "killableCount": 0,
            "processes": [],
            "updatedAt": int(now * 1000),
        }
    if not force and _cache_data is not None and (now - _cache_ts) < _CACHE_TTL_SEC:
        return _cache_data

    server_pid = os.getpid()
    raw_procs = _run_ps_json(_PS_LIST_SCRIPT)
    by_pid = {int(p.get("pid") or 0): p for p in raw_procs if p.get("pid")}
    excluded_pids, acp_pids = _collect_core_and_acp_pids(by_pid, server_pid)

    with _origin_lock:
        origins = _load_origins(data_dir)

    items: list[dict[str, Any]] = []
    for p in raw_procs:
        item = _classify_process(
            p,
            by_pid=by_pid,
            excluded_pids=excluded_pids,
            acp_pids=acp_pids,
            workspace_hint=workspace_hint,
            data_dir=data_dir,
        )
        if item is not None:
            origin = _match_origin(item, origins)
            if origin:
                sid = str(origin.get("sessionId") or "")
                stitle = str(origin.get("sessionTitle") or "")
                if sid and session_title_resolver is not None:
                    try:
                        resolved = str(session_title_resolver(sid) or "").strip()
                        if resolved:
                            stitle = resolved
                    except Exception:
                        pass
                item["sessionId"] = sid
                item["sessionTitle"] = stitle or (sid[:8] if sid else "")
            items.append(item)

    order = {"proxy": 0, "server": 1, "dialog": 2, "job": 3}
    items.sort(key=lambda x: (order.get(x["category"], 9), -len(x["ports"]), -x["ramMb"], x["pid"]))

    result = {
        "ok": True,
        "serverPid": server_pid,
        "count": len(items),
        "killableCount": sum(1 for x in items if x["canKill"]),
        "processes": items[:40],
        "updatedAt": int(now * 1000),
    }
    _cache_ts = now
    _cache_data = result
    return result


def kill_bg_process(
    pid: int,
    workspace_hint: str = "",
    *,
    data_dir: Path | str | None = None,
) -> dict[str, Any]:
    global _cache_ts, _cache_data
    if os.name != "nt":
        return {"ok": False, "unsupported": True, "error": "Stopping background processes is currently supported on Windows only"}
    if not isinstance(pid, int) or pid <= 4:
        return {"ok": False, "error": "無效的 PID"}

    snap = list_bg_processes(workspace_hint=workspace_hint, data_dir=data_dir, force=True)
    target = next((x for x in snap.get("processes", []) if x["pid"] == pid), None)
    if target is None:
        return {"ok": False, "error": f"找不到可停止的對話背景服務 PID {pid}（可能已結束或不在允許清單內）"}
    if target.get("protected") or not target.get("canKill"):
        return {"ok": False, "error": target.get("protectReason") or f"PID {pid} 受保護，禁止停止"}

    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    cp = subprocess.run(
        ["taskkill", "/F", "/T", "/PID", str(pid)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=8.0,
        env=build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
        creationflags=flags,
    )
    _cache_ts = 0.0
    _cache_data = None
    if cp.returncode == 0:
        return {
            "ok": True,
            "pid": pid,
            "title": target.get("title", ""),
            "message": f"已停止背景服務 PID {pid}（{target.get('title', '')}）",
        }
    err_txt = (cp.stderr or cp.stdout or "").strip()
    return {
        "ok": False,
        "pid": pid,
        "error": err_txt or f"taskkill 回傳代碼 {cp.returncode}",
    }
