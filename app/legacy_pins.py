"""One-time local import. No legacy paths are served or accepted over HTTP."""
import json
import re
from pathlib import Path
from app.providers import sessions_index as idx

ARCHIVE = Path(__file__).resolve().parents[1] / "data" / "imported_pins.json"


def pins(sid):
    if ARCHIVE.is_file():
        return json.loads(ARCHIVE.read_text("utf8")).get(sid, [])
    return []


def norm(text):
    return "".join(text.split())


def _agy_logged_preview(preview):
    """Reproduce AGY's 2 KiB head and tail only when both UTF-8 edges are intact."""
    edge = 2048
    try:
        data = preview.encode("utf-8")
        omitted = len(data) - 2 * edge
        if omitted > 0:
            marker = f"\n<truncated {omitted} bytes>\n"
            return data[:edge].decode("utf-8") + marker + data[-edge:].decode("utf-8")
    except UnicodeError:
        pass
    return None


def match(sid, old, provider="agy"):
    """Require a unique match across all native pages, including repeated minutes."""
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", sid):
        return []
    reader = {"agy": idx.read_agy_history, "codex": idx.read_codex_history}[provider]
    wanted = {}
    for i, pin in enumerate(old):
        if not isinstance(pin, dict):
            continue
        role, ts, preview = (pin.get(k) for k in ("role", "time", "preview"))
        if role not in ("user", "ai", "assistant") or not isinstance(ts, str):
            continue
        if not re.fullmatch(r"[0-9]{2}:[0-9]{2}", ts) or not isinstance(preview, str):
            continue
        text = norm(preview).rstrip("…")
        if text:
            speaker = "user" if role == "user" else "assistant"
            logged = _agy_logged_preview(preview) if provider == "agy" and speaker == "assistant" else None
            wanted.setdefault((speaker, ts), []).append((i, text, logged))
    if not wanted:
        return []
    found = {}
    before = ""
    while True:
        rows, stats = reader(sid, before=before)
        for row in rows:
            ref = row.get("historyId")
            candidates = wanted.get((row.get("role"), row.get("ts")))
            if not ref or not candidates:
                continue
            raw = row.get("text") or ""
            content = norm(raw)
            for i, text, logged in candidates:
                normal = content == text or (len(text) >= 24 and content.startswith(text))
                if not normal and raw != logged:
                    continue
                if i in found:
                    found[i] = None
                else:
                    found[i] = dict(fp="h:"+ref, historyId=ref, historyEnd=row["historyEnd"],
                                    role=row["role"], imageCount=len(row.get("images", [])),
                                    ts=row["ts"], snippet=raw[:72]+("…" if len(raw)>72 else ""))
        before = stats.get("nextCursor")
        if not before:
            break
    unique = {}
    for i in sorted(found):
        item = found[i]
        if item:
            unique.setdefault(item["historyId"], item)
    return list(unique.values())


if __name__=="__main__":
    import sys
    sessions=json.loads(Path(sys.argv[1]).read_text("utf-8-sig"))["sessions"]
    imported={sid:match(sid,items) for sid,items in sessions.items() if re.fullmatch("[a-zA-Z0-9_-]{1,80}",sid)}
    for sid,items in imported.items():
        for x in items:
            data=idx.pinned_context("agy",sid,x["historyId"],x["historyEnd"],"", "preview")
            print(x["ts"],x["role"],data["messages"][data["focus"]]["imageCount"])
    if "--save" in sys.argv:
        with ARCHIVE.open("x", encoding="utf8") as out:
            json.dump(imported,out)
