"""Unified cross-provider session index, local-timezone formatting & history reader.

Read-only over native AGY & Codex storage; converts all UTC timestamps to local time
and cleanly restores AGY + Codex + Strata turns, reasoning, tools, and Ctx/cache stats.
"""
from __future__ import annotations

from functools import lru_cache
import hashlib
import hmac
import json
from .usage import agy_usage, codex_usage
from .sequence import append
from .media import images_in, raster, tool_preview
import os
import re
import shutil
import sqlite3
import stat
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

ANTIGRAVITY_ROOT = Path.home() / ".gemini" / "antigravity-cli"
BRAIN_ROOT = ANTIGRAVITY_ROOT / "brain"
CONVERSATIONS_ROOT = ANTIGRAVITY_ROOT / "conversations"
SUMMARIES_DB = ANTIGRAVITY_ROOT / "conversation_summaries.db"
CODEX_SESSIONS_ROOT = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"

SAFE_SID_RE = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")
SCHED_TRIGGER_RE = re.compile(r"^現在是\s*20\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2}\s*[（(]觸發")

INTERNAL_PREFIXES = (
    "你是「AutoDream 記憶整合引擎」",
    "你是友善精練的繁體中文（台灣用語）隨堂解惑（/btw）助手",
    "你是友善精練的繁體中文（台灣用語）技術與語言解說助手",
)

# Structured legacy background jobs. Match the task and model markers,
# without shipping individual nicknames or full private system prompts.
LEGACY_JOB = re.compile(
    r"^(?:你是.{2}的(?: \d[A-Z] \S{2})?早報(?:值班)?編輯"
    r"|你正在參加「(?:Gemini )?[四五六]\S{2}(?:小圓桌會議|每日\S{2}茶話會)」"
    r"|你是 [^\r\n]{1,6} (?:4[HAC]|3\.8F) \S{1,3}（Gemini (?:4 (?:Hydrogen|Argon|Carbon)|3\.8 Flash)）"
    r"|你是「(?:.{2}側寫分析師|自我畫像執筆模式)」"
    r"|【貓.聊天室】)"
)

CODEX_SYSTEM_USER_PREFIXES = (
    "# AGENTS.md instructions",
    "<environment_context>",
    "<permissions instructions>",
    "<collaboration_mode>",
    "<turn_aborted>",
    "<INSTRUCTIONS>",
)


def to_local_str(raw: str, fmt: str = "%Y-%m-%d %H:%M") -> str:
    """Convert ISO-8601 UTC/offset string into local machine time."""
    s = str(raw or "").strip()
    if not s or s.startswith("0001-"):
        return ""
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        # Handle fractional seconds > 6 digits (nanoseconds from Go/Rust logs)
        iso = re.sub(r"(\.\d{6})\d+", r"\1", iso)
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone().strftime(fmt)
    except Exception:
        return s.replace("T", " ")[:16]


