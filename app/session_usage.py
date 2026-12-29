"""Read the latest local counters for one Codex thread. No cloud requests."""
import argparse
from datetime import datetime, timezone, timedelta
import json
import os
from pathlib import Path
import sys
import time

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.providers.sessions_index import _find_codex_rollout, SAFE_SID_RE
from app.providers.usage import codex_usage
from app.providers.quota import get_codex_quota

TAIPEI = timezone(timedelta(hours=8))


def read_context(sid):
    path = _find_codex_rollout(sid)
    if not path:
        return {}
    with path.open("rb") as stream:
        end = stream.seek(0, 2)
        stream.seek(max(0, end - 4194304))
        rows = stream.read(4194304).splitlines()
    for line in reversed(rows):
        if len(line) > 131072 or not any(t in line for t in (b'"token_count"', b'"compacted"', b'"context_compacted"')):
            continue
        try:
            row = json.loads(line)
            p = row.get("payload") or {}
            if row.get("type") == "compacted":
                return {"compact": True}
            if row.get("type") != "event_msg":
                continue
            if p.get("type") == "context_compacted":
                return {"compact": True}
            if p.get("type") == "token_count":
                stats = codex_usage(p.get("info"))
                if stats.get("ctxUsed") is not None:
                    return stats
        except (AttributeError, TypeError, ValueError):
            continue
    return {}


def snapshot(sid, quota_reader=get_codex_quota):
    if not SAFE_SID_RE.fullmatch(sid):
        raise ValueError("無效的 Codex 對話 ID")
    try:
        ctx = read_context(sid)
    except OSError:
        ctx = {}
    try:
        quota = quota_reader()
    except (OSError, ValueError, TypeError, OverflowError):
        quota = {}
    now = time.time()
    data = {"time": datetime.fromtimestamp(now, TAIPEI).strftime("%Y-%m-%d %H:%M"),
            "ctxUsed": ctx.get("ctxUsed"), "ctxMax": ctx.get("ctxMax"), "compact": bool(ctx.get("compact")),
            "sampledAt": quota.get("sampledAt")}
    for key in ("fiveH", "week"):
        reset, value = quota.get(key+"ResetAt"), quota.get(key)
        if type(reset) is int and reset <= now:
            value = None
        data[key] = value if type(value) in (int,float) and 0 <= value <= 100 else None
        data[key+"ResetAt"] = reset
    return data


def status(data):
    used, cap = data["ctxUsed"], data["ctxMax"]
    ctx = "壓縮後待取樣" if data["compact"] else "待取樣"
    if used is not None:
        ctx = f"{used}/{cap} ({100*used/cap:.1f}%)" if cap else str(used)

    def remaining(key):
        value, reset = data[key], data[key+"ResetAt"]
        if value is None:
            return "待取樣"
        suffix = ""
        if reset:
            when = datetime.fromtimestamp(reset, TAIPEI)
            suffix = f" ({when:%m/%d %H:%M} 重置)"
        return f"剩 {value:g}%" + suffix

    stamp = data.get("sampledAt")
    sample = " · 額度樣本 "+datetime.fromtimestamp(stamp, TAIPEI).strftime("%m/%d %H:%M") if stamp else ""
    return (f"[系統狀態 · AGY-v2] 台北 {data['time']} | Context 上次 {ctx} | "
            f"5H {remaining('fiveH')} | 週 {remaining('week')}{sample}"
            " | 本機查詢腳本 AGY_V2_USAGE_SCRIPT")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="唯讀查詢 Codex 本機用量")
    parser.add_argument("--session", default=os.getenv("CODEX_THREAD_ID", ""))
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    if not SAFE_SID_RE.fullmatch(args.session):
        parser.error("請提供 --session 對話ID，或在 Codex 對話內執行")
    data = snapshot(args.session)
    print(json.dumps(data) if args.json else status(data))
