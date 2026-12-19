"""Quota (/usage) and Context (transcript.jsonl) readers for AGY WebUI v0.4.2."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from paths_config import BRAIN_DIR as BRAIN_ROOT, DATA_DIR, LOG_DIR as LOG_ROOT
from security_utils import build_safe_child_env, redact_secrets


def _redact_obj(val: Any, _depth: int = 0) -> Any:
    if _depth > 6:
        return val
    if isinstance(val, str):
        return redact_secrets(val)
    if isinstance(val, dict):
        return {k: _redact_obj(v, _depth + 1) for k, v in val.items()}
    if isinstance(val, list):
        return [_redact_obj(v, _depth + 1) for v in val]
    return val
QUOTA_SNAPSHOTS_PATH = DATA_DIR / "quota_snapshots.jsonl"
THOUGHT_TIMINGS_PATH = DATA_DIR / "thought_timings.json"
SAFE_SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")
AUTH_RESULT_RE = re.compile(r"applyAuthResult:\s*email=([^,\s]+),\s*authMethod=([^,\s]+)")
OAUTH_OK_RE = re.compile(r"OAuth:\s*authenticated successfully as\s+([^\s]+)")
_TOOL_CREATED_RE = re.compile(r"Created At:\s*([0-9T:+\-Z.]+)")
_TOOL_COMPLETED_RE = re.compile(r"Completed At:\s*([0-9T:+\-Z.]+)")


def _thought_fingerprint(text: str) -> str:
    norm = str(text or "").strip()
    if not norm:
        return ""
    sig = f"{len(norm)}:{norm[:240]}:{norm[-120:]}"
    return hashlib.sha1(sig.encode("utf-8", errors="replace")).hexdigest()[:16]


def _parse_iso_ms(raw: str) -> float:
    s = str(raw or "").strip()
    if not s:
        return 0.0
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return dt.datetime.fromisoformat(s).timestamp() * 1000.0
    except Exception:
        return 0.0


def _friendly_model(model_id: str) -> str:
    try:
        from cache_ttl import resolve_model_placeholder
        model_id = resolve_model_placeholder(model_id)
    except Exception:
        pass
    m = (model_id or "").lower()
    if "orchestrator-neon" in m:
        return "Orchestrator (Neon)"
    if "orchestrator-argon" in m or "orchestrator-g1-pro" in m:
        return "Orchestrator (Argon)"
    if "orchestrator" in m:
        return "Orchestrator (Carbon)"
    if "4-hydrogen" in m:
        return "Gemini 4 Hydrogen"
    if "4-neon" in m:
        return "Gemini 4 Neon"
    if "4-carbon" in m:
        return "Gemini 4 Carbon"
    if "4-argon" in m:
        return "Gemini 4 Argon"
    if "3.8-flash" in m:
        return "Gemini 3.8 Flash"
    if "opus" in m:
        return "Claude Opus"
    if "sonnet" in m:
        return "Claude Sonnet"
    if "gpt-oss" in m:
        return "GPT-OSS 120B"
    return model_id or "AGY 助手"


class Telemetry:
    def __init__(self, find_agy_fn) -> None:
        self._find_agy = find_agy_fn
        self._quota_lock = threading.RLock()
        self._quota_fetch_lock = threading.Lock()
        self._quota_cache: dict[str, Any] | None = None
        self._quota_cache_at: float = 0.0
        self._quota_bg_inflight: bool = False
        self._snap_lock = threading.Lock()
        self._last_snap_sig: str = ""
        self._last_snap_ts: float = 0.0
        self._history_lock = threading.Lock()
        self._history_cache: dict[str, tuple[int, int, int, list[dict[str, Any]]]] = {}
        self._breakdown_lock = threading.Lock()
        self._breakdown_cache: dict[str, tuple[int, int, dict[str, Any]]] = {}
        self._timings_lock = threading.Lock()
        self._last_known_account: dict[str, Any] | None = None
        self._timings_cache_mtime_ns: int = -1
        self._timings_cache_data: dict[str, dict[str, Any]] = {}

    def _read_timings_store_locked(self) -> dict[str, dict[str, Any]]:
        try:
            st = THOUGHT_TIMINGS_PATH.stat()
            if st.st_mtime_ns == self._timings_cache_mtime_ns:
                return self._timings_cache_data
            raw = json.loads(THOUGHT_TIMINGS_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._timings_cache_data = raw
                self._timings_cache_mtime_ns = st.st_mtime_ns
                return raw
        except Exception:
            pass
        return self._timings_cache_data

    def _get_thought_timings(self, session_id: str) -> tuple[int, dict[str, int], list[dict[str, Any]]]:
        with self._timings_lock:
            store = self._read_timings_store_locked()
            entry = store.get(session_id)
            if isinstance(entry, dict):
                items = dict(entry["items"]) if isinstance(entry.get("items"), dict) else {}
                turns = [dict(t) for t in entry.get("turns") or [] if isinstance(t, dict)]
                return self._timings_cache_mtime_ns, items, turns
            return self._timings_cache_mtime_ns, {}, []

    def record_turn_timing(
        self,
        session_id: str,
        stats: dict[str, Any],
        reply_text: str = "",
        thought_text: str = "",
    ) -> None:
        """Persist measured 5-bucket turn stats (for foreground & background rooms) so history reload keeps streamMs."""
        if not session_id or not SAFE_SESSION_RE.match(session_id) or not isinstance(stats, dict):
            return
        total_ms = int(stats.get("totalMs") or 0)
        if total_ms < 100:
            return
        rec = {
            "id": str(stats.get("id") or f"ts_srv_{int(time.time() * 1000)}"),
            "totalMs": total_ms,
            "initMs": max(0, int(stats.get("initMs") or 0)),
            "thoughtMs": max(0, int(stats.get("thoughtMs") or 0)),
            "toolMs": max(0, int(stats.get("toolMs") or 0)),
            "streamMs": max(0, int(stats.get("streamMs") or 0)),
            "otherMs": max(0, int(stats.get("otherMs") or 0)),
            "toolCount": max(0, int(stats.get("toolCount") or 0)),
            "replyChars": max(0, int(stats.get("replyChars") or 0)),
            "thoughtChars": max(0, int(stats.get("thoughtChars") or 0)),
            "textFp": _thought_fingerprint(reply_text),
            "thoughtFp": _thought_fingerprint(thought_text),
            "textHead": str(stats.get("textHead") or "")[:80],
            "thoughtHead": str(stats.get("thoughtHead") or "")[:60],
            "turnStartAt": int(stats.get("turnStartAt") or 0),
            "savedAt": int(stats.get("savedAt") or int(time.time() * 1000)),
            "fromBackend": True,
        }
        with self._timings_lock:
            store = dict(self._read_timings_store_locked())
            cur = store.get(session_id)
            cur_items = dict(cur.get("items") or {}) if isinstance(cur, dict) else {}
            cur_turns = [t for t in (cur.get("turns") or []) if isinstance(t, dict)] if isinstance(cur, dict) else []
            cur_turns = [t for t in cur_turns if t.get("id") != rec["id"]]
            cur_turns.append(rec)
            if len(cur_turns) > 80:
                cur_turns = cur_turns[-80:]
            store[session_id] = {"updatedAt": int(time.time()), "items": cur_items, "turns": cur_turns}
            if len(store) > 48:
                ordered = sorted(
                    store.items(),
                    key=lambda kv: int((kv[1] or {}).get("updatedAt") or 0) if isinstance(kv[1], dict) else 0,
                )
                for k, _ in ordered[:-48]:
                    store.pop(k, None)
            try:
                THOUGHT_TIMINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
                tmp = THOUGHT_TIMINGS_PATH.with_suffix(".tmp")
                tmp.write_text(json.dumps(store, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, THOUGHT_TIMINGS_PATH)
                self._timings_cache_data = store
                self._timings_cache_mtime_ns = THOUGHT_TIMINGS_PATH.stat().st_mtime_ns
            except OSError:
                pass
        with self._history_lock:
            self._history_cache.pop(session_id, None)

    def record_thought_timings(self, session_id: str, entries: list[dict[str, Any]]) -> None:
        """Persist measured thought durations for WebUI sessions so F5/restart restores even final no-tool thoughts."""
        if not session_id or not SAFE_SESSION_RE.match(session_id) or not entries:
            return
        updates: dict[str, int] = {}
        for item in entries:
            if not isinstance(item, dict):
                continue
            fp = _thought_fingerprint(str(item.get("text") or ""))
            dur = item.get("durationMs")
            if fp and isinstance(dur, (int, float)) and 100 <= dur <= 3_600_000:
                updates[fp] = int(round(dur))
        if not updates:
            return
        with self._timings_lock:
            store = dict(self._read_timings_store_locked())
            cur = store.get(session_id)
            cur_items = dict(cur.get("items") or {}) if isinstance(cur, dict) else {}
            cur_turns = [t for t in (cur.get("turns") or []) if isinstance(t, dict)] if isinstance(cur, dict) else []
            cur_items.update(updates)
            if len(cur_items) > 160:
                # Keep newest 160 fingerprints (dict preserves insertion order)
                for k in list(cur_items.keys())[:-160]:
                    cur_items.pop(k, None)
            store[session_id] = {"updatedAt": int(time.time()), "items": cur_items, "turns": cur_turns}
            if len(store) > 48:
                ordered = sorted(
                    store.items(),
                    key=lambda kv: int((kv[1] or {}).get("updatedAt") or 0) if isinstance(kv[1], dict) else 0,
                )
                for k, _ in ordered[:-48]:
                    store.pop(k, None)
            try:
                THOUGHT_TIMINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
                tmp = THOUGHT_TIMINGS_PATH.with_suffix(".tmp")
                tmp.write_text(json.dumps(store, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, THOUGHT_TIMINGS_PATH)
                self._timings_cache_data = store
                self._timings_cache_mtime_ns = THOUGHT_TIMINGS_PATH.stat().st_mtime_ns
            except OSError:
                pass
        with self._history_lock:
            self._history_cache.pop(session_id, None)

    @staticmethod
    def _est_tokens_str(text: str) -> int:
        if not text:
            return 0
        cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
        other = len(text) - cjk
        return max(1, int(cjk * 0.8 + other / 3.5))

    def _compute_transcript_breakdown(self, session_id: str, path: Path, prompt_total: int, output_tokens: int) -> dict[str, Any]:
        """Zero-quota local estimate of context layers since latest CHECKPOINT in transcript.jsonl."""
        try:
            st = path.stat()
            cache_key = f"{session_id}:{prompt_total}:{output_tokens}"
            with self._breakdown_lock:
                hit = self._breakdown_cache.get(cache_key)
                if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
                    return hit[2]

            read_bytes = min(st.st_size, 1_500_000)
            with path.open("rb") as f:
                if st.st_size > read_bytes:
                    f.seek(st.st_size - read_bytes)
                raw_chunk = f.read(read_bytes).decode("utf-8", errors="replace")
            lines = raw_chunk.splitlines()
            if st.st_size > read_bytes and lines:
                lines = lines[1:]

            # Find latest CHECKPOINT index (everything before it was compacted)
            last_cp_idx = -1
            for i in range(len(lines) - 1, -1, -1):
                if '"CHECKPOINT"' in lines[i]:
                    try:
                        if json.loads(lines[i]).get("type") == "CHECKPOINT":
                            last_cp_idx = i
                            break
                    except Exception:
                        continue

            has_cp = last_cp_idx >= 0
            active_lines = lines[last_cp_idx + 1 :] if has_cp else lines
            dialogue_tok = 0
            tool_io_tok = 0
            summary_tok = 0
            turn_msgs = 0

            if has_cp:
                try:
                    cp_obj = json.loads(lines[last_cp_idx])
                    summary_tok = self._est_tokens_str(str(cp_obj.get("content") or "")) or 2200
                except Exception:
                    summary_tok = 2200

            for raw_ln in active_lines:
                if not raw_ln.strip():
                    continue
                try:
                    obj = json.loads(raw_ln)
                except json.JSONDecodeError:
                    continue
                kind = obj.get("type")
                if kind == "USER_INPUT":
                    turn_msgs += 1
                    dialogue_tok += self._est_tokens_str(str(obj.get("content") or ""))
                    imgs = obj.get("media") or []
                    if imgs:
                        tool_io_tok += len(imgs) * 650
                elif kind == "PLANNER_RESPONSE":
                    turn_msgs += 1
                    dialogue_tok += self._est_tokens_str(str(obj.get("content") or ""))
                    dialogue_tok += int(self._est_tokens_str(str(obj.get("thinking") or "")) * 0.65)
                    tcs = obj.get("tool_calls") or []
                    if tcs:
                        tool_io_tok += self._est_tokens_str(json.dumps(tcs, ensure_ascii=False))
                elif kind in ("GENERIC", "TOOL_RESPONSE", "COMMAND_OUTPUT", "VIEW_FILE"):
                    tool_io_tok += self._est_tokens_str(str(obj.get("content") or ""))

            # Reconcile estimated content layers against real reported prompt_total
            # AGY always carries a base system prompt (~3.5K) + built-in/MCP tool definitions (~6K-10K).
            min_sys_base = min(3500, max(1200, int(prompt_total * 0.08)))
            min_tools_base = min(9500, max(2500, int(prompt_total * 0.14)))
            base_floor = min_sys_base + min_tools_base
            avail_for_content = max(0, prompt_total - base_floor)

            raw_content = dialogue_tok + tool_io_tok + summary_tok
            if raw_content > avail_for_content and raw_content > 0:
                scale = avail_for_content / raw_content
                dialogue_tok = int(dialogue_tok * scale)
                tool_io_tok = int(tool_io_tok * scale)
                summary_tok = int(summary_tok * scale)

            residual = max(0, prompt_total - (dialogue_tok + tool_io_tok + summary_tok))
            sys_tok = min(min_sys_base, residual)
            tools_tok = max(0, residual - sys_tok)
            # If residual is huge (e.g. transcript truncated >1.5MB or big system/attachments), split cleanly
            if tools_tok > 18_000:
                extra = tools_tok - 14_000
                tools_tok = 14_000
                tool_io_tok += int(extra * 0.55)
                dialogue_tok += extra - int(extra * 0.55)

            segs: list[dict[str, Any]] = [
                {"key": "system", "label": "系統提示詞", "tokens": sys_tok, "color": "#94a3b8"},
                {"key": "tools", "label": "工具與 MCP 定義", "tokens": tools_tok, "color": "#a78bfa"},
            ]
            if summary_tok > 0:
                segs.append({"key": "capsule", "label": "壓縮前情摘要", "tokens": summary_tok, "color": "#2dd4bf"})
            segs.append({"key": "messages", "label": "對話與思考", "tokens": dialogue_tok, "color": "#38bdf8"})
            if tool_io_tok > 0:
                segs.append({"key": "tool_io", "label": "工具輸出與附圖", "tokens": tool_io_tok, "color": "#f59e0b"})
            if output_tokens > 0:
                segs.append({"key": "output", "label": "本輪輸出", "tokens": output_tokens, "color": "#34d399"})

            res = {
                "exact": False,
                "segments": segs,
                "windowMsgs": turn_msgs,
                "hasCapsule": has_cp,
                "note": "0 額度本機即時分層估算（依 transcript 對齊實際 Prompt Token）",
            }
            with self._breakdown_lock:
                if len(self._breakdown_cache) >= 12:
                    self._breakdown_cache.pop(next(iter(self._breakdown_cache)))
                self._breakdown_cache[cache_key] = (st.st_mtime_ns, st.st_size, res)
            return res
        except Exception:
            return {"exact": False, "segments": [], "note": ""}

    def invalidate_quota_cache(self) -> None:
        with self._quota_lock:
            self._quota_cache = None
            self._quota_cache_at = 0.0

    def _scan_account_lines(self, lines: list[str], log_name: str) -> dict[str, Any] | None:
        for ln in reversed(lines):
            m = AUTH_RESULT_RE.search(ln)
            if m:
                return {
                    "authenticated": True,
                    "email": m.group(1),
                    "authMethod": m.group(2),
                    "sourceLog": log_name,
                }
            m2 = OAUTH_OK_RE.search(ln)
            if m2:
                return {
                    "authenticated": True,
                    "email": m2.group(1),
                    "authMethod": "oauth",
                    "sourceLog": log_name,
                }
        return None

    def get_account(self) -> dict[str, Any]:
        """Read current authenticated email & method from recent ACP server logs (zero-token, no credential access).

        Scans both the tail (latest re-auth/switch) and head (startup OAuth line) of each log so
        long-running sessions exceeding 128KB never drop the initial login line.
        """
        if not LOG_ROOT.is_dir():
            return dict(self._last_known_account, cached=True) if self._last_known_account else {"authenticated": False, "email": None, "authMethod": None}
        try:
            logs = sorted(LOG_ROOT.glob("acp-server-*.log"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            return dict(self._last_known_account, cached=True) if self._last_known_account else {"authenticated": False, "email": None, "authMethod": None}

        chunk_bytes = 65536
        for log_path in logs[:8]:
            try:
                size = log_path.stat().st_size
                if size <= 0:
                    continue
                with log_path.open("rb") as f:
                    if size <= chunk_bytes * 2:
                        text = f.read(size).decode("utf-8", errors="replace")
                        found = self._scan_account_lines(text.splitlines(), log_path.name)
                        if found:
                            self._last_known_account = dict(found)
                            return found
                    else:
                        # 1) Tail first (captures any mid-session re-auth / account switch)
                        f.seek(size - chunk_bytes)
                        tail_text = f.read(chunk_bytes).decode("utf-8", errors="replace")
                        found = self._scan_account_lines(tail_text.splitlines(), log_path.name)
                        if found:
                            self._last_known_account = dict(found)
                            return found
                        # 2) Head fallback (captures startup OAuth line after log grows > 128KB)
                        f.seek(0)
                        head_text = f.read(chunk_bytes).decode("utf-8", errors="replace")
                        found = self._scan_account_lines(head_text.splitlines(), log_path.name)
                        if found:
                            self._last_known_account = dict(found)
                            return found
            except OSError:
                continue
        if self._last_known_account:
            return dict(self._last_known_account, cached=True)
        return {"authenticated": False, "email": None, "authMethod": None}

    def _refresh_quota_bg(self) -> None:
        with self._quota_lock:
            if self._quota_bg_inflight:
                return
            self._quota_bg_inflight = True

        def _bg() -> None:
            try:
                self.get_quota(force=True, force_record=False)
            except Exception:
                pass
            finally:
                with self._quota_lock:
                    self._quota_bg_inflight = False

        threading.Thread(target=_bg, name="quota-bg-refresh", daemon=True).start()

    def get_quota(self, force: bool = False, force_record: bool = False) -> dict[str, Any]:
        ttl = 5.0 if force else 45.0
        now = time.time()
        if not force_record:
            stale_snap: dict[str, Any] | None = None
            with self._quota_lock:
                if self._quota_cache is not None:
                    age = now - self._quota_cache_at
                    if age < ttl:
                        return {**self._quota_cache, "cached": True}
                    # Stale-while-revalidate for non-forced requests: return instantly & refresh asynchronously!
                    if not force:
                        stale_snap = {**self._quota_cache, "cached": True, "stale": True}
            if stale_snap is not None:
                self._refresh_quota_bg()
                return stale_snap

        with self._quota_fetch_lock:
            now = time.time()
            if not force_record:
                with self._quota_lock:
                    if self._quota_cache is not None and (now - self._quota_cache_at) < ttl:
                        return {**self._quota_cache, "cached": True}

            kwargs: dict[str, Any] = {}
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.run(
                [self._find_agy(), "-p", "/usage", "--output-format", "json", "--print-timeout", "10s"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
                env=build_safe_child_env(),
                **kwargs,
            )
            raw_out = (proc.stdout or "").strip()
            if not raw_out:
                raise RuntimeError((proc.stderr or "").strip() or "Failed to fetch /usage")
            parsed = json.loads(raw_out)
            cmd_data = ((parsed.get("command") or {}).get("data")) or {}
            groups_out = []
            for grp in cmd_data.get("groups") or []:
                buckets_out = []
                for b in grp.get("buckets") or []:
                    frac = b.get("remaining_fraction")
                    pct = round(float(frac) * 100.0, 2) if isinstance(frac, (int, float)) else None
                    buckets_out.append(
                        {
                            "id": b.get("id"),
                            "name": b.get("name"),
                            "window": b.get("window"),
                            "remainingPct": pct,
                            "resetTime": b.get("reset_time"),
                            "description": b.get("description"),
                        }
                    )
                groups_out.append(
                    {
                        "name": grp.get("name"),
                        "description": grp.get("description"),
                        "buckets": buckets_out,
                    }
                )
            result = {
                "ok": True,
                "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
                "groups": groups_out,
                "cached": False,
            }
            with self._quota_lock:
                self._quota_cache = result
                self._quota_cache_at = now
            self._record_quota_snapshot(result, now, force_record=force_record)
            return result

    @staticmethod
    def _snap_sig(pools_out: dict[str, dict[str, Any]]) -> str:
        """Stable dedup signature: ignore rolling h5Reset when a pool's 5h bucket is still 100% full."""
        norm: dict[str, dict[str, Any]] = {}
        for pid, d in pools_out.items():
            row = {"w": d.get("w"), "wReset": d.get("wReset"), "h5": d.get("h5")}
            if isinstance(d.get("h5"), (int, float)) and float(d["h5"]) < 99.99:
                row["h5Reset"] = d.get("h5Reset")
            norm[pid] = row
        return json.dumps(norm, sort_keys=True, separators=(",", ":"))

    def _record_quota_snapshot(self, quota_result: dict[str, Any], now_ts: float, force_record: bool = False) -> None:
        """Append compact quota snapshot when remainingPct changes (or 30m heartbeat) for per-model delta observation."""
        try:
            pools_out: dict[str, dict[str, Any]] = {}
            for grp in quota_result.get("groups") or []:
                low = str(grp.get("name") or "").lower()
                if "argon" in low:
                    pid = "argon"
                elif "claude" in low or "gpt" in low:
                    pid = "claude"
                elif "gemini" in low:
                    pid = "gemini"
                else:
                    continue
                entry: dict[str, Any] = {}
                for b in grp.get("buckets") or []:
                    win = str(b.get("window") or "").lower()
                    rem = b.get("remainingPct")
                    if not isinstance(rem, (int, float)):
                        continue
                    rem_val = round(float(rem), 3)
                    rtime = str(b.get("resetTime") or "")
                    if win == "weekly":
                        entry["w"] = rem_val
                        entry["wReset"] = rtime
                    elif "5h" in win or "five" in win or "hour" in win or win == "short":
                        entry["h5"] = rem_val
                        entry["h5Reset"] = rtime
                if entry:
                    pools_out[pid] = entry
            if not pools_out:
                return

            sig = self._snap_sig(pools_out)
            with self._snap_lock:
                if not self._last_snap_sig and QUOTA_SNAPSHOTS_PATH.is_file():
                    try:
                        with QUOTA_SNAPSHOTS_PATH.open("rb") as f:
                            f.seek(0, os.SEEK_END)
                            sz = f.tell()
                            f.seek(max(0, sz - 2048))
                            tail = f.read().decode("utf-8", errors="replace").splitlines()
                        for ln in reversed(tail):
                            if ln.strip():
                                prev = json.loads(ln)
                                self._last_snap_sig = self._snap_sig(prev.get("pools") or {})
                                self._last_snap_ts = float(prev.get("ts") or 0.0)
                                break
                    except Exception:
                        pass

                # Write on any quota change, force_record anchor, or 30m heartbeat
                if (not force_record) and sig == self._last_snap_sig and (now_ts - self._last_snap_ts) < 1800.0:
                    return

                QUOTA_SNAPSHOTS_PATH.parent.mkdir(parents=True, exist_ok=True)
                rec = {
                    "ts": round(now_ts, 2),
                    "at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now_ts)),
                    "pools": pools_out,
                }
                with QUOTA_SNAPSHOTS_PATH.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
                self._last_snap_sig = sig
                self._last_snap_ts = now_ts

                # Keep file compact (rotate > 2400 lines -> keep latest 2000)
                if QUOTA_SNAPSHOTS_PATH.stat().st_size > 480_000:
                    lines = QUOTA_SNAPSHOTS_PATH.read_text(encoding="utf-8", errors="replace").splitlines()
                    if len(lines) > 2400:
                        tmp = QUOTA_SNAPSHOTS_PATH.with_suffix(".tmp")
                        tmp.write_text("\n".join(lines[-2000:]) + "\n", encoding="utf-8")
                        tmp.replace(QUOTA_SNAPSHOTS_PATH)
        except Exception:
            pass

    def get_context(self, session_id: str) -> dict[str, Any]:
        if not session_id or not SAFE_SESSION_RE.match(session_id):
            raise ValueError("Invalid sessionId")
        path = BRAIN_ROOT / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        if not path.is_file():
            return {
                "ok": True,
                "sessionId": session_id,
                "available": False,
                "totalContextTokens": 0,
                "maxWindow": 512_000,
                "usedPct": 0.0,
            }
        size = path.stat().st_size
        read_bytes = min(size, 65536)
        with path.open("rb") as f:
            if size > read_bytes:
                f.seek(size - read_bytes)
            chunk = f.read(read_bytes).decode("utf-8", errors="replace")
        lines = chunk.splitlines()
        if size > read_bytes and lines:
            lines = lines[1:]

        saw_checkpoint_after = False
        latest_planner: dict[str, Any] | None = None
        for raw_line in reversed(lines):
            if not raw_line.strip():
                continue
            try:
                obj = json.loads(raw_line)
            except json.JSONDecodeError:
                continue
            kind = obj.get("type")
            if kind == "CHECKPOINT" and latest_planner is None:
                saw_checkpoint_after = True
            if kind == "PLANNER_RESPONSE":
                in_tok = int(obj.get("input_tokens") or 0)
                cache_tok = int(obj.get("cache_read_tokens") or 0)
                out_tok = int(obj.get("output_tokens") or 0)
                if in_tok + cache_tok + out_tok > 0:
                    latest_planner = obj
                    break

        if not latest_planner:
            return {
                "ok": True,
                "sessionId": session_id,
                "available": False,
                "compactedPending": saw_checkpoint_after,
                "totalContextTokens": 0,
                "maxWindow": 512_000,
                "usedPct": 0.0,
            }

        in_tok = int(latest_planner.get("input_tokens") or 0)
        cache_tok = int(latest_planner.get("cache_read_tokens") or 0)
        out_tok = int(latest_planner.get("output_tokens") or 0)
        total = in_tok + cache_tok + out_tok
        prompt_total = in_tok + cache_tok
        cache_hit_pct = round((cache_tok / prompt_total) * 100.0, 1) if prompt_total > 0 else 0.0
        model_id = str(latest_planner.get("model") or "")
        try:
            from cache_ttl import resolve_model_placeholder
            model_id = resolve_model_placeholder(model_id)
        except Exception:
            pass
        low_m = model_id.lower()
        # Antigravity product-layer window: 512K for Gemini 4 / Flash, 200K for Claude / GPT
        max_win = 200_000 if ("claude" in low_m or "gpt" in low_m) else 512_000
        used_pct = round((total / max_win) * 100.0, 1)
        breakdown = self._compute_transcript_breakdown(session_id, path, prompt_total, out_tok)
        last_turn_ts = 0.0
        if not saw_checkpoint_after:
            raw_ca = str(latest_planner.get("created_at") or latest_planner.get("timestamp") or "").strip()
            if raw_ca:
                try:
                    from cache_ttl import parse_iso_utc_ts
                    base_ts = parse_iso_utc_ts(raw_ca)
                    if base_ts > 0:
                        est_gen_sec = min(45.0, max(1.0, out_tok / 60.0)) if out_tok > 0 else 1.0
                        last_turn_ts = base_ts + est_gen_sec
                except Exception:
                    last_turn_ts = 0.0
            if last_turn_ts <= 0:
                try:
                    last_turn_ts = path.stat().st_mtime
                except OSError:
                    last_turn_ts = 0.0

        return {
            "ok": True,
            "sessionId": session_id,
            "available": True,
            "compactedPending": saw_checkpoint_after,
            "model": model_id,
            "inputTokens": in_tok,
            "cacheReadTokens": cache_tok,
            "outputTokens": out_tok,
            "totalContextTokens": total,
            "cacheHitPct": cache_hit_pct,
            "maxWindow": max_win,
            "usedPct": used_pct,
            "lastTurnEndTs": round(last_turn_ts, 2) if last_turn_ts > 0 else 0.0,
            "breakdown": breakdown,
        }

    @staticmethod
    def _load_full_transcript_rows(compact_path: Path, full_path: Path) -> dict[int, dict[str, Any]]:
        """Selectively load full rows from transcript_full.jsonl for USER/PLANNER entries truncated in compact transcript."""
        if not full_path.is_file():
            return {}
        needed: set[int] = set()
        try:
            with compact_path.open("r", encoding="utf-8", errors="replace") as f:
                for idx, raw_line in enumerate(f):
                    if '"truncated_fields"' not in raw_line and "<truncated " not in raw_line:
                        continue
                    try:
                        obj = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue
                    kind = obj.get("type")
                    if kind not in ("USER_INPUT", "PLANNER_RESPONSE"):
                        continue
                    tf = obj.get("truncated_fields")
                    has_text_trunc = (
                        (isinstance(tf, list) and any(k in ("content", "thinking") for k in tf))
                        or "<truncated " in str(obj.get("content") or "")
                        or "<truncated " in str(obj.get("thinking") or "")
                    )
                    has_steps_trunc = (
                        kind == "PLANNER_RESPONSE"
                        and isinstance(tf, list)
                        and "tool_calls" in tf
                        and '"update_steps"' in raw_line
                    )
                    if has_text_trunc or has_steps_trunc:
                        needed.add(idx)
        except Exception:
            return {}

        if not needed:
            return {}

        max_idx = max(needed)
        out: dict[int, dict[str, Any]] = {}
        try:
            with full_path.open("r", encoding="utf-8", errors="replace") as f:
                for idx, raw_line in enumerate(f):
                    if idx > max_idx:
                        break
                    if idx not in needed:
                        continue
                    try:
                        out[idx] = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue
        except Exception:
            return out
        return out

    def get_history(self, session_id: str, before: int | None = None, limit: int = 25) -> dict[str, Any]:
        if not session_id or not SAFE_SESSION_RE.match(session_id):
            raise ValueError("Invalid sessionId")
        logs_dir = BRAIN_ROOT / session_id / ".system_generated" / "logs"
        path = logs_dir / "transcript.jsonl"
        full_path = logs_dir / "transcript_full.jsonl"
        if not path.is_file():
            return {"ok": True, "sessionId": session_id, "items": [], "hasMore": False, "nextBefore": 0, "total": 0}

        st = path.stat()
        full_sig = (0, 0)
        if full_path.is_file():
            try:
                fst = full_path.stat()
                full_sig = (fst.st_mtime_ns, fst.st_size)
            except OSError:
                full_sig = (0, 0)
        timings_mtime_ns, thought_timings, saved_turns = self._get_thought_timings(session_id)
        cache_sig = (st.st_mtime_ns, st.st_size, timings_mtime_ns, full_sig[0], full_sig[1])
        with self._history_lock:
            cached = self._history_cache.get(session_id)
            if cached and cached[0] == cache_sig:
                items = cached[1]
            else:
                items = None

        if items is None:
            full_rows = self._load_full_transcript_rows(path, full_path)
            used_turn_ids: set[str] = set()
            items = []
            cur_ai: dict[str, Any] | None = None
            cur_steps: list[dict[str, Any]] = []
            pending_tools: list[dict[str, Any]] = []
            pending_thought_seg: dict[str, Any] | None = None
            pending_thought_start_ms: float = 0.0
            pending_thought_measured: bool = False
            last_event_end_ms: float = 0.0

            def _merge_hist_steps(raw_steps: list[Any], ev_ms: float) -> None:
                nonlocal cur_steps
                prev_by_title: dict[str, dict[str, Any]] = {}
                for old in cur_steps:
                    tk = str(old.get("title") or "").strip()
                    if tk and tk not in prev_by_title:
                        prev_by_title[tk] = old
                merged_list: list[dict[str, Any]] = []
                for ent in raw_steps:
                    if not isinstance(ent, dict):
                        continue
                    title = str(ent.get("title") or ent.get("content") or "").strip()
                    if not title:
                        continue
                    raw_st = str(ent.get("status") or "pending").lower()
                    if raw_st in ("done", "completed", "complete", "success"):
                        st_n = "done"
                    elif raw_st in ("in_progress", "running", "active", "working"):
                        st_n = "in_progress"
                    elif raw_st in ("skipped", "skip"):
                        st_n = "skipped"
                    elif raw_st in ("failed", "error", "cancelled"):
                        st_n = "failed"
                    else:
                        st_n = "pending"
                    prev = prev_by_title.get(title) or {}
                    prev_st = str(prev.get("status") or "")
                    sa = float(prev.get("startedAt") or 0.0)
                    ea = float(prev.get("endedAt") or 0.0)
                    dur_ms = prev.get("durationMs")
                    if st_n == "in_progress":
                        if sa <= 0 or prev_st not in ("in_progress", "pending", ""):
                            sa = ev_ms
                        ea = 0.0
                        dur_ms = None
                    elif st_n in ("done", "failed", "skipped"):
                        if prev_st not in ("done", "failed", "skipped"):
                            if ev_ms > 0:
                                ea = ev_ms
                            if sa > 0 and ea >= sa:
                                dur_ms = int(round(ea - sa))
                    else:
                        sa = 0.0
                        ea = 0.0
                        dur_ms = None
                    s_obj: dict[str, Any] = {"title": title, "status": st_n}
                    if sa > 0:
                        s_obj["startedAt"] = int(round(sa))
                    if ea > 0:
                        s_obj["endedAt"] = int(round(ea))
                    if isinstance(dur_ms, (int, float)) and dur_ms >= 0:
                        s_obj["durationMs"] = int(round(dur_ms))
                    merged_list.append(s_obj)
                if merged_list:
                    cur_steps = merged_list

            def flush_ai() -> None:
                nonlocal cur_ai, cur_steps, pending_tools, pending_thought_seg, pending_thought_start_ms, pending_thought_measured
                if cur_ai is not None:
                    if cur_steps:
                        # Finalize any step left in_progress at turn end using last_event_end_ms
                        fin_steps: list[dict[str, Any]] = []
                        for st_item in cur_steps:
                            s_copy = dict(st_item)
                            if s_copy.get("status") == "in_progress" and s_copy.get("startedAt") and last_event_end_ms > s_copy["startedAt"]:
                                s_copy.setdefault("durationMs", int(round(last_event_end_ms - s_copy["startedAt"])))
                            fin_steps.append(s_copy)
                        cur_ai["steps"] = fin_steps
                    if cur_ai["text"] or cur_ai["thoughts"] or cur_ai["tools"]:
                        if saved_turns:
                            txt_fp = _thought_fingerprint(cur_ai["text"])
                            th_fp = _thought_fingerprint("".join(cur_ai["thoughts"]))
                            txt_head = re.sub(r"\s+", " ", cur_ai["text"].strip())[:80]
                            ai_ms = _parse_iso_ms(cur_ai.get("createdAt") or "")
                            best_t: dict[str, Any] | None = None
                            best_sc = 0
                            for cand in saved_turns:
                                cid = str(cand.get("id") or "")
                                if not cid or cid in used_turn_ids:
                                    continue
                                sc = 0
                                if txt_fp and cand.get("textFp") and txt_fp == cand["textFp"]:
                                    sc += 90
                                elif txt_head and cand.get("textHead") and len(txt_head) >= 16 and (
                                    txt_head.startswith(str(cand["textHead"])[:32])
                                    or str(cand["textHead"]).startswith(txt_head[:32])
                                ):
                                    sc += 65
                                if th_fp and cand.get("thoughtFp") and th_fp == cand["thoughtFp"]:
                                    sc += 50
                                if ai_ms > 0:
                                    ref_ms = float(cand.get("savedAt") or cand.get("turnStartAt") or 0)
                                    if ref_ms > 0:
                                        diff = abs(ai_ms - ref_ms)
                                        if diff <= 15_000:
                                            sc += 28
                                        elif diff <= 60_000:
                                            sc += 18
                                        elif sc == 0:
                                            continue
                                if sc > best_sc:
                                    best_sc = sc
                                    best_t = cand
                            if best_t is not None and best_sc >= 28:
                                used_turn_ids.add(str(best_t["id"]))
                                cur_ai["turnStats"] = {
                                    "id": best_t["id"],
                                    "totalMs": best_t["totalMs"],
                                    "initMs": best_t.get("initMs", 0),
                                    "thoughtMs": best_t.get("thoughtMs", 0),
                                    "toolMs": best_t.get("toolMs", 0),
                                    "streamMs": best_t.get("streamMs", 0),
                                    "otherMs": best_t.get("otherMs", 0),
                                    "toolCount": best_t.get("toolCount", len(cur_ai["tools"])),
                                    "replyChars": best_t.get("replyChars", len(cur_ai["text"].strip())),
                                    "thoughtChars": best_t.get("thoughtChars", 0),
                                    "fromBackend": True,
                                }
                        items.append(cur_ai)
                    cur_ai = None
                cur_steps = []
                pending_tools = []
                pending_thought_seg = None
                pending_thought_start_ms = 0.0
                pending_thought_measured = False

            with path.open("r", encoding="utf-8", errors="replace") as f:
                for idx, raw_line in enumerate(f):
                    line = raw_line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    f_obj = full_rows.get(idx)
                    if f_obj and f_obj.get("type") == obj.get("type"):
                        for k in ("content", "thinking"):
                            if f_obj.get(k):
                                obj[k] = f_obj[k]
                        if isinstance(f_obj.get("tool_calls"), list) and any(
                            isinstance(tc, dict) and str(tc.get("name") or "") == "update_steps"
                            for tc in f_obj["tool_calls"]
                        ):
                            obj["tool_calls"] = f_obj["tool_calls"]
                    kind = obj.get("type")
                    ts = obj.get("created_at") or ""
                    ts_ms = _parse_iso_ms(ts)

                    if kind == "USER_INPUT":
                        flush_ai()
                        if ts_ms > 0:
                            last_event_end_ms = ts_ms
                        raw_c = obj.get("content") or ""
                        m = USER_REQ_RE.search(raw_c)
                        text = redact_secrets(m.group(1).strip() if m else raw_c.split("<ADDITIONAL_METADATA>")[0].strip())
                        imgs = []
                        for med in obj.get("media") or []:
                            uri = med.get("uri") or ""
                            if uri:
                                fname = Path(uri).name
                                imgs.append({"url": f"/api/media?sessionId={session_id}&file={fname}"})
                        if text or imgs:
                            items.append({"role": "user", "id": idx, "text": text, "images": imgs, "createdAt": ts})

                    elif kind == "CHECKPOINT":
                        flush_ai()
                        if ts_ms > 0:
                            last_event_end_ms = ts_ms
                        items.append({"role": "divider", "id": idx, "text": "🗜️ 上下文已壓縮", "createdAt": ts})

                    elif kind in ("GENERIC", "TOOL_RESPONSE", "COMMAND_OUTPUT", "VIEW_FILE"):
                        raw_out = str(obj.get("content") or "")[:600]
                        m_cr = _TOOL_CREATED_RE.search(raw_out)
                        m_co = _TOOL_COMPLETED_RE.search(raw_out)
                        cr_ms = _parse_iso_ms(m_cr.group(1)) if m_cr else ts_ms
                        co_ms = _parse_iso_ms(m_co.group(1)) if m_co else ts_ms
                        if pending_thought_seg is not None and not pending_thought_measured and pending_thought_start_ms > 0 and cr_ms > pending_thought_start_ms:
                            th_dur = cr_ms - pending_thought_start_ms
                            if 0 < th_dur <= 600_000:
                                pending_thought_seg["durationMs"] = int(round(th_dur))
                        pending_thought_seg = None
                        pending_thought_start_ms = 0.0
                        pending_thought_measured = False
                        if pending_tools:
                            t_ref = pending_tools.pop(0)
                            if cr_ms > 0 and co_ms >= cr_ms:
                                t_dur = co_ms - cr_ms
                                if t_dur <= 3_600_000:
                                    t_ref["durationMs"] = int(round(t_dur))
                        if co_ms > last_event_end_ms:
                            last_event_end_ms = co_ms

                    elif kind == "PLANNER_RESPONSE":
                        pending_tools = []
                        if cur_ai is None:
                            cur_ai = {
                                "role": "ai",
                                "id": idx,
                                "model": _friendly_model(obj.get("model") or ""),
                                "thoughts": [],
                                "tools": [],
                                "segments": [],
                                "text": "",
                                "createdAt": ts,
                            }
                        else:
                            if obj.get("model"):
                                cur_ai["model"] = _friendly_model(obj.get("model") or "")
                            if ts:
                                cur_ai["createdAt"] = ts
                        if obj.get("thinking"):
                            th_s = redact_secrets(str(obj["thinking"]))
                            th_seg: dict[str, Any] = {"kind": "thought", "text": th_s}
                            saved_dur = thought_timings.get(_thought_fingerprint(th_s))
                            if isinstance(saved_dur, int) and saved_dur >= 100:
                                th_seg["durationMs"] = saved_dur
                                pending_thought_measured = True
                            else:
                                pending_thought_measured = False
                                # Estimate thinking duration from previous event end if available and no tool follows
                                if last_event_end_ms > 0 and ts_ms > last_event_end_ms:
                                    est = ts_ms - last_event_end_ms
                                    if 0 < est <= 600_000:
                                        th_seg["durationMs"] = int(round(est))
                            cur_ai["thoughts"].append(th_s)
                            cur_ai["segments"].append(th_seg)
                            pending_thought_seg = th_seg
                            pending_thought_start_ms = ts_ms
                        else:
                            pending_thought_seg = None
                            pending_thought_start_ms = 0.0
                            pending_thought_measured = False
                        if obj.get("content"):
                            c_s = redact_secrets(str(obj["content"]))
                            cur_ai["text"] = (cur_ai["text"] + "\n\n" + c_s).strip() if cur_ai["text"] else c_s
                            cur_ai["segments"].append({"kind": "text", "text": c_s})
                        for tc_idx, tc in enumerate(obj.get("tool_calls") or []):
                            tc_name = str(tc.get("name") or "tool")
                            tc_args = tc.get("args")
                            if tc_name == "update_steps" or (isinstance(tc_args, dict) and "steps" in tc_args):
                                raw_steps = tc_args.get("steps") if isinstance(tc_args, dict) else None
                                step_list: list[Any] | None = None
                                if isinstance(raw_steps, list):
                                    step_list = raw_steps
                                elif isinstance(raw_steps, str) and raw_steps.strip():
                                    try:
                                        parsed_s = json.loads(raw_steps)
                                        if isinstance(parsed_s, list):
                                            step_list = parsed_s
                                    except Exception:
                                        # Compact transcript.jsonl may truncate long JSON strings; recover complete items
                                        step_list = [
                                            {"status": m_st.group(1) or m_st.group(4), "title": m_st.group(2) or m_st.group(3)}
                                            for m_st in re.finditer(
                                                r'\{\s*"status"\s*:\s*"([^"]+)"\s*,\s*"title"\s*:\s*"([^"]+)"\s*\}|\{\s*"title"\s*:\s*"([^"]+)"\s*,\s*"status"\s*:\s*"([^"]+)"\s*\}',
                                                raw_steps,
                                            )
                                        ]
                                if isinstance(step_list, list) and step_list:
                                    _merge_hist_steps(step_list, ts_ms)
                            tc_obj: dict[str, Any] = {
                                "toolCallId": str(tc.get("id") or f"h_{idx}_{tc_idx}"),
                                "title": tc_name,
                                "status": "completed",
                                "rawInput": _redact_obj(tc_args),
                            }
                            cur_ai["tools"].append(tc_obj)
                            cur_ai["segments"].append({"kind": "tool", "tool": tc_obj})
                            pending_tools.append(tc_obj)
                        if ts_ms > last_event_end_ms:
                            last_event_end_ms = ts_ms

            flush_ai()
            with self._history_lock:
                if len(self._history_cache) >= 8:
                    self._history_cache.pop(next(iter(self._history_cache)))
                self._history_cache[session_id] = (cache_sig, items)

        total = len(items)
        end = total if before is None else max(0, min(before, total))
        start = max(0, end - max(1, min(limit, 100)))
        sliced = items[start:end]
        return {
            "ok": True,
            "sessionId": session_id,
            "items": sliced,
            "hasMore": start > 0,
            "nextBefore": start,
            "total": total,
        }
