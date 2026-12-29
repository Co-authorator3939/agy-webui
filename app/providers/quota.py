"""Lightweight live account & quota reader for AGY / Codex / Strata."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from app.providers.sessions_index import ANTIGRAVITY_ROOT, CODEX_SESSIONS_ROOT
from app.providers.strata import StrataProvider

AGY_QUOTA_SNAPSHOTS = Path(__file__).resolve().parents[2] / "data" / "quota_snapshots.jsonl"
AGY_LOG_ROOT = ANTIGRAVITY_ROOT / "log"
EMAIL_RE = re.compile(r"\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")


def _read_last_jsonl(path: Path) -> dict[str, Any]:
    try:
        if not path.is_file():
            return {}
        size = path.stat().st_size
        with path.open("rb") as f:
            if size > 8192:
                f.seek(size - 8192)
            chunk = f.read().decode("utf-8", errors="replace")
        for line in reversed(chunk.splitlines()):
            if line.strip():
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if isinstance(obj, dict):
                    return obj
    except Exception:
        pass
    return {}


def _detect_agy_email() -> str:
    """Read current logged-in email from recent acp-server logs (zero-token, no secrets)."""
    if not AGY_LOG_ROOT.is_dir():
        return "AGY 帳號"
    try:
        logs = sorted(AGY_LOG_ROOT.glob("acp-server-*.log"), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        return "AGY 帳號"
    for lp in logs[:6]:
        try:
            size = lp.stat().st_size
            with lp.open("rb") as f:
                head = f.read(min(size, 65536)).decode("utf-8", errors="replace")
                tail = ""
                if size > 65536:
                    f.seek(max(0, size - 65536))
                    tail = f.read(65536).decode("utf-8", errors="replace")
            for block in (tail, head):
                for line in reversed(block.splitlines()):
                    low = line.lower()
                    if any(k in low for k in ("oauth", "authenticated", "account", "email", "user")):
                        m = EMAIL_RE.search(line)
                        if m:
                            return m.group(1)
        except OSError:
            continue
    return "AGY 帳號"


def _agy_usage():
    exe = shutil.which("agy")
    if not exe:
        raise FileNotFoundError("agy")
    proc = subprocess.run(
        [exe, "-p", "/usage", "--output-format", "json", "--print-timeout", "10s"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={**os.environ, "AGY_CLI_DISABLE_AUTO_UPDATE": "true"},
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=15, check=True)
    groups = json.loads(proc.stdout)["command"]["data"]["groups"]
    pools = {}
    for group in groups:
        name = str(group.get("name", "")).lower()
        if "argon" in name:
            continue
        pool = "claude" if "claude" in name or "gpt" in name else "gemini" if "gemini" in name else None
        if not pool:
            continue
        for bucket in group.get("buckets") or []:
            key = {"weekly": "w", "5h": "h5"}.get(bucket.get("window"))
            value = bucket.get("remaining_fraction")
            if key and type(value) in (int, float) and 0 <= value <= 1:
                row = pools.setdefault(pool, {})
                row[key] = round(value * 100, 2)
                row[key+"Reset"] = bucket.get("reset_time")
    if not pools:
        raise ValueError("No supported quota windows")
    return {"at": datetime.now().astimezone().isoformat(), "pools": pools}


def _agy_window(pool, now):
    row = {}
    for key, field in (("w", "week"), ("h5", "fiveH")):
        value = pool.get(key)
        row[field] = value if type(value) in (float, int) and 0 <= value <= 100 else None
        reset = pool.get(key+"Reset")
        if not reset:
            continue
        try:
            stamp = int(datetime.fromisoformat(reset.replace("Z", "+00:00")).timestamp())
        except (ValueError, OSError, OverflowError, AttributeError, TypeError):
            continue
        if stamp > 0:
            row[field+"ResetAt"] = stamp
            if stamp <= now:
                row[field] = None
    return row


_agy_lock = threading.Lock()
_agy_cache = None


def get_agy_quota(force=False) -> dict[str, Any]:
    """Share a single CLI sample across tabs. Never send raw CLI output to the browser."""
    global _agy_cache
    email = _detect_agy_email()
    with _agy_lock:
        cache = _agy_cache if _agy_cache and _agy_cache["account"] == email else None
        ttl = 5 if force else 15 if cache and cache["stale"] else 45
        if not cache or time.monotonic() - cache["checked"] >= ttl:
            try:
                snap, stale = _agy_usage(), False
            except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
                snap = cache["snap"] if cache else _read_last_jsonl(AGY_QUOTA_SNAPSHOTS)
                stale = True
            _agy_cache = cache = dict(account=email, checked=time.monotonic(), snap=snap, stale=stale)
    snap = cache["snap"]
    pools = snap.get("pools")
    pools = pools if isinstance(pools, dict) else {}
    now = time.time()
    result = dict(provider="agy", account=email, plan=snap.get("plan") or "",
                  updatedAt=snap.get("at") or "", stale=cache["stale"],
                  source="snapshot" if cache["stale"] else "cli")
    for key in ("gemini", "claude"):
        result[key] = _agy_window(pools[key] if isinstance(pools.get(key), dict) else {}, now)
    return result


_lock = threading.Lock()
_live = None


def _limits(raw, stamp, source):
    if not isinstance(raw, dict) or raw.get("limitId", raw.get("limit_id")) not in (None, "codex"):
        return None
    data = dict(plan=raw.get("planType") or raw.get("plan_type") or "",
                sampledAt=stamp, source=source)
    for name in ("primary", "secondary"):
        window = raw.get(name)
        if not isinstance(window, dict):
            continue
        minutes = window.get("windowDurationMins", window.get("window_minutes"))
        key = "fiveH" if minutes == 300 else "week" if minutes == 10080 else None
        used = window.get("usedPercent", window.get("used_percent"))
        if key and type(used) in (int, float) and 0 <= used <= 100:
            data[key] = round(100 - used, 1)
            until = window.get("resetsAt", window.get("resets_at"))
            if type(until) is int and 0 < until < 10**11:
                data[key + "ResetAt"] = until
    return data if "fiveH" in data or "week" in data else None


def observe_codex_limits(raw):
    global _live
    with _lock:
        data = _limits(raw, time.time(), "cli")
        if data:
            _live = data


def _rollout_sample(path):
    # Bound I/O even with large inline images. Skip partial writes and bad rows.
    with path.open("rb") as stream:
        end = stream.seek(0, 2)
        stream.seek(max(0, end - 4 * 1024 * 1024))
        for line in reversed(stream.read(4 * 1024 * 1024).splitlines()):
            if b'"token_count"' not in line or len(line) > 128 * 1024:
                continue
            try:
                event = json.loads(line)
                payload = event.get("payload")
                if event.get("type") != "event_msg" or payload.get("type") != "token_count":
                    continue
                stamp = datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00")).timestamp()
                if stamp > time.time() + 60:
                    continue
                result = _limits(payload.get("rate_limits"), stamp, "rollout")
                if result:
                    return result
            except (ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError):
                continue


def _local_sample():
    with _lock:
        latest = _live
    try:
        files = sorted(CODEX_SESSIONS_ROOT.rglob("rollout-*.jsonl"),
                       key=lambda p: p.stat().st_mtime_ns, reverse=True)
        for path in files[:5]:
            try:
                if latest and path.stat().st_mtime < latest["sampledAt"]:
                    continue
                data = _rollout_sample(path)
                if data and (not latest or data["sampledAt"] > latest["sampledAt"]):
                    latest = data
            except OSError:
                continue
    except OSError:
        pass
    return latest


# Serialize sidebar probes across tabs. Chat telemetry never waits on this lock.
_probe_lock = threading.Lock()
_codex_cache = None
_PROBE_ERRORS = (OSError, RuntimeError, subprocess.SubprocessError, ValueError, TypeError, AttributeError)


def _login_revision():
    # Metadata only. CLI keyring users may have no auth file.
    try:
        st = (CODEX_SESSIONS_ROOT.parent / "auth.json").stat()
        return st.st_mtime_ns, st.st_ino, st.st_size
    except OSError:
        return None


def _read_account():
    from .acp_client import AcpProcess

    client = AcpProcess("codex")
    try:
        client.ensure_started(str(Path.home()), account_only=True)
        def read():
            result = client.rpc("account/read", {"refreshToken": False}, timeout=3)
            if "account" not in result:
                raise ValueError("missing account")
            return result["account"]

        account = read()
        if account is None:
            return dict(account="Codex 未登入", status="signedOut")
        mode = account.get("type")
        if mode != "chatgpt":
            return (dict(account="Codex API Key", status="apiKey") if mode == "apiKey"
                    else dict(account="Codex CLI", status="unsupported"))
        email, plan = account.get("email"), account.get("planType")
        info = dict(account=email if isinstance(email, str) and 0 < len(email) <= 320 else "ChatGPT",
                    plan=plan if isinstance(plan, str) and len(plan) <= 32 else "",
                    status="limitsUnavailable")
        try:
            result = client.rpc("account/rateLimits/read", {}, timeout=7)
            buckets = result.get("rateLimitsByLimitId") or {}
            raw = buckets.get("codex")
            if raw is None:
                legacy = result.get("rateLimits") or {}
                if not buckets or legacy.get("limitId") == "codex":
                    raw = legacy
            sample = _limits(raw, time.time(), "account")
        except _PROBE_ERRORS:
            sample = None
        if read() != account:
            return dict(account="Codex CLI", status="changed")
        if sample:
            sample.update(info, status="ready")
            return sample
        return info
    finally:
        client.close()


def invalidate_codex_account():
    global _codex_cache
    with _probe_lock:
        _codex_cache = (0, None, dict(account="Codex CLI", status="changed"))


def _sidebar_sample(force):
    global _codex_cache
    before = _codex_cache
    with _probe_lock:
        revision = _login_revision()
        if _codex_cache:
            checked, previous, sample = _codex_cache
            ttl = 5 if force else 45 if sample["status"] == "ready" else 15
            expired = any(sample.get("sampledAt", 0) < sample.get(k + "ResetAt", float("inf")) <= time.time()
                          for k in ("fiveH", "week"))
            # Coalesce simultaneous reads even on clocks with coarse resolution.
            if (revision == previous and sample["status"] != "changed" and
                    (before is not _codex_cache or (time.monotonic() - checked < ttl and not expired))):
                return sample
        try:
            sample = _read_account()
        except _PROBE_ERRORS:
            sample = dict(account="Codex CLI", status="unavailable")
        if revision != _login_revision():
            sample = dict(account="Codex CLI", status="changed")
        _codex_cache = (time.monotonic(), revision, sample)
        return sample


def get_codex_quota(*, force=None, allow_history=True) -> dict[str, Any]:
    """Only sidebar reads (explicit force flag) may start a native process."""
    cache = _codex_cache
    if force is not None:
        latest = _sidebar_sample(force)
    elif cache is None:
        latest = _local_sample() if allow_history else None
    else:
        checked, revision, sample = cache
        # Never mix an old worker or rollout with the CLI login shown in the UI.
        latest = sample if revision == _login_revision() and time.monotonic() - checked < 300 else None
    snapshot = dict(provider="codex", account="Codex CLI", plan="", fiveH=None, week=None,
                    updatedAt="", source="")
    if latest:
        snapshot.update(latest)
        if "sampledAt" not in latest:
            return snapshot
        snapshot["updatedAt"] = datetime.fromtimestamp(latest["sampledAt"]).astimezone().isoformat()
        now = time.time()
        for key, seconds in (("fiveH", 18000), ("week", 604800)):
            if now >= latest.get(key + "ResetAt", latest["sampledAt"] + seconds):
                snapshot[key] = None
    return snapshot


def get_strata_quota(strata: StrataProvider) -> dict[str, Any]:
    h = strata.health()
    return {
        "provider": "strata",
        "account": "本地模型",
        "plan": "0 雲端額度",
        "online": h["online"],
        "latencyMs": h["latencyMs"],
        "model": h["model"],
        "models": h.get("models", []),
        "contexts": h.get("contexts", {}),
    }