def _norm_ws(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    if s.startswith("file://"):
        p = unquote(urlparse(s).path or "")
        if os.name == "nt" and len(p) >= 3 and p[0] == "/" and p[2] == ":":
            p = p[1:]
        s = p
    try:
        return str(Path(s).resolve())
    except OSError:
        return str(Path(s))


def _is_internal(text: str) -> bool:
    t = (text or "").strip()
    if not t:
        return False
    return t.startswith(INTERNAL_PREFIXES) or bool(SCHED_TRIGGER_RE.match(t) or LEGACY_JOB.match(t))


def _peek_agy_first_user(sid: str) -> str:
    tp = BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"
    if not tp.is_file() or tp.is_symlink():
        return ""
    try:
        with tp.open("r", encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if i > 40:
                    break
                if '"USER_INPUT"' not in line:
                    continue
                obj = json.loads(line)
                if obj.get("type") != "USER_INPUT":
                    continue
                raw = str(obj.get("content") or "")
                m = USER_REQ_RE.search(raw)
                txt = (m.group(1) if m else raw.split("<ADDITIONAL_METADATA>")[0]).strip()
                first = next((ln.strip() for ln in txt.splitlines() if ln.strip()), "")
                if first:
                    return first[:80]
    except Exception:
        pass
    return ""


def _recent_model(path, fallback):
    try:
        with path.open("rb") as f:
            end = f.seek(0, 2)
            f.seek(max(0, end - 65536))
            for line in reversed(f.read(65536).splitlines()):
                if b'"model"' not in line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(row, dict):
                    continue
                source = row.get("payload") if row.get("type") == "turn_context" else row if row.get("type") == "PLANNER_RESPONSE" else None
                if isinstance(source, dict) and isinstance(source.get("model"), str) and source["model"]:
                    return source["model"][:120]
    except OSError:
        pass
    return fallback


def _stamp(path):
    st = path.stat()
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


@lru_cache(maxsize=384)
def _agy_summary(path, sid, stamp):
    return _peek_agy_first_user(sid), _recent_model(path, "AGY")


def list_agy_sessions(default_cwd: str = "", keep=()) -> list[dict[str, Any]]:
    if not SUMMARIES_DB.is_file():
        return []
    out: list[dict[str, Any]] = []
    con = None
    try:
        con = sqlite3.connect(f"file:{SUMMARIES_DB}?mode=ro", uri=True, timeout=2.0)
        con.create_function("retained",1,lambda sid:int(sid in keep))
        rows = con.execute(
            """SELECT conversation_id, title, preview, step_count, last_modified_time,
                      workspace_uris, parent_conversation_id, nesting_depth,
                      COALESCE(counts.n,0)
               FROM conversation_summaries main
               LEFT JOIN (SELECT parent_conversation_id AS owner, COUNT(*) AS n
                          FROM conversation_summaries WHERE parent_conversation_id <> ''
                          GROUP BY parent_conversation_id) counts ON counts.owner=main.conversation_id
               WHERE COALESCE(parent_conversation_id,'')='' AND COALESCE(nesting_depth,0)=0
               ORDER BY retained(conversation_id) DESC, last_modified_time DESC LIMIT ?""", (300+len(keep),)
        ).fetchall()
    except Exception:
        return []
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass

    for sid, raw_title, preview, steps, updated, ws_json, parent_id, depth, children in rows:
        sid = str(sid or "")
        if not SAFE_SID_RE.match(sid):
            continue
        if parent_id or int(depth or 0) > 0:
            continue
        brain_dir = BRAIN_ROOT / sid
        conv_pb = CONVERSATIONS_ROOT / f"{sid}.pb"
        if not brain_dir.exists() and not conv_pb.exists():
            continue
        tp = brain_dir / ".system_generated" / "logs" / "transcript.jsonl"
        try:
            first_user, model = _agy_summary(tp, sid, _stamp(tp))
        except OSError:
            first_user, model = "", "AGY"
        if _is_internal(first_user) or _is_internal(str(raw_title or "")) or _is_internal(str(preview or "")):
            continue
        title = str(raw_title or "").strip() or first_user or (str(preview or "").splitlines()[0][:60] if preview else f"AGY {sid[:8]}")
        if title.lower() in ("", "ending current session", "/compact", "/status"):
            title = first_user or f"AGY {sid[:8]}"
        cwd = default_cwd
        if ws_json:
            try:
                arr = json.loads(ws_json)
                if isinstance(arr, list) and arr:
                    cwd = _norm_ws(str(arr[0])) or default_cwd
            except Exception:
                cwd = _norm_ws(str(ws_json)) or default_cwd
        local_ts = to_local_str(str(updated or ""))
        if not local_ts:
            try:
                local_ts = time.strftime("%Y-%m-%d %H:%M", time.localtime(tp.stat().st_mtime))
            except OSError:
                pass
        out.append({
            "id": sid,
            "provider": "agy",
            "title": title[:80],
            "cwd": cwd,
            "updatedAt": local_ts,
            "model": model,
            "steps": int(steps or 0), "childCount": children,
        })
    return out


def _find_codex_rollout(sid: str) -> Path | None:
    if not CODEX_SESSIONS_ROOT.is_dir():
        return None
    if not SAFE_SID_RE.fullmatch(sid):
        return None
    for fp in CODEX_SESSIONS_ROOT.rglob(f"rollout-*-{sid}.jsonl"):
        if fp.is_file():
            return fp
    return None


def _original(text):
    # Only strip the workbench's versioned status line, not user-authored telemetry.
    return re.sub(r"^\[系統狀態 · AGY-v2\] [^\r\n]{1,600}\r?\n---(?:\r?\n|$)", "", text, count=1)


def _extract_codex_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    parts: list[str] = []
    for blk in content or []:
        if isinstance(blk, dict) and blk.get("type") in ("input_text", "output_text", "text") and blk.get("text"):
            parts.append(str(blk["text"]))
    return "\n".join(parts).strip()


@lru_cache(maxsize=128)
def _codex_summary(fp, stamp, default_cwd):
    # Cache only immutable fields, never caller-owned dictionaries or transcript bytes.
    sid = ""
    cwd = default_cwd
    title = ""
    model = "Codex"
    with fp.open("r", encoding="utf-8", errors="replace") as f:
        for i, line in enumerate(f):
            if i > 80 or (sid and title and model != "Codex"):
                break
            if not line.strip():
                continue
            obj = json.loads(line)
            typ = obj.get("type")
            payload = obj.get("payload") or {}
            if typ == "session_meta":
                sid = str(payload.get("id") or "")
                if payload.get("cwd"):
                    cwd = _norm_ws(str(payload["cwd"]))
            elif typ == "turn_context" and payload.get("model"):
                model = str(payload["model"])
            elif typ == "event_msg" and payload.get("type") == "user_message" and not title:
                msg = _original(str(payload.get("message") or "").strip())
                if msg:
                    title = msg.splitlines()[0][:64]
            elif typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "user" and not title:
                t = _original(_extract_codex_text(payload.get("content")))
                if t and not any(t.startswith(p) for p in CODEX_SYSTEM_USER_PREFIXES):
                    title = t.splitlines()[0][:64]
    return sid, cwd, title, _recent_model(fp, model)


def list_codex_sessions(default_cwd: str = "", keep=()) -> list[dict[str, Any]]:
    files = []
    for folder, dirs, names in os.walk(CODEX_SESSIONS_ROOT):
        dirs[:] = [d for d in dirs if not _is_reparse_or_link(Path(folder) / d)]
        for name in names:
            if not (name.startswith("rollout-") and name.endswith(".jsonl")):
                continue
            fp = Path(folder) / name
            try:
                if not _is_reparse_or_link(fp):
                    files.append((fp, _stamp(fp)))
            except OSError:
                continue
    files.sort(key=lambda pair: pair[1][3], reverse=True)
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    suffixes=tuple("-"+sid+".jsonl" for sid in keep)
    for i,(fp, stamp) in enumerate(files):
        if i>=60 and not fp.name.endswith(suffixes):
            continue
        try:
            sid, cwd, title, model = _codex_summary(fp, stamp, default_cwd)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        if not sid or sid in seen:
            continue
        seen.add(sid)
        mtime = time.strftime("%Y-%m-%d %H:%M", time.localtime(stamp[3] / 1e9))
        out.append({
            "id": sid,
            "provider": "codex",
            "title": title or f"Codex {sid[:8]}",
            "cwd": cwd,
            "updatedAt": mtime,
            "model": model,
        })
    return out


def _agy_content(value):
    images = list(images_in(value))
    if isinstance(value, (dict, list)):
        parts = value if isinstance(value, list) else [value]
        return _extract_codex_text(parts), images
    return ("" if images else str(value or "")), images


def agy_checkpoint(obj):
    typ = obj.get("type")
    return (typ in ("CONTEXT_COMPACTED", "COMPACTION_COMPLETED") or
            (typ == "CHECKPOINT" and obj.get("status") in (None, "DONE", "completed")) or
            (typ == "COMPACTION_UPDATE" and obj.get("status") == "completed"))


def agy_transcript(sid):
    return BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"


def agy_tail_position(sid):
    try:
        return agy_transcript(sid).stat().st_size
    except FileNotFoundError:
        return 0
    except OSError:
        return None


def agy_turn_reports(sid, offset, text, expected=None):
    """Only use a single matching, newly appended turn. Never attribute the previous sample."""
    if offset is None or not text.strip():
        return []
    try:
        with agy_transcript(sid).open("rb") as stream:
            stream.seek(offset)
            raw = stream.read(4*1024*1024+1)
        if len(raw) > 4*1024*1024:
            return []
        rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
        if not rows or not all(isinstance(o, dict) for o in rows):
            return []
        users = [i for i, o in enumerate(rows) if o.get("type") == "USER_INPUT"]
        if len(users) != 1:
            return []
        body, _ = _agy_content(rows[users[0]].get("content"))
        match = USER_REQ_RE.search(body)
        prompt = match.group(1) if match else body.split("<ADDITIONAL_METADATA>")[0]
        if prompt.strip().replace("\r\n","\n") != text.strip().replace("\r\n","\n"):
            return []
        reports = []
        for obj in rows[users[0]+1:]:
            if agy_checkpoint(obj):
                reports.append(dict(type="compacted", summaryChars=len(str(obj.get("content") or ""))))
            elif obj.get("type") == "PLANNER_RESPONSE":
                counters = agy_usage(obj)
                if not counters:
                    return []
                if isinstance(obj.get("model"), str):
                    counters["model"] = obj["model"]
                reports.append(dict(type="usage", stats=counters))
        if reports and expected is not None and reports[-1]["type"] == "usage":
            last = reports[-1]["stats"]
            if expected not in (last["ctxUsed"], last["inputTokens"]):
                return []
        return reports
    except (OSError, ValueError, TypeError, RecursionError):
        return []


def _compaction(messages, stats, ts):
    if stats.get("compact") == "completed":
        return
    stats["compact"] = "completed"
    stats["priorCtx"] = stats.get("priorCtx", stats.get("ctxUsed"))
    stats["ctxUsed"] = None
    messages.append({"role": "system", "text": "上下文已壓縮", "ts": ts})


def _record_call(stats, counters):
    if not counters:
        return
    if counters.get("ctxUsed") is not None:
        stats.pop("compact", None)
        stats.pop("priorCtx", None)
    stats.update(counters)
    calls = stats.setdefault("calls", [])
    calls.append(dict(model=stats.get("model"), at=stats.get("lastReplyTs"), **counters))
    if len(calls) > 32:
        del calls[0]


def read_agy_history(sid: str, limit: int = 36, before: str = "") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    tp = BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"
    stats: dict[str, Any] = {"model": "", "ctxUsed": None, "ctxMax": None, "cacheHitPct": None, "lastReplyTs": None, "totalMessages": 0}
    if not tp.is_file():
        return [], stats
    messages: list[dict[str, Any]] = []
    cur_assistant: dict[str, Any] | None = None
    media_left = 24 * 1024 * 1024
    records, cursor = _recent_records(tp, max(10, min(200, int(limit or 36))), before, agy=True)
    for obj in records:
        typ = str(obj.get("type") or "")
        ts = to_local_str(str(obj.get("created_at") or obj.get("timestamp") or ""), "%H:%M")
        if typ == "USER_INPUT":
            cur_assistant = None
            raw, images = _agy_content(obj.get("content"))
            if not images and isinstance(obj.get("media"), list):
                import base64
                root = BRAIN_ROOT / sid / ".user_uploaded"
                for item in obj["media"][:32]:
                    if not isinstance(item, dict) or not isinstance(item.get("uri"), str):
                        continue
                    try:
                        path = Path(item["uri"]).resolve()
                        if path.parent != root.resolve() or root.resolve().parent != (BRAIN_ROOT / sid).resolve():
                            continue
                        if not path.is_file() or path.stat().st_size > min(media_left, 12*1024**2):
                            continue
                        data = path.read_bytes()
                        media_left -= len(data)
                        im = raster(base64.b64encode(data).decode(), item.get("mime_type"))
                        if im:
                            images.append(im)
                    except (ValueError, OSError, RuntimeError):
                        continue
            m = USER_REQ_RE.search(raw)
            txt = (m.group(1) if m else raw.split("<ADDITIONAL_METADATA>")[0]).strip()
            if txt or images:
                messages.append({**_position(obj), "role": "user", "text": txt, "ts": ts, "images": images})
                if txt == "/compact" and not images:
                    stats["compact"] = "requested"
                    stats["priorCtx"] = stats.get("priorCtx", stats.get("ctxUsed"))
                    stats["ctxUsed"] = None
        elif agy_checkpoint(obj):
            _compaction(messages, stats, ts)
            stats["summaryChars"] = len(str(obj.get("content") or ""))
            cur_assistant = None
        elif typ == "PLANNER_RESPONSE":
            if obj.get("model"):
                stats["model"] = str(obj["model"])
            raw_dt = str(obj.get("created_at") or obj.get("timestamp") or "")
            if raw_dt:
                try:
                    iso = raw_dt[:-1] + "+00:00" if raw_dt.endswith("Z") else raw_dt
                    iso = re.sub(r"(\.\d{6})\d+", r"\1", iso)
                    stats["lastReplyTs"] = int(datetime.fromisoformat(iso).timestamp())
                except Exception:
                    pass
            if not raw_dt:
                stats["lastReplyTs"] = None
            _record_call(stats, agy_usage(obj))
            if cur_assistant is None:
                cur_assistant = {**_position(obj), "role": "assistant", "text": "", "thought": "", "tools": [], "ts": ts, "model": obj.get("model") or ""}
                messages.append(cur_assistant)
            append(cur_assistant, "thought", str(obj.get("thinking") or ""))
            reply_txt, images = _agy_content(obj.get("content") or obj.get("response"))
            append(cur_assistant, "text", reply_txt)
            append(cur_assistant, "images", images)
            for tc in (obj.get("tool_calls") or obj.get("toolCalls") or []):
                if not isinstance(tc, dict):
                    continue
                call_id = tc.get("id") or tc.get("tool_call_id") or tc.get("toolCallId")
                append(cur_assistant, "tools", [{
                    "id": str(call_id or ""),
                    "title": tc.get("name") or "tool",
                    "status": "unconfirmed",
                    "rawInput": tool_preview(tc.get("arguments") or tc.get("args")),
                }])
        elif typ in ("TOOL_RESULT", "GENERIC") and cur_assistant is not None and cur_assistant["tools"]:
            call_id = obj.get("tool_call_id") or obj.get("toolCallId") or obj.get("call_id")
            pending = [tool for tool in cur_assistant["tools"] if tool["status"] == "unconfirmed"]
            stamp = re.match(r"Created At: (\S+)\s+Completed At: (\S+)", str(obj.get("content") or ""))
            if typ == "GENERIC" and (not stamp or (not call_id and len(pending) != 1)):
                continue
            if call_id:
                match = next((tool for tool in pending if tool["id"] == str(call_id)), None)
                if not match and len(pending) == 1 and not pending[0]["id"]:
                    match = pending[0]
            else:
                match = pending[0] if len(pending) == 1 else None
            if match is None:
                # Parallel tools without matching IDs must not inherit another tool's output.
                match = {"title": obj.get("name") or "未配對的工具結果"}
                append(cur_assistant, "tools", [match])
            if stamp:
                from .turn_timing import epoch_ms
                match["_t0"] = epoch_ms(stamp[1])
                match["_tEnd"] = epoch_ms(stamp[2])
            out = obj.get("content")
            images = list(images_in(out))
            if images:
                append(cur_assistant, "images", images)
            match["status"] = "failed" if obj.get("is_error") or obj.get("isError") else "returned"
            match["rawOutput"] = "圖片已顯示於對話" if images else tool_preview(out)
    return _finish_page(messages, stats, cursor, before)


_CURSOR_KEY = os.urandom(32)


def history_revision(provider, sid, strata):
    """Short-lived validator for an unmodified transcript in this server epoch."""
    try:
        if provider == "codex":
            path = _find_codex_rollout(sid)
        elif provider == "agy":
            path = BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"
        else:
            path = strata._session_file(sid)
        if path is None:
            return ""
        st = path.stat()
        key = (provider, sid, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
        return hmac.digest(_CURSOR_KEY, repr(key).encode(), "sha256")[:16].hex()
    except OSError:
        return ""


def _cursor(stream, offset):
    # Bind the boundary to this file and nearby bytes, but allow new appends.
    stat = os.fstat(stream.fileno())
    stream.seek(max(0, offset - 256))
    sample = stream.read(min(offset, 256))
    identity = f"{stat.st_dev}/{stat.st_ino}/{offset}".encode()
    tag = hmac.digest(_CURSOR_KEY, identity + sample, "sha256")[:16].hex()
    return f"{offset}.{tag}"


def _reverse_records(fp: Path, before="", *, offsets=False):
    """Read a fixed snapshot backwards. Join fragments before decoding UTF-8."""
    with fp.open("rb") as stream:
        pos = stream.seek(0, 2)
        if before:
            if not re.fullmatch(r"[0-9]{1,19}\.[0-9a-f]{32}", before):
                raise ValueError("分頁位置無效")
            offset = int(before.partition(".")[0])
            if not 0 < offset <= pos or not hmac.compare_digest(_cursor(stream, offset), before):
                raise ValueError("對話檔案或伺服器已變更，請重新開啟對話")
            pos = offset
        end = pos
        fragments = []
        while pos:
            length = min(pos, 256 * 1024)
            pos -= length
            stream.seek(pos)
            block = stream.read(length)
            if len(block) != length:
                raise OSError("對話檔案已截短，請重新載入")
            pieces = block.split(b"\n")
            if len(pieces) == 1:
                fragments.append(block)
                continue
            pieces[-1] += b"".join(reversed(fragments))
            fragments = [pieces[0]]
            for line in reversed(pieces[1:]):
                end -= len(line)
                if line:
                    yield (end, line) if offsets else line
                end -= 1
        line = b"".join(reversed(fragments))
        if line:
            yield (0, line) if offsets else line


def _role(obj, agy):
    typ = obj.get("type")
    if agy:
        return {"USER_INPUT": "user", "PLANNER_RESPONSE": "assistant"}.get(typ)
    p = obj.get("payload")
    if not isinstance(p, dict):
        return None
    pt = p.get("type")
    if typ == "event_msg":
        return {"user_message": "event", "agent_message": "assistant"}.get(pt)
    if typ == "response_item":
        if pt == "message" and p.get("role") == "user":
            text = _extract_codex_text(p.get("content"))
            if not text.startswith(CODEX_SYSTEM_USER_PREFIXES):
                return "user"
        if p.get("role") == "assistant" or pt in (
            "function_call", "custom_tool_call", "image_generation_call", "reasoning"
        ):
            return "assistant"
    return None


def _recent_records(fp, limit, before, agy=False):
    # Count visible turns, including only one of Codex's mirrored user records.
    result = []
    count = boundary = retained = 0
    assistant = False
    mirror = None
    page_end = None
    for offset, line in _reverse_records(fp, before, offsets=True):
        if page_end is None:
            page_end = offset + len(line)
        try:
            obj = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(obj, dict):
            continue
        role = _role(obj, agy)
        if role:
            # Durable record identity is separate from the process-local pagination MAC.
            obj["_ref"] = f"{offset}.{hashlib.sha256(line).hexdigest()[:32]}"
            obj["_end"] = page_end
        if not agy:
            p = obj.get("payload")
            if not isinstance(p, dict):
                continue
            encrypted = p.pop("encrypted_content", None)
            if isinstance(encrypted, str):
                retained -= len(encrypted)
        # Stop at a complete turn even on pages dominated by inline images.
        retained += len(line)
        pair = False
        if role in ("user", "event") and not agy:
            text = _extract_codex_text(p.get("content")) if role == "user" else str(p.get("message") or "").strip()
            pair = mirror is not None and role != mirror[0] and text == mirror[1]
            if pair:
                # Keep response_item regardless of the order used by this CLI version.
                if role == "event":
                    obj["_mirror"] = True
                else:
                    mirror[2]["_mirror"] = True
                mirror = None
            else:
                mirror = role, text, obj
        if boundary and role and not pair:
            with fp.open("rb") as stream:
                return reversed(result), _cursor(stream, boundary)
        if role == "assistant":
            assistant = True
            mirror = None
        elif role:
            if not pair:
                count += 1 + int(assistant)
            assistant = False
            if count >= limit or retained >= 8 * 1024 * 1024:
                boundary = offset
        elif boundary and (obj.get("type") == "turn_context" or
                           (not agy and obj.get("type") == "event_msg" and p.get("type") == "task_started")):
            boundary = offset
        elif boundary:
            continue
        result.append(obj)
    return reversed(result), ""


def _position(obj):
    if "_ref" not in obj:
        return {}
    return dict(historyId=obj["_ref"], historyEnd=obj["_end"])


def pinned_context(provider, sid, ref, end, image="", view=""):
    """Reopen the original bounded page, without fetching intervening chat history."""
    if provider not in ("agy", "codex") or not re.fullmatch(r"[0-9]{1,19}\.[0-9a-f]{32}", ref):
        raise ValueError("釘選位置無效")
    agy = provider == "agy"
    fp = (BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"
          if agy else _find_codex_rollout(sid))
    missing = "原始紀錄已變更或找不到訊息，請重新釘選"
    if not fp:
        raise ValueError(missing)
    end = int(end)
    with fp.open("rb") as stream:
        if not int(ref.split(".")[0]) < end <= stream.seek(0, 2):
            raise ValueError(missing)
        stream.seek(end)
        if stream.read(1) not in (b"", b"\n"):
            raise ValueError(missing)
        cursor = _cursor(stream, end)
    reader = read_agy_history if agy else read_codex_history
    rows, _ = reader(sid, before=cursor)
    for i, row in enumerate(rows):
        if row.get("historyId") != ref:
            continue
        if image:
            n = int(image)
            images = row.get("images") or []
            if not 1 <= n <= len(images):
                raise ValueError("找不到釘選圖片")
            return dict(image=images[n-1])
        if view == "page":
            return dict(messages=rows, focus=i)
        start = max(0, i-4)
        around = rows[start:i+5]
        for item in around:
            item["imageCount"] = len(item.get("images", []))
            if view != "preview":
                item.pop("images", None)
            for field in ("parts", "thought", "tools"):
                item.pop(field, None)
        return dict(messages=around, focus=i-start)
    raise ValueError(missing)


def _finish_page(messages, stats, cursor, before):
    # One assistant bubble can span many records. Bind attached images and text
    # too, so a rewrite after an unchanged first tool cannot silently swap a pin.
    for row in messages:
        if "historyId" not in row:
            continue
        offset, _ = row["historyId"].split(".")
        digest = hashlib.sha256(row["historyId"].encode())
        digest.update(str(row.get("text", "")).encode("utf8", "replace"))
        for im in row.get("images", []):
            digest.update(b"\0")
            digest.update(im["data"].encode("ascii"))
        row["historyId"] = offset + "." + digest.hexdigest()[:32]
        # Keep old pin digests stable. Hide only the complete legacy envelope.
        if row.get("role") == "user" and "nativeTurnId" in row:
            row["text"] = re.sub(
                r"^\[系統狀態\] 時間: \d{4}-\d\d-\d\d \d\d:\d\d \| Context: [^\r\n]{1,120}"
                r" \| 5H [^\r\n]{1,120} \| 週額度 [^\r\n]{1,120} \| 主動壓縮: [^\r\n]{1,180}"
                r"\[\[AGY_ACTION:compact [^\r\n]{1,120}\]\]\r?\n\r?\n---\r?\n\r?\n",
                "", row["text"], count=1)
    stats.update(totalMessages=None if cursor or before else len(messages),
                 hasMore=bool(cursor), nextCursor=cursor)
    return messages, stats


def read_codex_history(sid: str, limit: int = 36, before: str = "") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    from .turn_timing import epoch_ms, summarize, reply_sample
    final_ms = final_sample = None
    start_stamp = None
    items = []
    fp = _find_codex_rollout(sid)
    stats: dict[str, Any] = {"model": "Codex", "ctxUsed": None, "ctxMax": None, "cacheHitPct": None, "lastReplyTs": None, "totalMessages": 0}
    if not fp:
        return [], stats
    messages: list[dict[str, Any]] = []
    cur_assistant: dict[str, Any] | None = None
    tool_by_call: dict[str, dict[str, Any]] = {}

    # Codex may report both agent_message and response_item for one utterance.
    # Pair exact copies one-to-one, keeping repeated text on distinct steps.
    unmatched = {"event_msg": {}, "response_item": {}}

    def utterance(a, text, source):
        if not text:
            return
        other = unmatched["event_msg" if source == "response_item" else "response_item"]
        if other.get(text, 0):
            other[text] -= 1
            return
        mine = unmatched[source]
        mine[text] = mine.get(text, 0) + 1
        append(a, "text", text)

    def ensure_assistant(ts: str) -> dict[str, Any]:
        nonlocal cur_assistant
        if cur_assistant is None:
            for saved in unmatched.values():
                saved.clear()
            stamp = start_stamp or obj.get("timestamp")
            cur_assistant = {"createdAt": stamp, **_position(obj), "nativeTurnId": turn_id, "role": "assistant", "text": "", "thought": "", "tools": [], "ts": to_local_str(str(stamp or ""), "%H:%M") or ts, "model": stats["model"]}
            messages.append(cur_assistant)
        return cur_assistant

    lim = max(10, min(200, int(limit or 36)))
    turn_id = None
    records, cursor = _recent_records(fp, lim, before)
    for obj in records:
        if obj.get("_mirror"):
            continue
        typ = obj.get("type")
        p = obj.get("payload") or {}
        ts = to_local_str(str(obj.get("timestamp") or ""), "%H:%M")

        if typ == "compacted" or (typ == "event_msg" and p.get("type") == "context_compacted"):
            _compaction(messages, stats, ts)
            cur_assistant = None
        elif typ == "event_msg" and p.get("type") == "task_started":
            turn_id = p.get("turn_id")
            cur_assistant = None
            start_stamp = obj.get("timestamp")
            final_ms = final_sample = None
            items.clear()
            tool_by_call.clear()
        elif typ == "event_msg" and p.get("type") in ("item_completed", "task_complete", "turn_aborted"):
            if p.get("turn_id") != turn_id:
                continue
            if p["type"] == "item_completed":
                items.append(p)
                item = p.get("item")
                if isinstance(item, dict) and item.get("type") != "Reasoning":
                    final_ms = final_sample = None
                    if item.get("type") == "AgentMessage" and item.get("phase") == "final_answer":
                        a, b = p.get("started_at_ms"), p.get("completed_at_ms")
                        if type(a) is int and type(b) is int:
                            final_ms = b-a
                continue
            if p["type"] == "task_complete" and cur_assistant is not None:
                timing = summarize(epoch_ms(start_stamp), items, p)
                if timing:
                    if final_sample and final_sample["ms"] <= timing["totalMs"]:
                        timing["replySample"] = final_sample
                    cur_assistant["turnStats"] = timing
            start_stamp = turn_id = None
            items.clear()
            cur_assistant = None
        elif typ == "turn_context" and p.get("model"):
            stats["model"] = str(p["model"])
        elif typ == "event_msg" and p.get("type") == "token_count":
            raw_dt = str(obj.get("timestamp") or "")
            if raw_dt:
                try:
                    iso = raw_dt[:-1] + "+00:00" if raw_dt.endswith("Z") else raw_dt
                    iso = re.sub(r"(\.\d{6})\d+", r"\1", iso)
                    stats["lastReplyTs"] = int(datetime.fromisoformat(iso).timestamp())
                except Exception:
                    pass
            if not raw_dt:
                stats["lastReplyTs"] = None
            if final_ms is not None:
                final_sample = reply_sample(p.get("info"), final_ms)
                final_ms = None
            _record_call(stats, codex_usage(p.get("info")))
        elif typ == "response_item":
            pt = p.get("type")
            if pt == "message":
                role = p.get("role")
                txt = _extract_codex_text(p.get("content"))
                images = list(images_in(p.get("content")))
                if not txt and not images:
                    continue
                if role == "user":
                    txt = _original(txt)
                    if any(txt.startswith(pref) for pref in CODEX_SYSTEM_USER_PREFIXES):
                        continue
                    cur_assistant = None
                    messages.append({**_position(obj), "role": "user", "text": txt, "ts": ts, "images": images, "createdAt": obj.get("timestamp"), "nativeTurnId": turn_id})
                elif role == "assistant":
                    a = ensure_assistant(ts)
                    utterance(a, txt, typ)
                    append(a, "images", images)
            elif pt == "image_generation_call":
                a = ensure_assistant(ts)
                image = raster(p.get("result"))
                if image:
                    append(a, "images", [image])
                else:
                    append(a, "text", "（此紀錄未包含可預覽的圖片資料）")
            elif pt == "reasoning":
                summary = p.get("summary") or []
                r_txt = "\n".join(str(x.get("text") or "") for x in summary if isinstance(x, dict) and x.get("text")).strip()
                if r_txt:
                    a = ensure_assistant(ts)
                    append(a, "thought", r_txt)
            elif pt in ("function_call", "custom_tool_call"):
                a = ensure_assistant(ts)
                raw_in = str(p.get("arguments") or p.get("input") or "")
                tc = {
                    "title": p.get("name") or "tool",
                    "status": "unconfirmed",
                    "_t0": epoch_ms(obj.get("timestamp")),
                    "rawInput": tool_preview(raw_in),
                }
                append(a, "tools", [tc])
                if p.get("call_id"):
                    tool_by_call[str(p["call_id"])] = tc
            elif pt in ("function_call_output", "custom_tool_call_output"):
                cid = str(p.get("call_id") or "")
                if cid in tool_by_call:
                    out = p.get("output")
                    images = list(images_in(out))
                    if images:
                        append(ensure_assistant(ts), "images", images)
                    tool_by_call[cid]["status"] = "returned"
                    end = epoch_ms(obj.get("timestamp"))
                    if end and tool_by_call[cid].get("_t0") and end >= tool_by_call[cid]["_t0"]:
                        tool_by_call[cid]["_tEnd"] = end
                    tool_by_call[cid]["rawOutput"] = "圖片已顯示於對話" if images else tool_preview(out)
        elif typ == "event_msg" and p.get("type") == "user_message":
            txt = _original(str(p.get("message") or "").strip())
            images = list(images_in(p.get("images")))
            if txt or images:
                cur_assistant = None
                messages.append({**_position(obj), "role": "user", "text": txt, "ts": ts, "images": images, "createdAt": obj.get("timestamp"), "nativeTurnId": turn_id})
        elif typ == "event_msg" and p.get("type") == "agent_message":
            txt = str(p.get("message") or "").strip()
            if txt:
                a = ensure_assistant(ts)
                utterance(a, txt, typ)
    return _finish_page(messages, stats, cursor, before)


def _is_reparse_or_link(path: Path) -> bool:
    try:
        return path.is_symlink() or bool(getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    except OSError:
        return True


def delete_agy_session(sid: str) -> None:
    if not SAFE_SID_RE.match(sid):
        return
    if os.path.lexists(BRAIN_ROOT) and _is_reparse_or_link(BRAIN_ROOT):
        return
    b = BRAIN_ROOT / sid
    if b.is_dir() and not _is_reparse_or_link(b) and BRAIN_ROOT.resolve() in b.resolve().parents:
        for cur_root, dirnames, _ in os.walk(b, followlinks=False):
            for d in list(dirnames):
                child = Path(cur_root) / d
                if _is_reparse_or_link(child):
                    dirnames.remove(d)
                    try:
                        os.rmdir(child)
                    except OSError:
                        return
        shutil.rmtree(b, ignore_errors=True)
    pb = CONVERSATIONS_ROOT / f"{sid}.pb"
    if pb.is_file() and not _is_reparse_or_link(pb):
        pb.unlink(missing_ok=True)
