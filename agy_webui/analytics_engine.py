"""Zero-token local analytics & subagent forensic engine for AGY WebUI v0.7."""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from telemetry import BRAIN_ROOT, QUOTA_SNAPSHOTS_PATH, SAFE_SESSION_RE, USER_REQ_RE, _friendly_model

TZ_TW = timezone(timedelta(hours=8))
_BASELINES_LOCK = threading.RLock()

_SECRET_REDACTION_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"AIza[0-9A-Za-z\-_]{20,}"), "[REDACTED_GOOGLE_KEY]"),
    (re.compile(r"\bsk-(?:proj-|ant-api\d+-)?[0-9A-Za-z\-_]{20,}"), "[REDACTED_SK_KEY]"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}"), "[REDACTED_GH_TOKEN]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"\bya29\.[0-9A-Za-z\-_.]{20,}"), "[REDACTED_OAUTH_TOKEN]"),
    (re.compile(r"\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,}\b"), "[REDACTED_DISCORD_TOKEN]"),
    (re.compile(r"(?i)\b(Bearer\s+)[A-Za-z0-9\-._~+/]{12,}=*"), r"\1[REDACTED]"),
    (
        re.compile(
            r"""(?i)\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|secret|token)\s*[:=]\s*["']?)([^\s"',;}{)\]]{6,})(["']?)"""
        ),
        r"\1[REDACTED]\3",
    ),
)


def _redact_secrets(text: str) -> str:
    """Redact common API keys, tokens, and secret assignments before returning forensic previews."""
    if not text:
        return text
    out = text
    for pat, repl in _SECRET_REDACTION_RULES:
        out = pat.sub(repl, out)
    return out

_LOCAL_3090_SOURCE_TITLES: dict[str, str] = {
    "chatroom": "助手空間私訊／聊天室（本地 GPU）",
    "radar": "社群熱度雷達審稿（本地 GPU）",
    "mcp_strata": "MCP 省偷啃分流（本地 GPU）",
    "compact": "本地記憶壓縮（本地 GPU）",
    "memory_diary": "記憶／日記／畫像（本地 GPU）",
    "briefing": "每日早報整理（本地 GPU）",
    "media_triage": "看圖／影片分診（本地 GPU）",
    "bg_complete": "本地背景推論（本地 GPU）",
}


def _read_baselines_doc(path: Path) -> dict[str, Any]:
    with _BASELINES_LOCK:
        try:
            if path.is_file():
                obj = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(obj, dict):
                    obj.setdefault("version", 1)
                    obj.setdefault("pools", {})
                    return obj
        except Exception:
            pass
        return {"version": 1, "pools": {}}


def _update_baselines_doc(path: Path, updater: Callable[[dict[str, Any]], bool]) -> dict[str, Any]:
    """Thread-safe read-modify-write for quota_baselines.json with unique tmp file and Windows retry."""
    with _BASELINES_LOCK:
        doc = _read_baselines_doc(path)
        if not updater(doc):
            return doc
        doc["updatedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_p = path.with_name(f"{path.stem}.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp")
        try:
            tmp_p.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            for attempt in range(3):
                try:
                    os.replace(tmp_p, path)
                    break
                except PermissionError:
                    if attempt == 2:
                        raise
                    time.sleep(0.03)
        except Exception:
            try:
                if tmp_p.exists():
                    tmp_p.unlink()
            except Exception:
                pass
        return doc


def _load_local_3090_usage(data_dir: Path | None) -> list[dict[str, Any]]:
    """Read unified local 本地 GPU background/MCP/chatroom/radar/media usage JSONL safely."""
    if not data_dir:
        return []
    path = Path(data_dir) / "local_3090_usage.jsonl"
    if not path.is_file():
        return []
    out: list[dict[str, Any]] = []
    try:
        for ln in path.read_text(encoding="utf-8", errors="replace").splitlines():
            s = ln.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            pt = max(0, int(obj.get("promptTokens") or 0))
            ct = max(0, int(obj.get("completionTokens") or 0))
            if pt <= 0 and ct <= 0:
                continue
            out.append(
                {
                    "ts": float(obj.get("ts") or 0.0),
                    "source": str(obj.get("source") or "bg_complete"),
                    "label": str(obj.get("label") or ""),
                    "model": str(obj.get("model") or "local-strata"),
                    "promptTokens": pt,
                    "cachedTokens": min(pt, max(0, int(obj.get("cachedTokens") or 0))),
                    "completionTokens": ct,
                    "elapsedSec": max(0.0, float(obj.get("elapsedSec") or 0.0)),
                }
            )
    except Exception:
        pass
    return out

MODEL_META_RULES: list[tuple[str, str, str, str]] = [
    ("orchestrator-neon", "Orchestrator (Neon)", "🎼", "#c084fc"),
    ("orchestrator-argon", "Orchestrator (Argon)", "🎼", "#fb7185"),
    ("orchestrator-g1-pro", "Orchestrator (Argon)", "🎼", "#fb7185"),
    ("orchestrator", "Orchestrator (Carbon)", "🎼", "#818cf8"),
    ("4-neon", "Gemini 4 Neon (Neon)", "💜", "#a855f7"),
    ("4-carbon", "Gemini 4 Carbon (Carbon)", "💎", "#6366f1"),
    ("4-hydrogen", "Gemini 4 Hydrogen (Hydrogen)", "💙", "#38bdf8"),
    ("4-argon", "Gemini 4 Argon (Argon)", "❤️", "#fb7185"),
    ("3.8-flash", "Gemini 3.8 Flash (Flash)", "⚡", "#facc15"),
    ("opus", "Claude Opus", "🟠", "#f97316"),
    ("sonnet", "Claude Sonnet", "🔶", "#fb923c"),
    ("gpt-oss", "GPT-OSS 120B", "🟢", "#34d399"),
    ("local-strata", "本地模型 (0額度)", "🏠", "#2dd4bf"),
    ("qwen", "本地模型 (0額度)", "🏠", "#2dd4bf"),
]

CONVID_RE = re.compile(r"conversationId['\"]?\s*[:=]\s*['\"]?([a-f0-9-]{8,64})", re.I)
UUID_RE = re.compile(r"\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b", re.I)


def classify_model(model_id: str) -> tuple[str, str, str, str]:
    """Return (canonical_key, display_label, emoji, color)."""
    try:
        from cache_ttl import resolve_model_placeholder
        model_id = resolve_model_placeholder(model_id)
    except Exception:
        pass
    low = (model_id or "").strip().lower()
    if not low:
        return ("unknown", "未知模型", "⚪", "#94a3b8")
    if low.startswith("local:") or "qwen" in low or "strata" in low or "local-strata" in low:
        return ("local-strata", "本地模型 (0額度)", "🏠", "#2dd4bf")
    for needle, label, emoji, color in MODEL_META_RULES:
        if needle in low:
            key = "local-strata" if needle in ("local-strata", "qwen") else needle
            return (key, label, emoji, color)
    return (low, _friendly_model(model_id), "🔹", "#60a5fa")


def normalize_acp_model_id(raw_model: str) -> tuple[str, str]:
    """Map transcript model string like 'gemini-4-neon-high' -> ('gemini-4-neon', 'high')."""
    try:
        from cache_ttl import resolve_model_placeholder
        raw_model = resolve_model_placeholder(raw_model)
    except Exception:
        pass
    s = (raw_model or "").strip().lower()
    if not s:
        return ("", "")
    thought = ""
    for lvl in ("xhigh", "high", "medium", "low"):
        suf = "-" + lvl
        if s.endswith(suf) and not s.startswith("gpt-oss"):
            thought = lvl
            s = s[: -len(suf)]
            break
    if "orchestrator-neon" in s:
        return ("gemini-pro-orchestrator-neon", thought)
    if "orchestrator-argon" in s or "orchestrator-g1-pro" in s:
        return ("gemini-pro-orchestrator-argon", thought)
    if "orchestrator" in s:
        return ("gemini-pro-orchestrator", thought)
    if "4-neon" in s:
        return ("gemini-4-neon", thought)
    if "4-carbon" in s:
        return ("gemini-4-carbon", thought)
    if "4-hydrogen" in s:
        return ("gemini-4-hydrogen", thought)
    if "4-argon" in s:
        return ("gemini-4-argon", thought)
    if "3.8-flash" in s:
        return ("gemini-3.8-flash", thought)
    if "opus" in s:
        return ("claude-opus-5-5", thought)
    if "sonnet" in s:
        return ("claude-sonnet-5-5", thought)
    if "gpt-oss" in s:
        return ("gpt-oss-120b-medium", thought)
    return (s, thought)


def is_200k_model(model_id: str) -> bool:
    low = (model_id or "").lower()
    return ("claude" in low) or ("gpt" in low)


# Unified tok/s speed estimation (shared between Model Value Matrix and Range Speed Ranking):
# - Cloud models filter out slow network/subagent/approval-heavy tools and use P75 for clean generation speed
# - Local Strata uses exact llama.cpp elapsedSec (genTok / genSec)
_SLOW_TPS_TOOLS = {
    "search_web",
    "invoke_subagent",
    "call_mcp_tool",
    "run_workflow",
    "ask_question",
    "schedule",
}
_FAST_TPS_TOOLS = {
    "read_file",
    "edit_file",
    "write_file",
    "update_steps",
    "list_resources",
    "read_resource",
    "send_message",
    "manage_task",
    "manage_subagents",
    "define_subagent",
}


def _record_cloud_tps(
    gen_tok_sec: dict[str, Any],
    dur_s: float,
    out_t: int,
    tools: list[str] | None,
    *,
    tok_key: str = "genTok",
    sec_key: str = "genSec",
    raw_key: str | None = None,
    fast_key: str = "tpsFast",
    noslow_key: str = "tpsNoSlow",
) -> None:
    if dur_s >= 1.0 and out_t >= 20:
        gen_tok_sec[tok_key] += out_t
        gen_tok_sec[sec_key] += dur_s
        if raw_key is not None:
            gen_tok_sec[raw_key].append(out_t / dur_s)
    if 1.0 <= dur_s <= 120.0 and out_t >= 80:
        step_tps = out_t / dur_s
        if 5.0 <= step_tps <= 400.0:
            tlist = tools or []
            if tlist and all(t in _FAST_TPS_TOOLS for t in tlist):
                gen_tok_sec[fast_key].append(step_tps)
            if not any(t in _SLOW_TPS_TOOLS for t in tlist):
                gen_tok_sec[noslow_key].append(step_tps)


def _compute_tps_stats(
    *,
    is_local: bool,
    gen_tok: int,
    gen_sec: float,
    tps_fast: list[float] | None = None,
    tps_noslow: list[float] | None = None,
    tps_raw: list[float] | None = None,
    fallback_tps: float = 0.0,
) -> dict[str, Any]:
    raw_avg = round(gen_tok / gen_sec, 1) if gen_sec > 0 else 0.0
    raw_sorted = sorted(tps_raw or [])
    if is_local:
        avg_tps = raw_avg if raw_avg > 0 else round(float(fallback_tps or 0.0), 1)
        if raw_sorted:
            p90 = round(raw_sorted[min(len(raw_sorted) - 1, int(len(raw_sorted) * 0.9))], 1)
            med = round(raw_sorted[len(raw_sorted) // 2], 1)
        else:
            p90 = avg_tps
            med = avg_tps
        return {
            "avgTps": avg_tps,
            "peakTps": max(avg_tps, p90) if avg_tps > 0 else p90,
            "medianTps": med,
            "rawAvgTps": raw_avg,
            "speedSamples": len(raw_sorted),
            "tpsMethod": "local_exact",
        }

    fast = tps_fast or []
    noslow = tps_noslow or []
    pool = fast if len(fast) >= 5 else noslow
    if pool:
        s_arr = sorted(pool)
        p75 = round(s_arr[min(len(s_arr) - 1, int(len(s_arr) * 0.75))], 1)
        p90 = round(s_arr[min(len(s_arr) - 1, int(len(s_arr) * 0.90))], 1)
        med = round(s_arr[len(s_arr) // 2], 1)
        return {
            "avgTps": p75,
            "peakTps": max(p75, p90),
            "medianTps": med,
            "rawAvgTps": raw_avg,
            "speedSamples": len(s_arr),
            "tpsMethod": "clean_p75",
        }

    # Fallback when a short range has too few clean >=80tok steps
    avg_tps = raw_avg if raw_avg > 0 else round(float(fallback_tps or 0.0), 1)
    if raw_sorted:
        p90 = round(raw_sorted[min(len(raw_sorted) - 1, int(len(raw_sorted) * 0.90))], 1)
        med = round(raw_sorted[len(raw_sorted) // 2], 1)
    else:
        p90 = avg_tps
        med = avg_tps
    return {
        "avgTps": avg_tps,
        "peakTps": max(avg_tps, p90) if avg_tps > 0 else p90,
        "medianTps": med,
        "rawAvgTps": raw_avg,
        "speedSamples": len(raw_sorted),
        "tpsMethod": "raw_fallback",
    }


def _parse_iso_ts(raw: str) -> float:
    s = (raw or "").strip()
    if not s:
        return 0.0
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return 0.0


def _clean_arg_str(v: Any) -> str:
    s = str(v or "").strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            s = json.loads(s)
        except Exception:
            s = s[1:-1]
    return str(s)


def _extract_user_text(raw: str) -> str:
    m = USER_REQ_RE.search(raw or "")
    if m:
        return m.group(1).strip()
    return str(raw or "").split("<ADDITIONAL_METADATA>")[0].strip()


class AnalyticsEngine:
    """Zero-token incremental scanner over local transcripts for dashboard & subagents."""

    def __init__(self, sessions_store: Any, memory_engine: Any = None, scheduler: Any = None) -> None:
        self._sessions = sessions_store
        self._memory = memory_engine
        self._scheduler = scheduler
        self._lock = threading.Lock()
        # session_id -> (mtime_ns, size, parsed_summary_dict)
        self._cache: dict[str, tuple[int, int, dict[str, Any]]] = {}

    def _parse_session_file(self, sid: str, tpath: Path) -> dict[str, Any]:
        steps: list[dict[str, Any]] = []
        tools: list[dict[str, Any]] = []
        subagent_invokes: dict[str, dict[str, Any]] = {}
        pending_sub_calls: list[dict[str, Any]] = []
        compacts: list[float] = []
        sys_errors: list[dict[str, Any]] = []
        user_turns: list[float] = []
        latencies_ms: list[int] = []
        last_user_ts = 0.0
        last_model = ""
        first_ts = 0.0
        last_ts = 0.0
        last_status = "done"
        awaiting_planner_idx: int | None = None

        try:
            with tpath.open("r", encoding="utf-8", errors="replace") as f:
                for raw_line in f:
                    line = raw_line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue

                    stype = obj.get("type") or ""
                    ts = _parse_iso_ts(str(obj.get("created_at") or ""))
                    if ts > 0:
                        if first_ts == 0.0 or ts < first_ts:
                            first_ts = ts
                        if ts > last_ts:
                            last_ts = ts

                    if stype == "USER_INPUT":
                        awaiting_planner_idx = None
                        if ts > 0:
                            user_turns.append(ts)
                            last_user_ts = ts
                        txt = _extract_user_text(str(obj.get("content") or ""))
                        if txt.strip().lower() == "/compact" and ts > 0:
                            compacts.append(ts)
                        continue

                    if stype == "CHECKPOINT":
                        if ts > 0:
                            compacts.append(ts)
                        continue

                    if stype == "ERROR_MESSAGE":
                        err_txt = str(obj.get("error") or obj.get("content") or "")[:180]
                        sys_errors.append({"ts": ts, "error": err_txt})
                        last_status = "error"
                        continue

                    if stype == "PLANNER_RESPONSE":
                        in_tok = int(obj.get("input_tokens") or 0)
                        cache_tok = int(obj.get("cache_read_tokens") or 0)
                        out_tok = int(obj.get("output_tokens") or 0)
                        model = str(obj.get("model") or "")
                        if model:
                            last_model = model
                        if last_user_ts > 0 and ts > last_user_ts:
                            diff_ms = int((ts - last_user_ts) * 1000)
                            if 50 <= diff_ms <= 600_000:
                                latencies_ms.append(diff_ms)
                            last_user_ts = 0.0

                        tcalls = obj.get("tool_calls") or []
                        call_names: list[str] = []
                        if isinstance(tcalls, list):
                            for tc in tcalls:
                                if not isinstance(tc, dict):
                                    continue
                                tname = str(tc.get("name") or "").strip()
                                if not tname:
                                    continue
                                call_names.append(tname)
                                if tname == "invoke_subagent":
                                    args = tc.get("args") or {}
                                    if isinstance(args, dict):
                                        pending_sub_calls.append(
                                            {
                                                "role": _clean_arg_str(args.get("Role")),
                                                "typeName": _clean_arg_str(args.get("TypeName")),
                                                "prompt": _clean_arg_str(args.get("Prompt"))[:400],
                                                "ts": ts,
                                            }
                                        )

                        think_t, ans_t = self._split_output_tokens(
                            out_tok,
                            obj.get("thinking") or obj.get("thought") or "",
                            obj.get("content") or "",
                            tcalls,
                        )
                        steps.append(
                            {
                                "ts": ts,
                                "model": model,
                                "in": in_tok,
                                "cache": cache_tok,
                                "out": out_tok,
                                "think": think_t,
                                "ans": ans_t,
                                "tools": call_names,
                                "durSec": 0.0,
                            }
                        )
                        awaiting_planner_idx = (len(steps) - 1) if (call_names and ts > 0 and out_tok > 0) else None
                        st = str(obj.get("status") or "").upper()
                        last_status = "error" if st == "ERROR" else "done"
                        continue

                    if stype == "GENERIC":
                        if awaiting_planner_idx is not None and ts > 0:
                            p_step = steps[awaiting_planner_idx]
                            dur = ts - float(p_step["ts"] or 0.0)
                            if 1.0 <= dur <= 180.0:
                                p_step["durSec"] = round(dur, 2)
                            awaiting_planner_idx = None
                        st = str(obj.get("status") or "").upper()
                        is_err = st == "ERROR" or bool(obj.get("error"))
                        content = str(obj.get("content") or "")
                        err_msg = str(obj.get("error") or "")
                        # Try to attribute tool name from recent planner step
                        tname = ""
                        if steps and steps[-1]["tools"]:
                            tname = steps[-1]["tools"][0]
                        tools.append(
                            {
                                "ts": ts,
                                "name": tname,
                                "ok": not is_err,
                                "err": err_msg[:140] if is_err else "",
                            }
                        )
                        if pending_sub_calls:
                            m_cid = CONVID_RE.search(content) or UUID_RE.search(content)
                            if m_cid:
                                cid = m_cid.group(1)
                                info = pending_sub_calls.pop(0)
                                subagent_invokes[cid] = info
                        if is_err:
                            last_status = "error"
        except OSError:
            pass

        # Deduplicate compact timestamps within 5s (USER_INPUT '/compact' + CHECKPOINT)
        compacts_dedup: list[float] = []
        for t in sorted(compacts):
            if not compacts_dedup or (t - compacts_dedup[-1]) > 5.0:
                compacts_dedup.append(t)

        return {
            "sessionId": sid,
            "steps": steps,
            "tools": tools,
            "subagentInvokes": subagent_invokes,
            "compacts": compacts_dedup,
            "sysErrors": sys_errors,
            "userTurns": user_turns,
            "latenciesMs": latencies_ms,
            "lastModel": last_model,
            "firstTs": first_ts,
            "lastTs": last_ts,
            "lastStatus": last_status,
        }

    def get_session_parsed(self, sid: str) -> dict[str, Any] | None:
        if not sid or not SAFE_SESSION_RE.match(sid):
            return None
        tpath = BRAIN_ROOT / sid / ".system_generated" / "logs" / "transcript.jsonl"
        if not tpath.is_file():
            return None
        try:
            st = tpath.stat()
        except OSError:
            return None
        with self._lock:
            cached = self._cache.get(sid)
            if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                return cached[2]
        parsed = self._parse_session_file(sid, tpath)
        with self._lock:
            self._cache[sid] = (st.st_mtime_ns, st.st_size, parsed)
        return parsed

    def get_subagent_roles_for_parent(self, parent_sid: str) -> dict[str, dict[str, Any]]:
        parsed = self.get_session_parsed(parent_sid)
        if not parsed:
            return {}
        return dict(parsed.get("subagentInvokes") or {})

    def _resolve_titles_and_parents(self) -> tuple[dict[str, str], dict[str, str], set[str]]:
        titles: dict[str, str] = {}
        parents: dict[str, str] = {}
        subagent_ids: set[str] = set()
        if self._sessions is not None:
            try:
                rows = self._sessions._read_db_rows()
                custom = dict(self._sessions._meta.get("titles") or {})
                for r in rows:
                    sid = r["sessionId"]
                    titles[sid] = self._sessions._resolve_display_title(
                        sid, r.get("rawTitle", ""), r.get("preview", ""), custom
                    )
                    if r.get("parentId"):
                        parents[sid] = r["parentId"]
                        subagent_ids.add(sid)
                    elif int(r.get("nestingDepth") or 0) > 0:
                        subagent_ids.add(sid)
            except Exception:
                pass
        return titles, parents, subagent_ids

    def _load_and_sync_reset_cycles(
        self,
        quota_snapshot: dict[str, Any] | None,
        now_ts: float,
    ) -> list[dict[str, Any]]:
        """Persist & auto-detect official quota reset cycles (early/unannounced resets AND full 7-day normal resets)."""
        baselines_path = Path(__file__).resolve().parent / "data" / "quota_baselines.json"
        doc = _read_baselines_doc(baselines_path)
        pools_hist = doc.setdefault("pools", {})
        cycles: list[dict[str, Any]] = list(doc.get("resetCycles")) if isinstance(doc.get("resetCycles"), list) else []
        dirty = False

        # Bootstrap from recorded pools.gemini history if resetCycles has not been initialized yet
        if not cycles:
            gem_hist = pools_hist.get("gemini") or []
            parsed_hist: list[tuple[float, float, dict[str, Any]]] = []
            for h in gem_hist:
                end_ts = _parse_iso_ts(str(h.get("resetTime") or ""))
                if end_ts > 0:
                    parsed_hist.append((end_ts - 7 * 86400, end_ts, h))
            parsed_hist.sort(key=lambda x: x[0])

            if parsed_hist:
                first_start = parsed_hist[0][0]
                cycles.append(
                    {
                        "id": "pre_reset",
                        "index": 0,
                        "kind": "initial",
                        "label": "創帳初期（首次重置前）",
                        "shortLabel": "創帳初期",
                        "startTs": 0.0,
                        "endTs": round(first_start, 1),
                        "expectedEndTs": round(first_start, 1),
                        "expectedEndIso": datetime.fromtimestamp(first_start, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "completedFullWeek": False,
                        "note": "開帳至首次官方提前重置前",
                    }
                )
                for idx, (st_ts, exp_end_ts, h) in enumerate(parsed_hist, start=1):
                    actual_end = parsed_hist[idx][0] if idx < len(parsed_hist) else 0.0
                    # First two recorded resets in 2026-11 were both unannounced/early official resets
                    prev_st = parsed_hist[idx - 2][0] if idx >= 2 else 0.0
                    gap_days = ((st_ts - prev_st) / 86400.0) if prev_st > 0 else 1.5
                    is_normal = idx >= 2 and gap_days >= 6.5
                    kind = "normal_weekly" if is_normal else "official_early"
                    lbl = f"第 {idx} 次正常滿週重置" if is_normal else f"第 {idx} 次官方擅自重置"
                    cycles.append(
                        {
                            "id": f"reset_{idx}",
                            "index": idx,
                            "kind": kind,
                            "label": lbl,
                            "shortLabel": f"第 {idx} 次重置",
                            "startTs": round(st_ts, 1),
                            "endTs": round(actual_end, 1),
                            "expectedEndTs": round(exp_end_ts, 1),
                            "expectedEndIso": str(h.get("resetTime") or ""),
                            "completedFullWeek": bool(actual_end > 0 and (actual_end - st_ts) >= 6.5 * 86400),
                            "recordedUsedPct": float(h.get("usedPct") or 0.0),
                            "note": str(h.get("note") or h.get("label") or ""),
                        }
                    )
                dirty = True

        # Auto-detect live Gemini pool resetTime changes (early reset OR normal full 7-day weekly reset!)
        live_reset_iso = ""
        live_used_pct = None
        live_h5_rem = None
        for g in (quota_snapshot or {}).get("groups") or []:
            gname = str(g.get("name") or "").lower()
            if "gemini" in gname and "argon" not in gname:
                buckets = g.get("buckets") or []
                wb = next((b for b in buckets if str(b.get("window") or "").lower() == "weekly"), None)
                h5b = next((b for b in buckets if str(b.get("window") or "").lower() == "5h"), None)
                if h5b and isinstance(h5b.get("remainingPct"), (int, float)):
                    live_h5_rem = float(h5b["remainingPct"])
                if wb:
                    live_reset_iso = str(wb.get("resetTime") or "")
                    rem = wb.get("remainingPct")
                    if isinstance(rem, (int, float)):
                        live_used_pct = round(max(0.0, 100.0 - float(rem)), 2)
                break

        live_end_ts = _parse_iso_ts(live_reset_iso) if live_reset_iso else 0.0
        # Guard against transient account-switch / uninitialized 100% snapshots (w=100%, h5=None, drifting wReset)
        snapshot_is_locked = (
            live_end_ts > 0
            and live_end_ts <= now_ts + 7 * 86400 + 3600
            and live_used_pct is not None
            and live_used_pct >= 0.2
            and live_h5_rem is not None
        )
        if snapshot_is_locked:
            live_start_ts = live_end_ts - 7 * 86400
            real_cycles = [c for c in cycles if int(c.get("index") or 0) > 0]
            if not real_cycles:
                cycles.append(
                    {
                        "id": "reset_1",
                        "index": 1,
                        "kind": "normal_weekly",
                        "label": "第 1 次重置週期",
                        "shortLabel": "第 1 次重置",
                        "startTs": round(live_start_ts, 1),
                        "endTs": 0.0,
                        "expectedEndTs": round(live_end_ts, 1),
                        "expectedEndIso": live_reset_iso,
                        "completedFullWeek": False,
                        "recordedUsedPct": live_used_pct or 0.0,
                        "note": "自動偵測重置視窗",
                    }
                )
                dirty = True
            else:
                last_c = real_cycles[-1]
                last_exp_end = float(last_c.get("expectedEndTs") or 0.0)
                if live_end_ts > last_exp_end + 6 * 3600:
                    # A new reset cycle has started! Classify whether previous survived a full week (>= 6.5 days)
                    prev_start = float(last_c.get("startTs") or 0.0)
                    survived_days = (live_start_ts - prev_start) / 86400.0 if prev_start > 0 else 7.0
                    is_normal = survived_days >= 6.5
                    last_c["endTs"] = round(live_start_ts, 1)
                    last_c["completedFullWeek"] = is_normal
                    next_idx = int(last_c.get("index") or len(real_cycles)) + 1
                    kind = "normal_weekly" if is_normal else "official_early"
                    lbl = f"第 {next_idx} 次正常滿週重置" if is_normal else f"第 {next_idx} 次官方擅自重置"
                    note = (
                        f"上一輪撐滿 {survived_days:.1f} 天正常換週！"
                        if is_normal
                        else f"上一輪僅撐 {max(0.0, survived_days):.1f} 天即遭官方提前重置"
                    )
                    cycles.append(
                        {
                            "id": f"reset_{next_idx}",
                            "index": next_idx,
                            "kind": kind,
                            "label": lbl,
                            "shortLabel": f"第 {next_idx} 次重置",
                            "startTs": round(live_start_ts, 1),
                            "endTs": 0.0,
                            "expectedEndTs": round(live_end_ts, 1),
                            "expectedEndIso": live_reset_iso,
                            "completedFullWeek": False,
                            "recordedUsedPct": live_used_pct or 0.0,
                            "note": note,
                        }
                    )
                    dirty = True
                elif (
                    abs(live_end_ts - last_exp_end) <= 6 * 3600
                    and live_used_pct is not None
                    and abs(float(last_c.get("recordedUsedPct") or 0.0) - live_used_pct) >= 0.2
                ):
                    last_c["recordedUsedPct"] = live_used_pct
                    dirty = True

        if dirty:
            def _save_cycles(latest: dict[str, Any]) -> bool:
                latest["resetCycles"] = cycles
                return True

            _update_baselines_doc(baselines_path, _save_cycles)
        return cycles

    def _resolve_time_window(
        self,
        range_key: str,
        period: str,
        reset_cycles: list[dict[str, Any]],
        now_dt: datetime,
    ) -> dict[str, Any]:
        """Resolve all supported calculation modes: all, week (Mon-Sun), day, reset_N / pre_reset, plus legacy 7d/30d/today."""
        now_ts = now_dt.timestamp()
        rk = (range_key or "latest_reset").lower().strip()
        pid = (period or "").strip()

        def _fmt_dt(ts: float) -> str:
            return datetime.fromtimestamp(ts, TZ_TW).strftime("%Y-%m-%d %H:%M") if ts > 0 else "開帳起"

        real_resets = [c for c in reset_cycles if int(c.get("index") or 0) > 0]
        if rk == "latest_reset":
            if real_resets:
                rk = str(real_resets[-1]["id"])
            else:
                rk = "week"

        # 1. All-time (account creation -> now)
        if rk == "all":
            return {
                "range": "all",
                "period": "all",
                "startTs": 0.0,
                "endTs": 0.0,
                "hourlyMode": False,
                "label": "🌟 創帳號至今",
                "rangeDesc": "創帳號首日 ～ 至今（全部歷史）",
            }

        # 2. Natural calendar week (Monday 00:00 -> Sunday 23:59:59, split at Sun->Mon midnight)
        if rk == "week":
            mon_dt = None
            if pid:
                try:
                    d0 = datetime.strptime(pid[:10], "%Y-%m-%d").replace(tzinfo=TZ_TW)
                    mon_dt = d0 - timedelta(days=d0.weekday())
                except Exception:
                    mon_dt = None
            if mon_dt is None:
                d_today = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
                mon_dt = d_today - timedelta(days=d_today.weekday())
            sun_end = mon_dt + timedelta(days=7)
            sun_disp = mon_dt + timedelta(days=6)
            cur_mon = now_dt.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=now_dt.weekday())
            tag = "本週" if mon_dt.date() == cur_mon.date() else "歷史週"
            wk_key = mon_dt.strftime("%Y-%m-%d")
            return {
                "range": "week",
                "period": wk_key,
                "startTs": mon_dt.timestamp(),
                "endTs": sun_end.timestamp(),
                "hourlyMode": False,
                "label": f"📅 每週（{tag} {mon_dt.strftime('%m/%d')} 一～{sun_disp.strftime('%m/%d')} 日）",
                "rangeDesc": f"{mon_dt.strftime('%Y-%m-%d')} (一) 00:00 ～ {sun_disp.strftime('%Y-%m-%d')} (日) 23:59",
            }

        # 3. Daily (00:00 -> 23:59:59, supports any specific date via period=YYYY-MM-DD)
        if rk in ("day", "today"):
            day_dt = None
            if pid and rk == "day":
                try:
                    day_dt = datetime.strptime(pid[:10], "%Y-%m-%d").replace(tzinfo=TZ_TW)
                except Exception:
                    day_dt = None
            if day_dt is None:
                day_dt = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
            nxt_dt = day_dt + timedelta(days=1)
            wday = "一二三四五六日"[day_dt.weekday()]
            is_today = day_dt.date() == now_dt.date()
            d_key = day_dt.strftime("%Y-%m-%d")
            return {
                "range": "day",
                "period": d_key,
                "startTs": day_dt.timestamp(),
                "endTs": nxt_dt.timestamp(),
                "hourlyMode": True,
                "label": f"📆 每日（{'今日 ' if is_today else ''}{day_dt.strftime('%m/%d')} 週{wday}）",
                "rangeDesc": f"{d_key} (週{wday}) 00:00 ～ 23:59",
            }

        # 4. Official reset cycles: reset_1, reset_2, ..., pre_reset, or range="reset" with period
        target_cid = ""
        if rk == "reset":
            target_cid = pid or (str(real_resets[-1]["id"]) if real_resets else "")
        elif rk == "pre_reset" or rk.startswith("reset_"):
            target_cid = rk
        if target_cid:
            cyc = next((c for c in reset_cycles if str(c.get("id")) == target_cid), None)
            if cyc is None and real_resets:
                cyc = real_resets[-1]
            if cyc is not None:
                st = float(cyc.get("startTs") or 0.0)
                en = float(cyc.get("endTs") or 0.0)
                span = ((en if en > 0 else now_ts) - st) if st > 0 else 3 * 86400
                kind = str(cyc.get("kind") or "official_early")
                ico = "🏆" if kind == "normal_weekly" else ("🌱" if kind == "initial" else "⚠️")
                end_txt = _fmt_dt(en) if en > 0 else "至今（進行中）"
                return {
                    "range": str(cyc["id"]),
                    "period": str(cyc["id"]),
                    "startTs": st,
                    "endTs": en,
                    "hourlyMode": bool(st > 0 and span <= 36 * 3600),
                    "label": f"{ico} {cyc.get('label') or cyc['id']}",
                    "rangeDesc": f"{_fmt_dt(st)} ～ {end_txt}",
                }

        # 5. Legacy fallback (7d / 30d)
        if rk == "30d":
            st = now_ts - 30 * 86400
            return {
                "range": "30d",
                "period": "30d",
                "startTs": st,
                "endTs": 0.0,
                "hourlyMode": False,
                "label": "近 30 天",
                "rangeDesc": f"{_fmt_dt(st)} ～ 至今",
            }
        st = now_ts - 7 * 86400
        return {
            "range": "7d",
            "period": "7d",
            "startTs": st,
            "endTs": 0.0,
            "hourlyMode": False,
            "label": "近 7 天",
            "rangeDesc": f"{_fmt_dt(st)} ～ 至今",
        }

    def get_analytics(
        self,
        range_key: str = "latest_reset",
        model_filter: str = "",
        quota_snapshot: dict[str, Any] | None = None,
        period: str = "",
        source: str = "agy",
        claude_sessions: tuple[list[dict[str, Any]], dict[str, str]] | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        now_dt = datetime.now(TZ_TW)
        now_ts = now_dt.timestamp()

        reset_cycles = self._load_and_sync_reset_cycles(quota_snapshot, now_ts)
        win = self._resolve_time_window(range_key, period, reset_cycles, now_dt)
        rk = win["range"]
        cutoff_ts = float(win["startTs"])
        end_ts = float(win["endTs"])
        hourly_mode = bool(win["hourlyMode"])

        def _in_win(ts: float) -> bool:
            if cutoff_ts > 0 and ts < cutoff_ts:
                return False
            if end_ts > 0 and ts >= end_ts:
                return False
            return True

        mf = (model_filter or "").strip().lower()
        is_claude_src = (source or "").strip().lower() == "claude"
        claude_parsed_map: dict[str, dict[str, Any]] = {}
        if is_claude_src:
            c_list, c_titles = claude_sessions if claude_sessions is not None else ([], {})
            titles = dict(c_titles)
            parents, subagent_ids = {}, set()
            brain_ids = []
            for cp in c_list:
                csid = str(cp.get("sessionId") or "")
                if csid:
                    brain_ids.append(csid)
                    claude_parsed_map[csid] = cp
        else:
            titles, parents, subagent_ids = self._resolve_titles_and_parents()
            brain_ids = []
            if BRAIN_ROOT.is_dir():
                for d in BRAIN_ROOT.iterdir():
                    if d.is_dir() and SAFE_SESSION_RE.match(d.name):
                        brain_ids.append(d.name)

        total_in = 0
        total_cache = 0
        total_out = 0
        total_steps = 0
        local_in = 0
        local_cache = 0
        local_out = 0
        local_steps = 0
        total_user_turns = 0
        total_compacts = 0
        total_sys_errors = 0
        total_tool_calls = 0
        tool_ok_total = 0
        tool_fail_total = 0
        active_sessions: set[str] = set()
        active_subagents: set[str] = set()
        all_latencies: list[int] = []

        # Full-history multi-dimension ledger accumulators (computed in the same single pass!)
        def _new_ledger_row() -> dict[str, Any]:
            return {
                "steps": 0,
                "uncached": 0,
                "cacheRead": 0,
                "output": 0,
                "localTotal": 0,
                "localSteps": 0,
                "byModel": {},
            }

        all_time_acc = _new_ledger_row()
        earliest_ts = 0.0
        week_acc: dict[str, dict[str, Any]] = {}   # key = Monday YYYY-MM-DD
        day_acc: dict[str, dict[str, Any]] = {}    # key = YYYY-MM-DD
        cycle_acc: dict[str, dict[str, Any]] = {str(c["id"]): _new_ledger_row() for c in reset_cycles}

        def _add_ledger(acc: dict[str, Any], ts: float, in_t: int, c_t: int, o_t: int, m_key: str, is_local: bool) -> None:
            if is_local:
                acc["localTotal"] += in_t + c_t + o_t
                acc["localSteps"] += 1
            else:
                acc["steps"] += 1
                acc["uncached"] += in_t
                acc["cacheRead"] += c_t
                acc["output"] += o_t
                acc["byModel"][m_key] = acc["byModel"].get(m_key, 0) + in_t + c_t + o_t

        def _record_all_dimensions(ts: float, in_t: int, c_t: int, o_t: int, m_key: str, is_local: bool) -> None:
            nonlocal earliest_ts
            _add_ledger(all_time_acc, ts, in_t, c_t, o_t, m_key, is_local)
            if ts > 0:
                if earliest_ts == 0.0 or ts < earliest_ts:
                    earliest_ts = ts
                dt_l = datetime.fromtimestamp(ts, TZ_TW)
                d_key = dt_l.strftime("%Y-%m-%d")
                mon_dt = dt_l - timedelta(days=dt_l.weekday())
                w_key = mon_dt.strftime("%Y-%m-%d")
                _add_ledger(day_acc.setdefault(d_key, _new_ledger_row()), ts, in_t, c_t, o_t, m_key, is_local)
                _add_ledger(week_acc.setdefault(w_key, _new_ledger_row()), ts, in_t, c_t, o_t, m_key, is_local)
                for cyc in reset_cycles:
                    st_c = float(cyc.get("startTs") or 0.0)
                    en_c = float(cyc.get("endTs") or 0.0)
                    if (st_c == 0.0 or ts >= st_c) and (en_c == 0.0 or ts < en_c):
                        _add_ledger(cycle_acc[str(cyc["id"])], ts, in_t, c_t, o_t, m_key, is_local)
                        break

        # Aggregators
        series_map: dict[str, dict[str, Any]] = {}
        model_map: dict[str, dict[str, Any]] = {}
        tool_map: dict[str, dict[str, Any]] = {}
        heatmap = [[0 for _ in range(24)] for _ in range(7)]  # 0=Mon..6=Sun
        cold_starts: list[dict[str, Any]] = []
        session_stats: list[dict[str, Any]] = []
        sub_count_by_parent: dict[str, int] = {}
        for child_id, pid in parents.items():
            sub_count_by_parent[pid] = sub_count_by_parent.get(pid, 0) + 1

        if hourly_mode:
            for h in range(24):
                k = f"{h:02d}:00"
                series_map[k] = {"key": k, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}
        elif rk == "week" and cutoff_ts > 0:
            mon_dt = datetime.fromtimestamp(cutoff_ts, TZ_TW)
            for d_off in range(7):
                day_str = (mon_dt + timedelta(days=d_off)).strftime("%m-%d")
                series_map[day_str] = {"key": day_str, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}
        elif rk in ("7d", "30d"):
            days = 7 if rk == "7d" else 30
            for d_off in range(days - 1, -1, -1):
                day_str = (now_dt - timedelta(days=d_off)).strftime("%m-%d")
                series_map[day_str] = {"key": day_str, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}

        for sid in brain_ids:
            parsed = claude_parsed_map.get(sid) if is_claude_src else self.get_session_parsed(sid)
            if not parsed:
                continue

            s_in = 0
            s_cache = 0
            s_out = 0
            s_steps = 0
            s_last_model = parsed.get("lastModel") or ""
            s_last_ts = 0.0

            for st in parsed["steps"]:
                ts = st["ts"]
                m_key, m_label, m_emoji, m_color = classify_model(st["model"])
                if mf and mf not in m_key and mf not in (st["model"] or "").lower():
                    continue
                in_t = st["in"]
                c_t = st["cache"]
                o_t = st["out"]
                _record_all_dimensions(ts, in_t, c_t, o_t, m_key, False)
                if not _in_win(ts):
                    continue
                total_in += in_t
                total_cache += c_t
                total_out += o_t
                total_steps += 1
                s_in += in_t
                s_cache += c_t
                s_out += o_t
                s_steps += 1
                if ts > s_last_ts:
                    s_last_ts = ts
                if st["model"]:
                    s_last_model = st["model"]

                active_sessions.add(sid)
                if sid in subagent_ids:
                    active_subagents.add(sid)

                if ts > 0:
                    dt_loc = datetime.fromtimestamp(ts, TZ_TW)
                    heatmap[dt_loc.weekday()][dt_loc.hour] += 1
                    bkey = f"{dt_loc.hour:02d}:00" if hourly_mode else dt_loc.strftime("%m-%d" if rk != "all" else "%Y-%m-%d")
                    bucket = series_map.get(bkey)
                    if bucket is None:
                        bucket = {"key": bkey, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}
                        series_map[bkey] = bucket
                    bucket["uncached"] += in_t
                    bucket["cacheRead"] += c_t
                    bucket["output"] += o_t
                    bucket["steps"] += 1

                # Model aggregation
                mentry = model_map.get(m_key)
                if mentry is None:
                    mentry = {
                        "id": m_key,
                        "label": m_label,
                        "emoji": m_emoji,
                        "color": m_color,
                        "uncached": 0,
                        "cacheRead": 0,
                        "output": 0,
                        "steps": 0,
                        "_genTokens": 0,
                        "_genSec": 0.0,
                        "_tpsSamples": [],
                        "_tpsFast": [],
                        "_tpsNoSlow": [],
                    }
                    model_map[m_key] = mentry
                mentry["uncached"] += in_t
                mentry["cacheRead"] += c_t
                mentry["output"] += o_t
                mentry["steps"] += 1
                dur_s = float(st.get("durSec") or 0.0)
                _record_cloud_tps(
                    mentry,
                    dur_s,
                    o_t,
                    st.get("tools") or [],
                    tok_key="_genTokens",
                    sec_key="_genSec",
                    raw_key="_tpsSamples",
                    fast_key="_tpsFast",
                    noslow_key="_tpsNoSlow",
                )

                # Tool calls counted from PLANNER_RESPONSE tool_calls list
                for tname in st["tools"]:
                    total_tool_calls += 1
                    te = tool_map.get(tname)
                    if te is None:
                        te = {"name": tname, "total": 0, "ok": 0, "failed": 0}
                        tool_map[tname] = te
                    te["total"] += 1

                # Cold-Start Radar: single step uncached >= 50k and cache hit < 20%
                p_tot = in_t + c_t
                hit_pct = (c_t / p_tot * 100.0) if p_tot > 0 else 0.0
                if in_t >= 50_000 and hit_pct < 20.0:
                    at_str = datetime.fromtimestamp(ts, TZ_TW).strftime("%m-%d %H:%M") if ts > 0 else "-"
                    cold_starts.append(
                        {
                            "ts": ts,
                            "at": at_str,
                            "sessionId": sid,
                            "title": titles.get(sid, f"對話 {sid[:8]}"),
                            "model": m_label,
                            "emoji": m_emoji,
                            "color": m_color,
                            "uncached": in_t,
                            "cacheHitPct": round(hit_pct, 1),
                        }
                    )

            # Tool result statuses (GENERIC)
            if not mf or s_steps > 0:
                for tr in parsed["tools"]:
                    ts = tr["ts"]
                    if not _in_win(ts):
                        continue
                    tname = tr["name"] or "other_tool"
                    if tr["ok"]:
                        tool_ok_total += 1
                    else:
                        tool_fail_total += 1
                    if tname in tool_map:
                        if tr["ok"]:
                            tool_map[tname]["ok"] += 1
                        else:
                            tool_map[tname]["failed"] += 1

                for ts in parsed["userTurns"]:
                    if _in_win(ts):
                        total_user_turns += 1
                for ts in parsed["compacts"]:
                    if _in_win(ts):
                        total_compacts += 1
                for er in parsed["sysErrors"]:
                    ts = er["ts"]
                    if _in_win(ts):
                        total_sys_errors += 1
                        if ts > 0:
                            dt_loc = datetime.fromtimestamp(ts, TZ_TW)
                            bkey = f"{dt_loc.hour:02d}:00" if hourly_mode else dt_loc.strftime("%m-%d" if rk != "all" else "%Y-%m-%d")
                            if bkey in series_map:
                                series_map[bkey]["errors"] += 1
                if s_steps > 0:
                    all_latencies.extend(parsed["latenciesMs"])

            if s_steps > 0:
                p_tot = s_in + s_cache
                _, m_label, m_emoji, m_color = classify_model(s_last_model)
                session_stats.append(
                    {
                        "sessionId": sid,
                        "title": titles.get(sid, f"對話 {sid[:8]}"),
                        "isSubagent": sid in subagent_ids,
                        "parentId": parents.get(sid, ""),
                        "subagentCount": sub_count_by_parent.get(sid, 0),
                        "model": m_label,
                        "emoji": m_emoji,
                        "color": m_color,
                        "steps": s_steps,
                        "uncached": s_in,
                        "cacheRead": s_cache,
                        "output": s_out,
                        "total": s_in + s_cache + s_out,
                        "cacheHitPct": round((s_cache / p_tot * 100.0) if p_tot > 0 else 0.0, 1),
                        "lastAt": datetime.fromtimestamp(s_last_ts, TZ_TW).strftime("%m-%d %H:%M") if s_last_ts > 0 else "-",
                    }
                )

        # Also include local OpenAI v1 (Strata) chat rooms from data/local_chats/local_*.json
        local_chats_dir = getattr(self._sessions, "data_dir", None)
        local_dir = (Path(local_chats_dir) / "local_chats") if local_chats_dir else None
        local_scanned = 0
        if not is_claude_src and local_dir and local_dir.is_dir():
            for lp in sorted(local_dir.glob("local_*.json")):
                try:
                    lobj = json.loads(lp.read_text(encoding="utf-8"))
                except Exception:
                    continue
                if not isinstance(lobj, dict) or not lobj.get("sessionId"):
                    continue
                local_scanned += 1
                lsid = str(lobj["sessionId"])
                ltitle = str(lobj.get("customTitle") or lobj.get("title") or lsid)
                def_m = str(lobj.get("model") or "local-strata")
                s_in = s_out = s_steps = 0
                s_last_ts = 0.0
                s_last_model = f"local:{def_m}"
                for msg in lobj.get("messages") or []:
                    ts = _parse_iso_ts(str(msg.get("createdAt") or ""))
                    role = msg.get("role")
                    if role == "assistant":
                        raw_m_all = f"local:{msg.get('model') or def_m}"
                        mk_all, _, _, _ = classify_model(raw_m_all)
                        if not mf or mf in mk_all or mf in raw_m_all.lower():
                            inp_tot_all = int(msg.get("promptTokens") or 0)
                            lc_all = min(inp_tot_all, max(0, int(msg.get("cachedTokens") or 0)))
                            _record_all_dimensions(ts, max(0, inp_tot_all - lc_all), lc_all, int(msg.get("completionTokens") or 0), mk_all, True)
                    if ts > 0 and not _in_win(ts):
                        continue
                    if role == "user":
                        if not mf or "local-strata" in mf or "strata" in mf or "qwen" in mf:
                            total_user_turns += 1
                        continue
                    if role == "divider" and msg.get("compactSummary"):
                        if not mf or "local-strata" in mf or "strata" in mf or "qwen" in mf:
                            total_compacts += 1
                        continue
                    if role != "assistant":
                        continue
                    raw_m = f"local:{msg.get('model') or def_m}"
                    m_key, m_label, m_emoji, m_color = classify_model(raw_m)
                    if mf and mf not in m_key and mf not in raw_m.lower():
                        continue
                    inp_total = int(msg.get("promptTokens") or 0)
                    l_cache = min(inp_total, max(0, int(msg.get("cachedTokens") or 0)))
                    inp = max(0, inp_total - l_cache)
                    outp = int(msg.get("completionTokens") or 0)
                    elapsed = float(msg.get("elapsedSec") or 0.0)
                    tps = float(msg.get("tps") or 0.0)
                    if tps <= 0 and outp > 0 and elapsed > 0.05:
                        tps = round(outp / elapsed, 1)

                    local_in += inp
                    local_cache += l_cache
                    local_out += outp
                    local_steps += 1
                    only_local_filter = bool(mf and ("local" in mf or "strata" in mf or "qwen" in mf))
                    if only_local_filter:
                        total_in += inp
                        total_cache += l_cache
                        total_out += outp
                        total_steps += 1
                    s_in += inp
                    s_out += outp
                    s_steps += 1
                    if ts >= s_last_ts:
                        s_last_ts = ts
                        s_last_model = raw_m
                    active_sessions.add(lsid)

                    me = model_map.setdefault(
                        m_key,
                        {
                            "id": m_key,
                            "label": m_label,
                            "emoji": m_emoji,
                            "color": m_color,
                            "isLocal": True,
                            "steps": 0,
                            "uncached": 0,
                            "cacheRead": 0,
                            "output": 0,
                            "_genTokens": 0,
                            "_genSec": 0.0,
                            "_tpsSamples": [],
                        },
                    )
                    me["isLocal"] = True
                    me["steps"] += 1
                    me["uncached"] += inp
                    me["cacheRead"] += l_cache
                    me["output"] += outp
                    if outp >= 5 and elapsed >= 0.05 and 1.0 <= tps <= 600.0:
                        me["_genTokens"] += outp
                        me["_genSec"] += elapsed
                        me["_tpsSamples"].append(round(tps, 1))

                    if ts > 0:
                        dt_loc = datetime.fromtimestamp(ts, TZ_TW)
                        heatmap[dt_loc.weekday()][dt_loc.hour] += 1
                        if only_local_filter:
                            bkey = f"{dt_loc.hour:02d}:00" if hourly_mode else dt_loc.strftime("%m-%d" if rk != "all" else "%Y-%m-%d")
                            if bkey not in series_map and rk == "all":
                                series_map[bkey] = {"key": bkey, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}
                            if bkey in series_map:
                                series_map[bkey]["uncached"] += inp
                                series_map[bkey]["cacheRead"] += l_cache
                                series_map[bkey]["output"] += outp
                                series_map[bkey]["steps"] += 1

                if s_steps > 0:
                    _, m_label, m_emoji, m_color = classify_model(s_last_model)
                    session_stats.append(
                        {
                            "sessionId": lsid,
                            "title": f"🏠 {ltitle}",
                            "isSubagent": False,
                            "parentId": "",
                            "subagentCount": 0,
                            "model": m_label,
                            "emoji": m_emoji,
                            "color": m_color,
                            "steps": s_steps,
                            "uncached": s_in,
                            "cacheRead": 0,
                            "output": s_out,
                            "total": s_in + s_out,
                            "cacheHitPct": 0.0,
                            "lastAt": datetime.fromtimestamp(s_last_ts, TZ_TW).strftime("%m-%d %H:%M") if s_last_ts > 0 else "-",
                        }
                    )

        # Also include unified local 本地 GPU background workloads (Cat House DM/chatrooms, Radar, MCP, Compact, Media Triage)
        bg_usage_rows = _load_local_3090_usage(Path(local_chats_dir) if local_chats_dir else None)
        if bg_usage_rows:
            bg_src_acc: dict[str, dict[str, Any]] = {}
            for rec in bg_usage_rows:
                ts = float(rec["ts"] or 0.0)
                raw_m = f"local:{rec['model']}"
                m_key, m_label, m_emoji, m_color = classify_model(raw_m)
                inp_total = int(rec["promptTokens"])
                l_cache = int(rec["cachedTokens"])
                inp = max(0, inp_total - l_cache)
                outp = int(rec["completionTokens"])
                if not mf or mf in m_key or mf in raw_m.lower():
                    _record_all_dimensions(ts, inp, l_cache, outp, m_key, True)
                if ts > 0 and not _in_win(ts):
                    continue
                if mf and mf not in m_key and mf not in raw_m.lower():
                    continue
                elapsed = float(rec["elapsedSec"] or 0.0)
                tps = round(outp / elapsed, 1) if outp > 0 and elapsed > 0.05 else 0.0

                local_in += inp
                local_cache += l_cache
                local_out += outp
                local_steps += 1
                only_local_filter = bool(mf and ("local" in mf or "strata" in mf or "qwen" in mf))
                if only_local_filter:
                    total_in += inp
                    total_cache += l_cache
                    total_out += outp
                    total_steps += 1

                me = model_map.setdefault(
                    m_key,
                    {
                        "id": m_key,
                        "label": m_label,
                        "emoji": m_emoji,
                        "color": m_color,
                        "isLocal": True,
                        "steps": 0,
                        "uncached": 0,
                        "cacheRead": 0,
                        "output": 0,
                        "_genTokens": 0,
                        "_genSec": 0.0,
                        "_tpsSamples": [],
                    },
                )
                me["isLocal"] = True
                me["steps"] += 1
                me["uncached"] += inp
                me["cacheRead"] += l_cache
                me["output"] += outp
                if outp >= 5 and elapsed >= 0.05 and 1.0 <= tps <= 600.0:
                    me["_genTokens"] += outp
                    me["_genSec"] += elapsed
                    me["_tpsSamples"].append(round(tps, 1))

                if ts > 0:
                    dt_loc = datetime.fromtimestamp(ts, TZ_TW)
                    heatmap[dt_loc.weekday()][dt_loc.hour] += 1
                    if only_local_filter:
                        bkey = f"{dt_loc.hour:02d}:00" if hourly_mode else dt_loc.strftime("%m-%d" if rk != "all" else "%Y-%m-%d")
                        if bkey not in series_map and rk == "all":
                            series_map[bkey] = {"key": bkey, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0, "errors": 0}
                        if bkey in series_map:
                            series_map[bkey]["uncached"] += inp
                            series_map[bkey]["cacheRead"] += l_cache
                            series_map[bkey]["output"] += outp
                            series_map[bkey]["steps"] += 1

                src_k = str(rec["source"] or "bg_complete")
                sa = bg_src_acc.setdefault(
                    src_k,
                    {
                        "steps": 0,
                        "uncached": 0,
                        "cacheRead": 0,
                        "output": 0,
                        "lastTs": 0.0,
                        "model": m_label,
                        "emoji": m_emoji,
                        "color": m_color,
                    },
                )
                sa["steps"] += 1
                sa["uncached"] += inp
                sa["cacheRead"] += l_cache
                sa["output"] += outp
                if ts >= sa["lastTs"]:
                    sa["lastTs"] = ts

            for src_k, sa in bg_src_acc.items():
                if sa["steps"] <= 0:
                    continue
                pt_s = sa["uncached"] + sa["cacheRead"]
                session_stats.append(
                    {
                        "sessionId": f"local3090_{src_k}",
                        "title": f"🏠 {_LOCAL_3090_SOURCE_TITLES.get(src_k, src_k)}",
                        "isSubagent": False,
                        "parentId": "",
                        "subagentCount": 0,
                        "model": sa["model"],
                        "emoji": sa["emoji"],
                        "color": sa["color"],
                        "steps": sa["steps"],
                        "uncached": sa["uncached"],
                        "cacheRead": sa["cacheRead"],
                        "output": sa["output"],
                        "total": sa["uncached"] + sa["cacheRead"] + sa["output"],
                        "cacheHitPct": round((sa["cacheRead"] / pt_s * 100.0) if pt_s > 0 else 0.0, 1),
                        "lastAt": datetime.fromtimestamp(sa["lastTs"], TZ_TW).strftime("%m-%d %H:%M") if sa["lastTs"] > 0 else "-",
                    }
                )

        # Finalize series
        series_list = list(series_map.values())
        if rk == "all" or rk == "pre_reset" or rk.startswith("reset_"):
            series_list.sort(key=lambda x: x["key"])
            if len(series_list) > 45:
                series_list = series_list[-45:]
        for b in series_list:
            pt = b["uncached"] + b["cacheRead"]
            b["cacheHitPct"] = round((b["cacheRead"] / pt * 100.0) if pt > 0 else 0.0, 1)

        # Finalize models (unified clean tok/s generation efficiency: cloud P75 / local exact)
        models_list = sorted(model_map.values(), key=lambda x: x["uncached"] + x["output"], reverse=True)
        total_gen_tok = 0
        total_gen_sec = 0.0
        weighted_tps_num = 0.0
        weighted_tps_den = 0
        for m in models_list:
            pt = m["uncached"] + m["cacheRead"]
            m["total"] = m["uncached"] + m["cacheRead"] + m["output"]
            m["cacheHitPct"] = round((m["cacheRead"] / pt * 100.0) if pt > 0 else 0.0, 1)
            m["pctOfUncached"] = round((m["uncached"] / total_in * 100.0) if total_in > 0 else 0.0, 1)
            g_tok = int(m.pop("_genTokens", 0))
            g_sec = float(m.pop("_genSec", 0.0))
            samples_raw = m.pop("_tpsSamples", [])
            samples_fast = m.pop("_tpsFast", [])
            samples_noslow = m.pop("_tpsNoSlow", [])
            total_gen_tok += g_tok
            total_gen_sec += g_sec
            tps_info = _compute_tps_stats(
                is_local=bool(m.get("isLocal")),
                gen_tok=g_tok,
                gen_sec=g_sec,
                tps_fast=samples_fast,
                tps_noslow=samples_noslow,
                tps_raw=samples_raw,
            )
            m["avgTps"] = tps_info["avgTps"]
            m["peakTps"] = tps_info["peakTps"]
            m["medianTps"] = tps_info["medianTps"]
            m["rawAvgTps"] = tps_info["rawAvgTps"]
            m["speedSamples"] = tps_info["speedSamples"]
            m["tpsMethod"] = tps_info["tpsMethod"]
            if m["avgTps"] > 0 and m["speedSamples"] > 0:
                weighted_tps_num += m["avgTps"] * m["speedSamples"]
                weighted_tps_den += m["speedSamples"]

        if weighted_tps_den > 0:
            overall_avg_tps = round(weighted_tps_num / weighted_tps_den, 1)
        else:
            overall_avg_tps = round(total_gen_tok / total_gen_sec, 1) if total_gen_sec > 0 else 0.0
        speed_ranked = [m for m in models_list if m.get("speedSamples", 0) > 0]
        speed_ranked.sort(key=lambda x: x["avgTps"], reverse=True)
        fastest_model = (
            {"label": speed_ranked[0]["label"], "emoji": speed_ranked[0]["emoji"], "avgTps": speed_ranked[0]["avgTps"]}
            if speed_ranked
            else None
        )

        # Finalize tools (reconcile ok/failed where GENERIC count may differ slightly from tool_calls)
        tools_list = sorted(tool_map.values(), key=lambda x: x["total"], reverse=True)[:14]
        for t in tools_list:
            denom = t["ok"] + t["failed"]
            if denom == 0:
                t["ok"] = t["total"]
                denom = t["total"]
            t["failPct"] = round((t["failed"] / denom * 100.0) if denom > 0 else 0.0, 1)
            t["okPct"] = round(100.0 - t["failPct"], 1)

        cold_starts.sort(key=lambda x: x["ts"], reverse=True)
        session_stats.sort(key=lambda x: x["uncached"] + x["output"], reverse=True)

        prompt_total = total_in + total_cache
        cache_hit_pct = round((total_cache / prompt_total * 100.0) if prompt_total > 0 else 0.0, 1)
        tool_denom = tool_ok_total + tool_fail_total
        tool_success_pct = round((tool_ok_total / tool_denom * 100.0) if tool_denom > 0 else 100.0, 1)
        avg_latency_ms = int(sum(all_latencies) / len(all_latencies)) if all_latencies else 0

        # System health snapshot (Memory + Schedules)
        mem_health: dict[str, Any] = {}
        if self._memory is not None:
            try:
                g = self._memory.get_graph()
                cnts = g.get("counts") or {}
                mem_health = {
                    "activeNodes": int(cnts.get("active", 0)),
                    "supersededNodes": int(cnts.get("superseded", 0)),
                    "staleNodes": int(cnts.get("stale", 0)),
                    "edges": len(g.get("edges") or []),
                    "lastDreamAt": g.get("lastDreamAt") or "",
                }
            except Exception:
                pass

        sched_health: dict[str, Any] = {}
        if self._scheduler is not None:
            try:
                sc = self._scheduler.list_tasks()
                tasks = sc.get("tasks") or []
                enabled_cnt = sum(1 for t in tasks if t.get("enabled"))
                ran_today = sum(1 for t in tasks if t.get("lastRunDate") == now_dt.strftime("%Y-%m-%d"))
                sched_health = {
                    "totalTasks": len(tasks),
                    "enabledTasks": enabled_cnt,
                    "ranToday": ran_today,
                    "reportsCount": len(sc.get("reports") or []),
                }
            except Exception:
                pass

        quota_pools, model_value = self._build_quota_pools_and_value(
            quota_snapshot=quota_snapshot,
            brain_ids=brain_ids,
            models_list=models_list,
            local_dir=local_dir,
            window_start_ts=cutoff_ts,
            window_end_ts=end_ts,
            window_label=win["label"],
        )

        # Build unified multi-dimension ledger (All-Time / Reset Cycles / Natural Weeks Mon-Sun / Daily)
        def _finalize_ledger(acc: dict[str, Any]) -> dict[str, Any]:
            c_tot = acc["uncached"] + acc["cacheRead"] + acc["output"]
            p_tot = acc["uncached"] + acc["cacheRead"]
            hit = round((acc["cacheRead"] / p_tot * 100.0) if p_tot > 0 else 0.0, 1)
            top_mk = max(acc["byModel"].items(), key=lambda kv: kv[1])[0] if acc["byModel"] else ""
            _, top_lbl, top_emo, _ = classify_model(top_mk) if top_mk else ("", "-", "", "#94a3b8")
            return {
                "steps": acc["steps"],
                "cloudTotal": c_tot,
                "uncached": acc["uncached"],
                "cacheRead": acc["cacheRead"],
                "output": acc["output"],
                "cacheHitPct": hit,
                "localTotal": acc["localTotal"],
                "localSteps": acc["localSteps"],
                "topModel": f"{top_emo} {top_lbl.split(' ')[0]}" if top_mk else "-",
            }

        cur_mon_str = (now_dt.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=now_dt.weekday())).strftime("%Y-%m-%d")
        today_str = now_dt.strftime("%Y-%m-%d")
        week_acc.setdefault(cur_mon_str, _new_ledger_row())
        day_acc.setdefault(today_str, _new_ledger_row())

        weeks_ledger: list[dict[str, Any]] = []
        for wk_str in sorted(week_acc.keys(), reverse=True):
            mon_dt = datetime.strptime(wk_str, "%Y-%m-%d").replace(tzinfo=TZ_TW)
            sun_dt = mon_dt + timedelta(days=6)
            is_cur = wk_str == cur_mon_str
            iso_yr, iso_wk, _ = mon_dt.isocalendar()
            weeks_ledger.append(
                {
                    "id": wk_str,
                    "range": "week",
                    "period": wk_str,
                    "label": f"{'本週 ' if is_cur else ''}W{iso_wk:02d} ({mon_dt.strftime('%m/%d')} 一～{sun_dt.strftime('%m/%d')} 日)",
                    "rangeDesc": f"{mon_dt.strftime('%Y-%m-%d')} (一) ～ {sun_dt.strftime('%Y-%m-%d')} (日)",
                    "isCurrent": is_cur,
                    **_finalize_ledger(week_acc[wk_str]),
                }
            )

        days_ledger: list[dict[str, Any]] = []
        for d_str in sorted(day_acc.keys(), reverse=True)[:30]:
            d_dt = datetime.strptime(d_str, "%Y-%m-%d").replace(tzinfo=TZ_TW)
            wday = "一二三四五六日"[d_dt.weekday()]
            is_td = d_str == today_str
            days_ledger.append(
                {
                    "id": d_str,
                    "range": "day",
                    "period": d_str,
                    "label": f"{'今日 ' if is_td else ''}{d_dt.strftime('%m/%d')} (週{wday})",
                    "rangeDesc": f"{d_str} (週{wday})",
                    "isCurrent": is_td,
                    **_finalize_ledger(day_acc[d_str]),
                }
            )

        cycles_ledger: list[dict[str, Any]] = []
        for cyc in reset_cycles:
            cid = str(cyc["id"])
            st_c = float(cyc.get("startTs") or 0.0)
            en_c = float(cyc.get("endTs") or 0.0)
            eff_st = st_c if st_c > 0 else earliest_ts
            eff_en = en_c if en_c > 0 else now_ts
            dur_days = round(max(0.0, (eff_en - eff_st) / 86400.0), 1) if eff_st > 0 else 0.0
            kind = str(cyc.get("kind") or "official_early")
            is_cur = en_c == 0.0 and int(cyc.get("index") or 0) > 0
            if kind == "normal_weekly":
                badge = "🏆 撐滿一週正常重置"
            elif kind == "initial":
                badge = "🌱 開帳初期"
            else:
                badge = "⚠️ 官方擅自重置"
            st_txt = datetime.fromtimestamp(eff_st, TZ_TW).strftime("%m/%d %H:%M") if eff_st > 0 else "開帳起"
            en_txt = datetime.fromtimestamp(en_c, TZ_TW).strftime("%m/%d %H:%M") if en_c > 0 else "至今 (進行中)"
            cycles_ledger.append(
                {
                    "id": cid,
                    "index": int(cyc.get("index") or 0),
                    "range": cid,
                    "period": cid,
                    "kind": kind,
                    "label": str(cyc.get("label") or cid),
                    "shortLabel": str(cyc.get("shortLabel") or cid),
                    "badge": badge,
                    "rangeDesc": f"{st_txt} ～ {en_txt}",
                    "durationDays": dur_days,
                    "completedFullWeek": bool(cyc.get("completedFullWeek")),
                    "recordedUsedPct": float(cyc.get("recordedUsedPct") or 0.0),
                    "isCurrent": is_cur,
                    "note": str(cyc.get("note") or ""),
                    **_finalize_ledger(cycle_acc.get(cid, _new_ledger_row())),
                }
            )

        first_day_str = datetime.fromtimestamp(earliest_ts, TZ_TW).strftime("%Y-%m-%d") if earliest_ts > 0 else today_str
        acct_days = max(1, int((now_ts - earliest_ts) / 86400.0) + 1) if earliest_ts > 0 else 1
        time_dimensions = {
            "activeWindow": {
                "range": win["range"],
                "period": win["period"],
                "label": win["label"],
                "rangeDesc": win["rangeDesc"],
            },
            "allTime": {
                "id": "all",
                "range": "all",
                "period": "all",
                "label": f"🌟 創帳號至今（{first_day_str} 起 · 共 {acct_days} 天）",
                "firstDay": first_day_str,
                "totalDays": acct_days,
                **_finalize_ledger(all_time_acc),
            },
            "resetCycles": cycles_ledger,
            "weeks": weeks_ledger,
            "days": days_ledger,
        }

        scan_ms = int((time.perf_counter() - t0) * 1000)

        return {
            "ok": True,
            "source": "claude" if is_claude_src else "agy",
            "range": rk,
            "period": win["period"],
            "modelFilter": mf,
            "scanMs": scan_ms,
            "brainsScanned": len(brain_ids) + local_scanned,
            "timeDimensions": time_dimensions,
            "kpi": {
                "totalTokens": total_in + total_cache + total_out,
                "uncachedInput": total_in,
                "cacheRead": total_cache,
                "outputTokens": total_out,
                "cacheHitPct": cache_hit_pct,
                "savedTokens": total_cache,
                "localTotalTokens": local_in + local_cache + local_out,
                "localUncachedInput": local_in,
                "localCacheRead": local_cache,
                "localOutputTokens": local_out,
                "localSteps": local_steps,
                "plannerSteps": total_steps,
                "userTurns": total_user_turns,
                "toolCalls": total_tool_calls,
                "toolOk": tool_ok_total,
                "toolFailed": tool_fail_total,
                "toolSuccessPct": tool_success_pct,
                "systemErrors": total_sys_errors,
                "compactCount": total_compacts,
                "activeSessions": len(active_sessions),
                "subagentCount": len(active_subagents),
                "avgLatencyMs": avg_latency_ms,
                "avgTps": overall_avg_tps,
                "fastestModel": fastest_model,
            },
            "quotaPools": quota_pools,
            "modelValue": model_value,
            "dailySeries": series_list,
            "models": models_list,
            "tools": tools_list,
            "heatmap": heatmap,
            "coldStarts": cold_starts[:12],
            "topSessions": session_stats[:12],
            "health": {
                "memory": mem_health,
                "schedules": sched_health,
                "quota": quota_snapshot,
            },
        }

    @staticmethod
    def _load_quota_snapshots(limit: int = 1200) -> list[dict[str, Any]]:
        if not QUOTA_SNAPSHOTS_PATH.is_file():
            return []
        snaps: list[dict[str, Any]] = []
        try:
            sz = QUOTA_SNAPSHOTS_PATH.stat().st_size
            read_bytes = min(sz, 512_000)
            with QUOTA_SNAPSHOTS_PATH.open("rb") as f:
                if sz > read_bytes:
                    f.seek(sz - read_bytes)
                chunk = f.read(read_bytes).decode("utf-8", errors="replace")
            lines = chunk.splitlines()
            if sz > read_bytes and lines:
                lines = lines[1:]
            for raw in lines[-limit:]:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    obj = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict) and float(obj.get("ts") or 0) > 0 and isinstance(obj.get("pools"), dict):
                    snaps.append(obj)
        except OSError:
            return []
        snaps.sort(key=lambda x: float(x.get("ts") or 0.0))
        return snaps

    @staticmethod
    def _solve_nnls_costs(
        rows: list[tuple[dict[str, float], float, float]],
        model_keys: list[str],
        prior_cost: float,
    ) -> dict[str, float]:
        """Scale-invariant Huber-IRLS Coordinate Descent NNLS (c_j = prior_cost * m_j).

        Uses Huber robust reweighting (delta = 0.65% weekly, matching official +/-0.7% API jitter)
        plus a light dimensionless L2 prior ridge so one noisy mixed interval can never collapse
        a lower-volume model (e.g. 3.8F) to an absurdly low multiplier.
        """
        if not model_keys or not rows:
            return {}
        base_c = max(0.005, float(prior_cost))
        n_m = len(model_keys)
        idx_map = {k: i for i, k in enumerate(model_keys)}
        m = [1.0 for _ in range(n_m)]
        reg = 0.06
        min_m, max_m = 0.15, 30.0
        huber_delta = 0.65

        # Pre-scale features sx = x_ij * prior_cost so target is y_i and decision variable is m_j
        sparse_rows: list[tuple[list[tuple[int, float]], float, float]] = []
        col_rows: list[list[tuple[int, float]]] = [[] for _ in range(n_m)]
        for x_dict, y, w in rows:
            pairs = [(idx_map[mk], float(xv) * base_c) for mk, xv in x_dict.items() if mk in idx_map and xv > 0]
            if pairs:
                r_idx = len(sparse_rows)
                sparse_rows.append((pairs, float(y), float(w)))
                for j, sx in pairs:
                    col_rows[j].append((r_idx, sx))

        if not sparse_rows:
            return {mk: base_c for mk in model_keys}

        # 4 outer Huber-IRLS rounds, each solving weighted ridge-NNLS via O(nnz) coordinate descent
        eff_w = [w for _p, _y, w in sparse_rows]
        r = [y - sum(sx * m[j] for j, sx in pairs) for pairs, y, _w in sparse_rows]

        for outer in range(4):
            if outer > 0:
                for i, (_pairs, _y, base_w) in enumerate(sparse_rows):
                    ar = abs(r[i])
                    eff_w[i] = base_w if ar <= huber_delta else base_w * (huber_delta / ar)
            for _ in range(180):
                max_rel_step = 0.0
                for j in range(n_m):
                    c_list = col_rows[j]
                    if not c_list:
                        continue
                    old_m = m[j]
                    num = reg * 1.0
                    den = reg
                    for r_idx, sx in c_list:
                        w = eff_w[r_idx]
                        num += w * sx * (r[r_idx] + sx * old_m)
                        den += w * sx * sx
                    nxt = num / den if den > 1e-12 else 1.0
                    if nxt < min_m:
                        nxt = min_m
                    elif nxt > max_m:
                        nxt = max_m
                    delta = nxt - old_m
                    if abs(delta) > 0.0:
                        for r_idx, sx in c_list:
                            r[r_idx] -= sx * delta
                        m[j] = nxt
                        rel = abs(delta) / max(old_m, 1e-4)
                        if rel > max_rel_step:
                            max_rel_step = rel
                if max_rel_step < 1e-5:
                    break

        return {mk: base_c * m[idx_map[mk]] for mk in model_keys}

    def _build_quota_pools_and_value(
        self,
        quota_snapshot: dict[str, Any] | None,
        brain_ids: list[str],
        models_list: list[dict[str, Any]],
        local_dir: Path | None = None,
        window_start_ts: float = 0.0,
        window_end_ts: float = 0.0,
        window_label: str = "",
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Align cloud quota pools, observe per-model quota deltas, and compute full value/cost matrix."""
        groups = (quota_snapshot or {}).get("groups") or []
        now_ts = time.time()
        pool_specs: dict[str, dict[str, Any]] = {}
        for g in groups:
            gname = str(g.get("name") or "")
            low = gname.lower()
            if "argon" in low:
                pid, title, emoji, color = "argon", "Gemini 4 Argon", "❤️", "#fb7185"
            elif "claude" in low or "gpt" in low:
                pid, title, emoji, color = "claude", "Claude & GPT", "🟠", "#f97316"
            elif "gemini" in low:
                pid, title, emoji, color = "gemini", "Gemini Models", "🟦", "#38bdf8"
            else:
                continue
            buckets = g.get("buckets") or []
            weekly_b = next((b for b in buckets if str(b.get("window") or "").lower() == "weekly"), None)
            h5_b = next(
                (
                    b
                    for b in buckets
                    if any(tok in str(b.get("window") or "").lower() for tok in ("5h", "five", "hour", "short"))
                ),
                None,
            )
            if not weekly_b:
                continue
            rem_pct = float(weekly_b.get("remainingPct") or 0.0)
            used_pct = round(max(0.0, 100.0 - rem_pct), 2)
            reset_iso = str(weekly_b.get("resetTime") or "")
            reset_ts = _parse_iso_ts(reset_iso)
            win_start = (reset_ts - 7 * 86400) if reset_ts > 0 else (now_ts - 7 * 86400)
            h5_rem = float(h5_b.get("remainingPct")) if (h5_b and isinstance(h5_b.get("remainingPct"), (int, float))) else None
            h5_used = round(max(0.0, 100.0 - h5_rem), 2) if h5_rem is not None else None
            h5_reset = str(h5_b.get("resetTime") or "") if h5_b else ""
            pool_specs[pid] = {
                "id": pid,
                "title": title,
                "emoji": emoji,
                "color": color,
                "remainingPct": round(rem_pct, 2),
                "usedPct": used_pct,
                "resetTime": reset_iso,
                "windowStartTs": win_start,
                "h5RemainingPct": round(h5_rem, 2) if h5_rem is not None else None,
                "h5UsedPct": h5_used,
                "h5ResetTime": h5_reset,
                "uncached": 0,
                "cacheRead": 0,
                "output": 0,
                "steps": 0,
                "byModel": {},
            }

        has_separate_argon = "argon" in pool_specs

        def _pool_for_model(m_raw: str) -> str | None:
            s = (m_raw or "").lower()
            if not s or "qwen" in s or "strata" in s or s.startswith("local:"):
                return None
            if "claude" in s or "opus" in s or "sonnet" in s or "gpt" in s:
                return "claude"
            if "argon" in s or "g1-pro" in s:
                return "argon" if has_separate_argon else "gemini"
            if "neon" in s or "carbon" in s or "hydrogen" in s or "orchestrator" in s or "3.8" in s or "flash" in s or "gemini" in s:
                return "gemini"
            return None

        # Collect both weekly-window pool stats AND 30d per-model behavior profiles + timestamped cloud steps
        cutoff_30d = now_ts - 30 * 86400
        model_profiles: dict[str, dict[str, Any]] = {}
        cloud_steps_timed: list[tuple[float, str, str, float, int, int]] = []  # (ts, pid, mk, wt, raw_tot, out_t)

        for sid in brain_ids:
            parsed = self.get_session_parsed(sid)
            if not parsed:
                continue
            for st in parsed["steps"]:
                raw_m = st.get("model") or ""
                pid = _pool_for_model(raw_m)
                if not pid:
                    continue
                ts = float(st.get("ts") or 0.0)
                u_in = int(st.get("in") or 0)
                c_in = int(st.get("cache") or 0)
                out_t = int(st.get("out") or 0)
                think_t = int(st.get("think") or 0)
                ans_t = int(st.get("ans") if "ans" in st else max(0, out_t - think_t))
                raw_tot = u_in + c_in + out_t
                wt = float(u_in) + 0.1 * float(c_in) + 5.0 * float(out_t)
                mk, mlbl, memo, mcol = classify_model(raw_m)

                if ts > 0:
                    cloud_steps_timed.append((ts, pid, mk, wt, raw_tot, out_t))

                if ts == 0.0 or ts >= cutoff_30d:
                    prof = model_profiles.setdefault(
                        mk,
                        {
                            "id": mk,
                            "label": mlbl,
                            "emoji": memo,
                            "color": mcol,
                            "pool": pid,
                            "isLocal": False,
                            "steps": 0,
                            "uncached": 0,
                            "cacheRead": 0,
                            "output": 0,
                            "think": 0,
                            "ans": 0,
                            "wt": 0.0,
                            "genTok": 0,
                            "genSec": 0.0,
                            "tpsFast": [],
                            "tpsNoSlow": [],
                        },
                    )
                    prof["steps"] += 1
                    prof["uncached"] += u_in
                    prof["cacheRead"] += c_in
                    prof["output"] += out_t
                    prof["think"] += think_t
                    prof["ans"] += ans_t
                    prof["wt"] += wt
                    dur_s = float(st.get("durSec") or 0.0)
                    _record_cloud_tps(prof, dur_s, out_t, st.get("tools") or [])

                spec = pool_specs.get(pid)
                if spec is not None and ts >= spec["windowStartTs"]:
                    spec["uncached"] += u_in
                    spec["cacheRead"] += c_in
                    spec["output"] += out_t
                    spec["steps"] += 1
                    bm = spec["byModel"].setdefault(
                        mk,
                        {"id": mk, "label": mlbl, "emoji": memo, "color": mcol, "uncached": 0, "cacheRead": 0, "output": 0, "steps": 0},
                    )
                    bm["uncached"] += u_in
                    bm["cacheRead"] += c_in
                    bm["output"] += out_t
                    bm["steps"] += 1

        # Include local Strata 30d behavior profile for comparison
        local_prof = {
            "id": "local-strata",
            "label": "本地模型 (0額度)",
            "emoji": "🏠",
            "color": "#2dd4bf",
            "pool": "local",
            "isLocal": True,
            "steps": 0,
            "uncached": 0,
            "cacheRead": 0,
            "output": 0,
            "think": 0,
            "ans": 0,
            "wt": 0.0,
            "genTok": 0,
            "genSec": 0.0,
        }
        if local_dir and local_dir.is_dir():
            for lp in sorted(local_dir.glob("local_*.json")):
                try:
                    lobj = json.loads(lp.read_text(encoding="utf-8"))
                except Exception:
                    continue
                if not isinstance(lobj, dict):
                    continue
                for msg in lobj.get("messages") or []:
                    if msg.get("role") != "assistant":
                        continue
                    ts = _parse_iso_ts(str(msg.get("createdAt") or ""))
                    if ts > 0 and ts < cutoff_30d:
                        continue
                    inp_tot = int(msg.get("promptTokens") or 0)
                    l_cache = min(inp_tot, max(0, int(msg.get("cachedTokens") or 0)))
                    inp = max(0, inp_tot - l_cache)
                    outp = int(msg.get("completionTokens") or 0)
                    l_think, l_ans = self._split_output_tokens(
                        outp,
                        msg.get("thought") or msg.get("thinking") or "",
                        msg.get("text") or msg.get("finalText") or msg.get("content") or "",
                    )
                    elapsed = float(msg.get("elapsedSec") or 0.0)
                    local_prof["steps"] += 1
                    local_prof["uncached"] += inp
                    local_prof["cacheRead"] += l_cache
                    local_prof["output"] += outp
                    local_prof["think"] += l_think
                    local_prof["ans"] += l_ans
                    local_prof["wt"] += float(inp) + 0.1 * float(l_cache) + 5.0 * float(outp)
                    if outp >= 5 and elapsed >= 0.05:
                        tps = outp / elapsed
                        if 1.0 <= tps <= 600.0:
                            local_prof["genTok"] += outp
                            local_prof["genSec"] += elapsed
        for rec in _load_local_3090_usage(local_dir.parent if local_dir else None):
            ts = float(rec["ts"] or 0.0)
            if ts > 0 and ts < cutoff_30d:
                continue
            inp_tot = int(rec["promptTokens"])
            l_cache = int(rec["cachedTokens"])
            inp = max(0, inp_tot - l_cache)
            outp = int(rec["completionTokens"])
            elapsed = float(rec["elapsedSec"] or 0.0)
            local_prof["steps"] += 1
            local_prof["uncached"] += inp
            local_prof["cacheRead"] += l_cache
            local_prof["output"] += outp
            local_prof["ans"] += outp
            local_prof["wt"] += float(inp) + 0.1 * float(l_cache) + 5.0 * float(outp)
            if outp >= 5 and elapsed >= 0.05:
                tps = outp / elapsed
                if 1.0 <= tps <= 600.0:
                    local_prof["genTok"] += outp
                    local_prof["genSec"] += elapsed
        model_profiles["local-strata"] = local_prof

        # Load quota_baselines.json
        baselines_path = Path(__file__).resolve().parent / "data" / "quota_baselines.json"
        baselines_doc = _read_baselines_doc(baselines_path)
        pools_hist = baselines_doc.setdefault("pools", {})
        baselines_dirty = False

        # Derive reference 1.0x unit (Gemini baseline ~450,909 wt / 1% weekly) & pool prior costs
        REF_WT_PER_1PCT = 450_909.0
        gem_hist = pools_hist.get("gemini") or []
        if gem_hist and int(gem_hist[0].get("per1PctWeighted") or 0) >= 100_000:
            REF_WT_PER_1PCT = float(gem_hist[0]["per1PctWeighted"])
        REF_COST_PER_100K = 100_000.0 / REF_WT_PER_1PCT  # ~0.22177 % weekly per 100K wt

        pool_prior_cost: dict[str, float] = {
            "gemini": REF_COST_PER_100K,
            "claude": 100_000.0 / 12_309.0,
            "argon": 100_000.0 / 74_452.0,
        }
        for pid_k, hist_k in (("gemini", "gemini"), ("claude", "claude"), ("argon", "argon_legacy")):
            hl = pools_hist.get(hist_k) or []
            if hl:
                best_h = max(hl, key=lambda h: float(h.get("usedPct") or 0.0))
                p1 = float(best_h.get("per1PctWeighted") or 0.0)
                if p1 >= 1000.0:
                    pool_prior_cost[pid_k] = 100_000.0 / p1

        # Anchor pool prior on stable historical weekly baselines (avoid composition-bias overwrite by small current weeks)
        for pid, spec in pool_specs.items():
            if pid not in ("gemini", "claude", "argon"):
                wt_p = float(spec["uncached"]) + 0.1 * float(spec["cacheRead"]) + 5.0 * float(spec["output"])
                if spec["usedPct"] >= 15.0 and wt_p >= 200_000.0:
                    pool_prior_cost[pid] = spec["usedPct"] / (wt_p / 100_000.0)

        # ---- Step 1: Macro-Interval Coalescing over quota_snapshots.jsonl ----
        # Official /usage adds ~+/-0.5% to +/-1.0% fuzzy jitter; only seal an interval once net drop
        # exceeds noise floor (dw >= 2.0% weekly OR dh5 >= 5.0% 5h) so SNR >= 4x.
        snaps = self._load_quota_snapshots(limit=1200)
        cloud_steps_timed.sort(key=lambda x: x[0])

        # Estimate empirical h5-to-weekly ratio only on macro drops (dw >= 1.5%, dh5 >= 3.5%)
        h5_ratio_acc: dict[str, list[float]] = {"gemini": [], "claude": [], "argon": []}
        for pid in ("gemini", "claude", "argon"):
            anc_i = -1
            for i, sn in enumerate(snaps):
                b1 = (sn.get("pools") or {}).get(pid)
                if not b1:
                    continue
                if anc_i < 0:
                    anc_i = i
                    continue
                b0 = (snaps[anc_i].get("pools") or {}).get(pid)
                if not b0 or b0.get("wReset") != b1.get("wReset") or b0.get("h5Reset") != b1.get("h5Reset"):
                    anc_i = i
                    continue
                if all(isinstance(v, (int, float)) for v in (b0.get("w"), b1.get("w"), b0.get("h5"), b1.get("h5"))):
                    dw = float(b0["w"]) - float(b1["w"])
                    dh5 = float(b0["h5"]) - float(b1["h5"])
                    if dw >= 1.5 and dh5 >= 3.5:
                        ratio = dh5 / dw
                        if 1.5 <= ratio <= 10.0:
                            h5_ratio_acc[pid].append(ratio)
                        anc_i = i

        pool_h5_ratio: dict[str, float] = {}
        for pid in ("gemini", "claude", "argon"):
            arr = sorted(h5_ratio_acc[pid])
            if arr:
                pool_h5_ratio[pid] = round(arr[len(arr) // 2], 2)
            else:
                pool_h5_ratio[pid] = 3.55 if pid == "gemini" else 3.50

        # Coalesce macro delta intervals per pool to beat official +/-0.8% fuzzy quota jitter
        MIN_MACRO_DW = 2.0
        MIN_MACRO_DH5 = 5.0
        delta_intervals: list[dict[str, Any]] = []
        pool_nnls_rows: dict[str, list[tuple[dict[str, float], float, float]]] = {"gemini": [], "claude": [], "argon": []}
        pure_acc: dict[str, dict[str, float]] = {}  # mk -> {dw, wt, count, dh5}
        reg_touch_cnt: dict[str, int] = {}
        reg_touch_wt: dict[str, float] = {}

        def _pool_wt_thresholds(pid_k: str) -> tuple[float, float, float, float]:
            """Scale token gates by pool size: (min_interval_wt, min_pure_wt, min_reg_touch_wt, min_reg_total_wt)."""
            if pid_k == "claude":
                return (8_000.0, 20_000.0, 8_000.0, 40_000.0)
            if pid_k == "argon":
                return (15_000.0, 50_000.0, 12_000.0, 90_000.0)
            return (40_000.0, 150_000.0, 20_000.0, 300_000.0)

        def _steps_in_window(pid_target: str, t_start: float, t_end: float) -> dict[str, dict[str, float]]:
            out_m: dict[str, dict[str, float]] = {}
            for s_ts, s_pid, s_mk, s_wt, s_raw, s_out in cloud_steps_timed:
                if s_ts <= t_start:
                    continue
                if s_ts > t_end:
                    break
                if s_pid != pid_target:
                    continue
                mm = out_m.setdefault(s_mk, {"wt": 0.0, "raw": 0.0, "out": 0.0, "steps": 0.0})
                mm["wt"] += s_wt
                mm["raw"] += s_raw
                mm["out"] += s_out
                mm["steps"] += 1.0
            return out_m

        for pid in ("gemini", "claude", "argon"):
            # Filter out transient alternate-account / free-tier snapshots (e.g. h5=None when
            # primary account has 5h bucket, or a foreign wReset lasting < 20 min) so brief
            # account switches never pollute per-model cost multipliers.
            pid_snaps = [
                (idx, (s.get("pools") or {}).get(pid), float(s.get("ts") or 0.0))
                for idx, s in enumerate(snaps)
                if (s.get("pools") or {}).get(pid)
            ]
            has_h5_cnt = sum(1 for _, b, _ in pid_snaps if isinstance(b.get("h5"), (int, float)))
            pool_expects_h5 = len(pid_snaps) >= 5 and (has_h5_cnt / len(pid_snaps)) >= 0.70
            wreset_span: dict[str, tuple[float, float, int]] = {}
            for _, b, s_ts in pid_snaps:
                wr = str(b.get("wReset") or "")
                if not wr:
                    continue
                cur = wreset_span.get(wr)
                if cur is None:
                    wreset_span[wr] = (s_ts, s_ts, 1)
                else:
                    wreset_span[wr] = (min(cur[0], s_ts), max(cur[1], s_ts), cur[2] + 1)
            latest_ts = pid_snaps[-1][2] if pid_snaps else 0.0

            anc_i = -1
            ratio = pool_h5_ratio.get(pid, 3.55)
            min_iv_wt, _, min_touch_wt, _ = _pool_wt_thresholds(pid)
            for i, sn in enumerate(snaps):
                b1 = (sn.get("pools") or {}).get(pid)
                if not b1:
                    continue
                if pool_expects_h5 and not isinstance(b1.get("h5"), (int, float)):
                    continue
                wr1 = str(b1.get("wReset") or "")
                if wr1 and wr1 in wreset_span:
                    wr_min, wr_max, wr_cnt = wreset_span[wr1]
                    # Skip brief mid-history foreign wReset (< 20 min & <= 6 snaps, and not the latest active cycle)
                    if (wr_max - wr_min) < 1200.0 and wr_cnt <= 6 and (latest_ts - wr_max) > 1800.0:
                        continue
                if anc_i < 0:
                    anc_i = i
                    continue
                b0 = (snaps[anc_i].get("pools") or {}).get(pid)
                if not b0:
                    anc_i = i
                    continue

                t0 = float(snaps[anc_i]["ts"])
                t1 = float(sn["ts"])
                if (t1 - t0) > 14 * 86400:
                    anc_i = i
                    continue

                same_w = bool(b0.get("wReset") and b0.get("wReset") == b1.get("wReset"))
                same_h5 = bool(b0.get("h5Reset") and b0.get("h5Reset") == b1.get("h5Reset"))
                if not same_w and not same_h5:
                    anc_i = i
                    continue

                dw = round(float(b0["w"]) - float(b1["w"]), 4) if (same_w and isinstance(b0.get("w"), (int, float)) and isinstance(b1.get("w"), (int, float))) else 0.0
                dh5 = round(float(b0["h5"]) - float(b1["h5"]), 4) if (same_h5 and isinstance(b0.get("h5"), (int, float)) and isinstance(b1.get("h5"), (int, float))) else 0.0

                # Wait until cumulative drop cleanly clears +/-0.8% official API jitter
                if dw < MIN_MACRO_DW and dh5 < MIN_MACRO_DH5:
                    continue

                m_stats = _steps_in_window(pid, t0, t1)
                sum_wt = sum(v["wt"] for v in m_stats.values())
                if sum_wt < min_iv_wt:
                    # Quota moved without local transcripts (e.g., external device or reset) -> advance anchor
                    anc_i = i
                    continue

                if dw >= MIN_MACRO_DW:
                    dw_eff = dw
                    metric_used = "weekly"
                else:
                    dw_eff = dh5 / ratio
                    metric_used = "5h->weekly"
                    # Guard against official /usage lag or jitter spikes: if weekly quota stayed flat/rebounded
                    # (dw <= 0) or strongly contradicts the 5h-implied weekly drop, discard this noisy interval.
                    has_both_w = same_w and isinstance(b0.get("w"), (int, float)) and isinstance(b1.get("w"), (int, float))
                    if has_both_w and (dw <= 0.0 or abs(dw - dw_eff) > 1.8):
                        anc_i = i
                        continue

                sorted_m = sorted(m_stats.items(), key=lambda kv: kv[1]["wt"], reverse=True)
                top_mk, top_v = sorted_m[0]
                top_share = top_v["wt"] / sum_wt
                is_pure = top_share >= 0.90

                x_row = {mk: v["wt"] / 100_000.0 for mk, v in m_stats.items() if v["wt"] > 0}
                pool_nnls_rows.setdefault(pid, []).append((x_row, dw_eff, 2.0 if is_pure else 1.0))
                for mk, v in m_stats.items():
                    if v["wt"] >= min_touch_wt:
                        reg_touch_cnt[mk] = reg_touch_cnt.get(mk, 0) + 1
                        reg_touch_wt[mk] = reg_touch_wt.get(mk, 0.0) + v["wt"]

                if is_pure:
                    pa = pure_acc.setdefault(top_mk, {"dw": 0.0, "wt": 0.0, "count": 0.0, "dh5": 0.0})
                    pa["dw"] += dw_eff
                    pa["wt"] += sum_wt
                    pa["count"] += 1.0
                    pa["dh5"] += dh5 if dh5 > 0 else dw_eff * ratio

                _, top_lbl, top_emo, _ = classify_model(top_mk)
                est_per1_wt = int(sum_wt / dw_eff) if dw_eff > 0 else 0
                delta_intervals.append(
                    {
                        "fromAt": str(snaps[anc_i].get("at") or "")[5:16],
                        "toAt": str(sn.get("at") or "")[5:16],
                        "pool": pid,
                        "dw": round(dw, 2),
                        "dh5": round(dh5, 2),
                        "dwEff": round(dw_eff, 3),
                        "metric": metric_used,
                        "pure": is_pure,
                        "purityPct": round(top_share * 100.0, 1),
                        "dominantModel": top_mk,
                        "dominantLabel": top_lbl,
                        "dominantEmoji": top_emo,
                        "modelsCount": len(m_stats),
                        "weightedTokens": int(sum_wt),
                        "steps": int(sum(v["steps"] for v in m_stats.values())),
                        "estPer1PctWt": est_per1_wt,
                    }
                )
                anc_i = i

        delta_intervals.sort(key=lambda d: d["toAt"])

        # ---- Step 2: Solve per-model unit cost (% weekly per 100K weighted tok) ----
        # Guard against underdetermined / overfitting regression: require strictly overdetermined
        # system (rows >= max(4, num_models + 2)) before trusting mixed-interval NNLS decomposition.
        reg_costs: dict[str, float] = {}
        for pid, rows in pool_nnls_rows.items():
            mkeys = sorted({mk for r in rows for mk in r[0].keys()})
            if len(rows) >= max(4, len(mkeys) + 2):
                solved = self._solve_nnls_costs(rows, mkeys, pool_prior_cost.get(pid, REF_COST_PER_100K))
                reg_costs.update(solved)

        # Detect current weekly-window dominant model per pool (>= 82% share & >= 4% used to clear jitter)
        win_dom_cost: dict[str, tuple[float, float]] = {}  # mk -> (cost_per_100k, used_pct)
        for pid, spec in pool_specs.items():
            used = float(spec["usedPct"])
            if used < 4.0 or not spec["byModel"]:
                continue
            by_wt = {
                mk: float(bm["uncached"]) + 0.1 * float(bm["cacheRead"]) + 5.0 * float(bm["output"])
                for mk, bm in spec["byModel"].items()
            }
            tot_p_wt = sum(by_wt.values())
            if tot_p_wt < 100_000.0:
                continue
            top_mk, top_wt = max(by_wt.items(), key=lambda kv: kv[1])
            if (top_wt / tot_p_wt) >= 0.82:
                win_dom_cost[top_mk] = (used / (tot_p_wt / 100_000.0), used)

        # Historical observed prior for 4-argon (from pre-merge dedicated Argon pool)
        argon_prior_wt = 74_452.0
        aleg = pools_hist.get("argon_legacy") or []
        if aleg and float(aleg[-1].get("per1PctWeighted") or 0) >= 1000.0:
            argon_prior_wt = float(aleg[-1]["per1PctWeighted"])
        argon_prior_cost = 100_000.0 / argon_prior_wt

        def _resolve_model_cost(mk: str, pid: str) -> tuple[float, str, str, int]:
            """Return (cost_per_100k_wt, source_code, source_label, sample_count)."""
            if pid == "local" or mk == "local-strata":
                return (0.0, "local_free", "♾️ 本地免額度", 0)
            _, min_pure_wt, _, min_reg_total_wt = _pool_wt_thresholds(pid)
            pa = pure_acc.get(mk)
            if pa and pa["dw"] >= 2.0 and pa["wt"] >= min_pure_wt:
                return (pa["dw"] / (pa["wt"] / 100_000.0), "pure_delta", "🎯 純時段實測", int(pa["count"]))
            if mk in reg_costs and reg_touch_cnt.get(mk, 0) >= 3 and reg_touch_wt.get(mk, 0.0) >= min_reg_total_wt:
                return (reg_costs[mk], "regression", "📐 迴歸反推", reg_touch_cnt[mk])
            if mk in win_dom_cost:
                return (win_dom_cost[mk][0], "window_dominant", "📌 本週主導實測", 1)
            if mk in ("4-argon", "orchestrator-argon", "orchestrator-g1-pro"):
                return (argon_prior_cost, "prior_observed", "📜 併池前舊參考", 1)
            return (pool_prior_cost.get(pid, REF_COST_PER_100K), "pool_est", "⏳ 樣本累積中(暫估)", 0)

        # ---- Step 3: Finalize quotaPools (using per-model unit cost multipliers for fair share!) ----
        out_pools: list[dict[str, Any]] = []
        for pid in ("gemini", "argon", "claude"):
            spec = pool_specs.get(pid)
            if not spec:
                continue
            tot = spec["uncached"] + spec["cacheRead"] + spec["output"]
            used = spec["usedPct"]
            wt_total = spec["uncached"] + 0.1 * spec["cacheRead"] + 5.0 * spec["output"]
            per1_wt = int(wt_total / used) if used >= 0.05 else 0
            est_full_wt = int(wt_total / (used / 100.0)) if used >= 0.5 else 0

            # Persist weekly baseline snapshot once sample is statistically meaningful
            hist_list = pools_hist.setdefault(pid, [])
            if used >= 5.0 and spec["steps"] >= 20 and spec["resetTime"]:
                entry = {
                    "resetTime": spec["resetTime"],
                    "recordedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "label": f"週期 {spec['resetTime'][:10]} 實測",
                    "usedPct": used,
                    "steps": spec["steps"],
                    "totalTokens": tot,
                    "uncached": spec["uncached"],
                    "cacheRead": spec["cacheRead"],
                    "output": spec["output"],
                    "weightedTokens": int(wt_total),
                    "per1PctTotal": int(tot / used),
                    "per1PctUncached": int(spec["uncached"] / used),
                    "per1PctOutput": int(spec["output"] / used),
                    "per1PctWeighted": per1_wt,
                    "estFullWeighted": est_full_wt,
                }
                existing_idx = next((i for i, h in enumerate(hist_list) if h.get("resetTime") == spec["resetTime"]), -1)
                if existing_idx >= 0:
                    prev_used = float(hist_list[existing_idx].get("usedPct") or 0)
                    if used >= prev_used + 1.0 or spec["steps"] >= int(hist_list[existing_idx].get("steps") or 0) + 10:
                        hist_list[existing_idx] = entry
                        baselines_dirty = True
                else:
                    hist_list.append(entry)
                    if len(hist_list) > 12:
                        del hist_list[:-12]
                    baselines_dirty = True

            prev_base = next(
                (h for h in reversed(hist_list) if h.get("resetTime") != spec["resetTime"] and int(h.get("per1PctWeighted") or 0) > 0),
                None,
            )
            baseline_cmp: dict[str, Any] = {"status": "none"}
            if prev_base and per1_wt > 0:
                base_p1 = int(prev_base["per1PctWeighted"])
                delta_pct = round(((per1_wt - base_p1) / base_p1) * 100.0, 1)
                sample_ok = bool(used >= 8.0 and spec["steps"] >= 25)
                if not sample_ok:
                    st_flag = "early_watch" if delta_pct <= -10.0 else "early_ok"
                elif delta_pct <= -20.0:
                    st_flag = "shrink_alert"
                elif delta_pct <= -10.0:
                    st_flag = "watch_alert"
                elif delta_pct >= 15.0:
                    st_flag = "expanded"
                else:
                    st_flag = "normal"
                baseline_cmp = {
                    "status": st_flag,
                    "deltaPct": delta_pct,
                    "currentPer1PctWeighted": per1_wt,
                    "baselinePer1PctWeighted": base_p1,
                    "baselineEstFullWeighted": int(prev_base.get("estFullWeighted") or base_p1 * 100),
                    "baselineLabel": str(prev_base.get("label") or prev_base.get("resetTime", "")[:10]),
                    "sampleSufficient": sample_ok,
                }

            # Weighted member attribution using each model's resolved unit cost
            member_raw: list[tuple[dict[str, Any], float, float, str]] = []
            sum_cost_proxy = 0.0
            for bm in spec["byModel"].values():
                m_wt = float(bm["uncached"]) + 0.1 * float(bm["cacheRead"]) + 5.0 * float(bm["output"])
                m_cost, m_src, _, _ = _resolve_model_cost(bm["id"], pid)
                c_proxy = (m_wt / 100_000.0) * max(0.001, m_cost)
                sum_cost_proxy += c_proxy
                mult = round(m_cost / REF_COST_PER_100K, 2) if REF_COST_PER_100K > 0 else 1.0
                member_raw.append((bm, c_proxy, mult, m_src))

            members: list[dict[str, Any]] = []
            for bm, c_proxy, mult, m_src in member_raw:
                share_of_used = (c_proxy / sum_cost_proxy * 100.0) if sum_cost_proxy > 0 else 0.0
                est_pool_pct = used * share_of_used / 100.0
                members.append(
                    {
                        "id": bm["id"],
                        "label": bm["label"],
                        "emoji": bm["emoji"],
                        "color": bm["color"],
                        "steps": bm["steps"],
                        "total": bm["uncached"] + bm["cacheRead"] + bm["output"],
                        "uncached": bm["uncached"],
                        "output": bm["output"],
                        "shareOfUsedPct": round(share_of_used, 1),
                        "estPoolPct": round(est_pool_pct, 2),
                        "costMultiplier": mult,
                        "costSource": m_src,
                    }
                )
            members.sort(key=lambda x: x["estPoolPct"], reverse=True)
            out_pools.append(
                {
                    "id": spec["id"],
                    "title": spec["title"],
                    "emoji": spec["emoji"],
                    "color": spec["color"],
                    "remainingPct": spec["remainingPct"],
                    "usedPct": used,
                    "resetTime": spec["resetTime"],
                    "h5RemainingPct": spec["h5RemainingPct"],
                    "h5UsedPct": spec["h5UsedPct"],
                    "h5ResetTime": spec["h5ResetTime"],
                    "h5ToWeeklyRatio": pool_h5_ratio.get(pid, 3.55),
                    "steps": spec["steps"],
                    "totalTokens": tot,
                    "uncached": spec["uncached"],
                    "cacheRead": spec["cacheRead"],
                    "output": spec["output"],
                    "weightedTokens": int(wt_total),
                    "per1PctTotal": int(tot / used) if used >= 0.05 else 0,
                    "per1PctUncached": int(spec["uncached"] / used) if used >= 0.05 else 0,
                    "per1PctOutput": int(spec["output"] / used) if used >= 0.05 else 0,
                    "per1PctWeighted": per1_wt,
                    "estFullPoolTotal": int(tot / (used / 100.0)) if used >= 0.5 else 0,
                    "estFullWeighted": est_full_wt,
                    "baseline": baseline_cmp,
                    "members": members,
                }
            )

        if baselines_dirty:
            def _save_pools(latest: dict[str, Any]) -> bool:
                latest["pools"] = pools_hist
                return True

            _update_baselines_doc(baselines_path, _save_pools)

        # ---- Step 4: Build full Per-Model Value & Cost-Performance Matrix ----
        # Always include the 6-sister roster even if one hasn't run in the last 30d yet
        core_roster = [
            ("4-argon", "Gemini 4 Argon (Argon)", "❤️", "#fb7185", "argon" if has_separate_argon else "gemini"),
            ("4-carbon", "Gemini 4 Carbon (Carbon)", "💎", "#6366f1", "gemini"),
            ("4-hydrogen", "Gemini 4 Hydrogen (Hydrogen)", "💙", "#38bdf8", "gemini"),
            ("4-neon", "Gemini 4 Neon (Neon)", "💜", "#a855f7", "gemini"),
            ("3.8-flash", "Gemini 3.8 Flash (Flash)", "⚡", "#facc15", "gemini"),
            ("local-strata", "本地模型 (0額度)", "🏠", "#2dd4bf", "local"),
        ]
        for ck, clbl, cemo, ccol, cpool in core_roster:
            model_profiles.setdefault(
                ck,
                {
                    "id": ck,
                    "label": clbl,
                    "emoji": cemo,
                    "color": ccol,
                    "pool": cpool,
                    "isLocal": cpool == "local",
                    "steps": 0,
                    "uncached": 0,
                    "cacheRead": 0,
                    "output": 0,
                    "think": 0,
                    "ans": 0,
                    "wt": 0.0,
                    "genTok": 0,
                    "genSec": 0.0,
                },
            )

        range_steps_map = {m["id"]: int(m.get("steps") or 0) for m in models_list}
        range_tps_map = {m["id"]: float(m.get("avgTps") or 0.0) for m in models_list}
        pool_label_map = {"gemini": "Gemini 池", "claude": "Claude 池", "argon": "Argon 池", "local": "本地 GPU"}

        # Fallback typical step profile for newly onboarded models with 0 steps yet (e.g. brand new 4C)
        typical_step_wt = 28_000.0
        typical_step_tot = 140_000.0
        typical_step_out = 1_400.0
        gem_profs = [p for p in model_profiles.values() if p["pool"] == "gemini" and p["steps"] >= 5]
        if gem_profs:
            s_tot = sum(p["steps"] for p in gem_profs)
            typical_step_wt = max(5_000.0, sum(p["wt"] for p in gem_profs) / s_tot)
            typical_step_tot = max(10_000.0, sum(p["uncached"] + p["cacheRead"] + p["output"] for p in gem_profs) / s_tot)
            typical_step_out = max(300.0, sum(p["output"] for p in gem_profs) / s_tot)

        mv_rows: list[dict[str, Any]] = []
        pool_reg_meta: dict[str, tuple[int, int]] = {}
        for _pid, _rows in pool_nnls_rows.items():
            _mkeys = sorted({mk for r in _rows for mk in r[0].keys()})
            pool_reg_meta[_pid] = (len(_rows), max(4, len(_mkeys) + 2))

        # Retired / graduated models (2026-12-01): preserve historical telemetry in the
        # honorary alumni section, never recommend them in active Smart Picks or ask to re-verify.
        RETIRED_MODEL_IDS = {"4-argon", "3.8-flash", "orchestrator-argon", "orchestrator-g1-pro"}

        for mk, prof in model_profiles.items():
            pid = str(prof["pool"])
            is_local = bool(prof["isLocal"])
            is_retired = mk in RETIRED_MODEL_IDS
            steps30 = int(prof["steps"])
            cost_100k, src_code, src_lbl, sample_cnt = _resolve_model_cost(mk, pid)
            h5_ratio = pool_h5_ratio.get(pid, 3.55)

            unlock_prog: dict[str, Any] | None = None
            is_prior_legacy = src_code == "prior_observed"
            if src_code in ("pool_est", "prior_observed") and not is_local and not is_retired:
                _, min_pure_wt, _, min_reg_total_wt = _pool_wt_thresholds(pid)
                min_pure_k = int(round(min_pure_wt / 1000.0))
                min_reg_k = int(round(min_reg_total_wt / 1000.0))
                pa = pure_acc.get(mk) or {}
                pure_dw = float(pa.get("dw") or 0.0)
                pure_wt = float(pa.get("wt") or 0.0)
                pure_pct = int(round(min(pure_dw / 2.0, pure_wt / min_pure_wt if pure_dw > 0 else 0.0) * 100.0)) if pure_dw > 0 else 0
                pure_pct = max(0, min(99, pure_pct))
                rem_dw = round(max(0.0, 2.0 - pure_dw), 2)

                p_rows, p_need = pool_reg_meta.get(pid, (0, 4))
                t_cnt = int(reg_touch_cnt.get(mk, 0))
                t_wt = float(reg_touch_wt.get(mk, 0.0))
                reg_pct = int(round(min(p_rows / max(1, p_need), t_cnt / 3.0, t_wt / min_reg_total_wt) * 100.0)) if t_cnt > 0 else 0
                reg_pct = max(0, min(99, reg_pct))

                use_pure = pure_pct >= reg_pct and pure_dw > 0
                best_pct = max(pure_pct, reg_pct)
                rem_wt_k = max(1, int(round(max(0.0, min_pure_wt - pure_wt) / 1000.0)))
                act_verb = "重測" if is_prior_legacy else "解鎖"
                pure_short = (
                    f"還差 {rem_dw:.2f}% 週額度{act_verb}"
                    if rem_dw >= 0.01
                    else f"還差 {rem_wt_k}K 有效偷啃{act_verb}"
                )
                reg_short = (
                    f"混跑參與 {t_cnt}/3 段（差 {max(1, 3 - t_cnt)} 段{act_verb}）"
                    if (t_cnt > 0 and p_rows >= p_need)
                    else (
                        f"混跑 {p_rows}/{p_need} 段 · 參與 {t_cnt}/3"
                        if t_cnt > 0
                        else ("併池後待重測 · 單獨聊滿 2% 週額度" if is_prior_legacy else "單獨聊滿 2% 週額度即解鎖")
                    )
                )
                short_hint = pure_short if use_pure else reg_short
                legacy_prefix = (
                    f"目前暫沿用 11/21 併池前舊獨立池實測（~{round(argon_prior_cost / REF_COST_PER_100K, 2)}x），併入 Gemini 池後尚未重測｜"
                    if is_prior_legacy
                    else ""
                )
                full_hint = (
                    f"{legacy_prefix}【路徑1 純單模】已累計 {pure_dw:.2f}% / 2.00% 週額度 · {int(pure_wt/1000)}K / {min_pure_k}K 有效偷啃"
                    f"｜【路徑2 混跑迴歸】本池 {p_rows}/{p_need} 段 · 本模型參與 {t_cnt}/3 段（{int(t_wt/1000)}K/{min_reg_k}K wt）"
                )
                unlock_prog = {
                    "pct": best_pct,
                    "mode": "reverify" if is_prior_legacy else "unlock",
                    "path": "pure" if use_pure else "reg",
                    "pureDw": round(pure_dw, 2),
                    "remDw": rem_dw,
                    "regRows": p_rows,
                    "regTargetRows": p_need,
                    "regTouch": t_cnt,
                    "shortHint": short_hint,
                    "hint": full_hint,
                }

            # Unified cleaned output speed (t/s) using the exact same helper as Range Speed Ranking:
            tps_info = _compute_tps_stats(
                is_local=is_local,
                gen_tok=int(prof["genTok"]),
                gen_sec=float(prof["genSec"]),
                tps_fast=prof.get("tpsFast") or [],
                tps_noslow=prof.get("tpsNoSlow") or [],
                fallback_tps=range_tps_map.get(mk, 0.0),
            )
            avg_tps = tps_info["avgTps"]
            p_in = prof["uncached"] + prof["cacheRead"]
            cache_hit = round((prof["cacheRead"] / p_in * 100.0) if p_in > 0 else 0.0, 1)

            if steps30 > 0 and prof["wt"] > 0:
                avg_step_wt = prof["wt"] / steps30
                avg_step_tot = (prof["uncached"] + prof["cacheRead"] + prof["output"]) / steps30
                avg_step_out = prof["output"] / steps30
                think_ratio = (prof.get("think", 0) / prof["output"]) if prof["output"] > 0 else 0.0
                has_behavior = True
            else:
                avg_step_wt = typical_step_wt
                avg_step_tot = typical_step_tot
                avg_step_out = typical_step_out
                think_ratio = 0.0
                has_behavior = False
            think_share_pct = round(think_ratio * 100.0, 1)

            if is_local:
                mult = 0.0
                p1_w_wt = 0
                p1_w_tot = 0
                p1_w_out = 0
                p1_w_think = 0
                p1_w_ans = 0
                p1_w_steps = 0.0
                step_w_pct = 0.0
                p1_h5_wt = 0
                p1_h5_tot = 0
                p1_h5_out = 0
                p1_h5_think = 0
                p1_h5_ans = 0
                p1_h5_steps = 0.0
                step_h5_pct = 0.0
                val_score = 100
                grade = "∞"
                role_tag = "免費外掛 · 0額度"
            else:
                mult = round(cost_100k / REF_COST_PER_100K, 2) if REF_COST_PER_100K > 0 else 1.0
                p1_w_wt = int(100_000.0 / max(1e-6, cost_100k))
                tot_per_wt = avg_step_tot / max(1.0, avg_step_wt)
                out_per_wt = avg_step_out / max(1.0, avg_step_wt)
                p1_w_tot = int(p1_w_wt * tot_per_wt)
                p1_w_out = int(p1_w_wt * out_per_wt)
                p1_w_think = int(round(p1_w_out * think_ratio))
                p1_w_ans = max(0, p1_w_out - p1_w_think)
                step_w_pct = round((avg_step_wt / 100_000.0) * cost_100k, 4)
                p1_w_steps = round(1.0 / step_w_pct, 1) if step_w_pct > 1e-6 else 0.0

                p1_h5_wt = int(p1_w_wt / h5_ratio)
                p1_h5_tot = int(p1_w_tot / h5_ratio)
                p1_h5_out = int(p1_w_out / h5_ratio)
                p1_h5_think = int(round(p1_h5_out * think_ratio))
                p1_h5_ans = max(0, p1_h5_out - p1_h5_think)
                step_h5_pct = round(step_w_pct * h5_ratio, 4)
                p1_h5_steps = round(p1_w_steps / h5_ratio, 1)

                # Composite Value Score (0-98): 78% quota efficiency (monotonic log scale up to 64x), 12% cache, 10% speed
                eff_ratio = REF_WT_PER_1PCT / max(1.0, float(p1_w_wt))  # ~1.0 for 4N, ~6 for 4A, ~17 for Sonnet, ~31 for Opus
                eff_score = max(2.0, min(96.0, 88.0 - 16.0 * math.log2(max(0.25, eff_ratio))))
                cache_bonus = (cache_hit / 100.0) * 100.0 if has_behavior else 75.0
                speed_bonus = min(100.0, (avg_tps / 130.0) * 100.0) if avg_tps > 0 else 65.0
                val_score = int(round(max(8.0, min(98.0, 0.78 * eff_score + 0.12 * cache_bonus + 0.10 * speed_bonus))))
                if val_score >= 82:
                    grade = "S"
                elif val_score >= 68:
                    grade = "A"
                elif val_score >= 52:
                    grade = "B"
                else:
                    grade = "C"

                if mult <= 0.85:
                    role_tag = "超省日常首選"
                elif mult <= 1.35:
                    role_tag = "主力高性價比"
                elif mult <= 3.0:
                    role_tag = "進階均衡型"
                elif mult <= 10.0:
                    role_tag = "重裝旗艦 · 按需開火"
                else:
                    role_tag = "頂級精密 · 關鍵限定"

            legacy_compare: dict[str, Any] | None = None
            if mk in ("4-argon", "orchestrator-argon", "orchestrator-g1-pro") and src_code in ("pure_delta", "regression", "window_dominant"):
                pre_mult = round(argon_prior_cost / REF_COST_PER_100K, 2) if REF_COST_PER_100K > 0 else 6.06
                delta_pct = round(((mult - pre_mult) / max(0.01, pre_mult)) * 100.0, 1)
                legacy_compare = {
                    "preMergeMult": pre_mult,
                    "postMergeMult": mult,
                    "deltaPct": delta_pct,
                }

            if is_retired:
                tier_group = "retired"
                role_tag = "🌸 2026.12.01 榮譽畢業"
            elif is_local:
                tier_group = "local"
            elif pid == "claude":
                tier_group = "claude"
            elif mk in ("4-carbon", "4-argon", "orchestrator-argon", "orchestrator-g1-pro", "orchestrator-carbon") or mult >= 2.0:
                tier_group = "gemini_heavy"
            else:
                tier_group = "gemini_daily"

            mv_rows.append(
                {
                    "id": mk,
                    "label": prof["label"],
                    "emoji": prof["emoji"],
                    "color": prof["color"],
                    "pool": pid,
                    "poolLabel": pool_label_map.get(pid, pid),
                    "tierGroup": tier_group,
                    "isLocal": is_local,
                    "retired": is_retired,
                    "retiredAt": "2026-12-01" if is_retired else "",
                    "steps30d": steps30,
                    "stepsInRange": range_steps_map.get(mk, 0),
                    "total30d": int(prof["uncached"] + prof["cacheRead"] + prof["output"]),
                    "output30d": int(prof["output"]),
                    "think30d": int(prof.get("think", 0)),
                    "answer30d": int(prof.get("ans", 0)),
                    "thinkSharePct": think_share_pct,
                    "hasBehavior": has_behavior,
                    "cacheHitPct": cache_hit,
                    "avgTps": avg_tps,
                    "costMultiplier": mult,
                    "costPer100kWt": round(cost_100k, 4),
                    "source": src_code,
                    "sourceLabel": src_lbl,
                    "sampleCount": sample_cnt,
                    "unlockProgress": unlock_prog,
                    "legacyCompare": legacy_compare,
                    "weekly": {
                        "per1PctWt": p1_w_wt,
                        "per1PctTotal": p1_w_tot,
                        "per1PctOutput": p1_w_out,
                        "per1PctThink": p1_w_think,
                        "per1PctAnswer": p1_w_ans,
                        "per1PctSteps": p1_w_steps,
                        "avgPctPerStep": step_w_pct,
                    },
                    "h5": {
                        "per1PctWt": p1_h5_wt,
                        "per1PctTotal": p1_h5_tot,
                        "per1PctOutput": p1_h5_out,
                        "per1PctThink": p1_h5_think,
                        "per1PctAnswer": p1_h5_ans,
                        "per1PctSteps": p1_h5_steps,
                        "avgPctPerStep": step_h5_pct,
                    },
                    "valueScore": val_score,
                    "grade": grade,
                    "roleTag": role_tag,
                }
            )

        mv_rows.sort(key=lambda x: (1 if x["isLocal"] else 0, x["valueScore"], x["steps30d"]), reverse=True)

        # Build Smart Picks Strip (active models only — graduated/retired models stay in the alumni hall)
        active_mv = [r for r in mv_rows if not r.get("retired")]
        cloud_active = [r for r in active_mv if not r["isLocal"] and r["steps30d"] > 0]
        cloud_pool = cloud_active or [r for r in active_mv if not r["isLocal"]]
        cloud_value_king = max(cloud_pool, key=lambda r: (r["valueScore"], r["weekly"]["per1PctTotal"])) if cloud_pool else None
        speed_candidates = [r for r in active_mv if r["avgTps"] > 0]
        speed_king = max(speed_candidates, key=lambda r: r["avgTps"]) if speed_candidates else None
        heavy_king = max(cloud_active, key=lambda r: r["weekly"]["avgPctPerStep"]) if cloud_active else None
        local_row = next((r for r in active_mv if r["isLocal"]), None)

        model_value = {
            "referenceBaseWt": int(REF_WT_PER_1PCT),
            "windowLabel": window_label or "近 30 天",
            "observer": {
                "snapshotCount": len(snaps),
                "validIntervals": len(delta_intervals),
                "pureIntervals": sum(1 for d in delta_intervals if d["pure"]),
                "mixedIntervals": sum(1 for d in delta_intervals if not d["pure"]),
                "lastSnapshotAt": str(snaps[-1].get("at") or "") if snaps else "",
                "poolRatios": pool_h5_ratio,
            },
            "smartPicks": {
                "freeKing": {
                    "label": local_row["label"],
                    "emoji": local_row["emoji"],
                    "savedTokens30d": local_row["total30d"],
                    "steps30d": local_row["steps30d"],
                    "avgTps": local_row["avgTps"],
                }
                if local_row
                else None,
                "cloudValueKing": {
                    "id": cloud_value_king["id"],
                    "label": cloud_value_king["label"],
                    "emoji": cloud_value_king["emoji"],
                    "grade": cloud_value_king["grade"],
                    "costMultiplier": cloud_value_king["costMultiplier"],
                    "per1PctTotal": cloud_value_king["weekly"]["per1PctTotal"],
                    "per1PctWt": cloud_value_king["weekly"]["per1PctWt"],
                    "per1PctOutput": cloud_value_king["weekly"]["per1PctOutput"],
                    "per1PctThink": cloud_value_king["weekly"]["per1PctThink"],
                    "per1PctAnswer": cloud_value_king["weekly"]["per1PctAnswer"],
                    "per1PctSteps": cloud_value_king["weekly"]["per1PctSteps"],
                    "sourceLabel": cloud_value_king["sourceLabel"],
                }
                if cloud_value_king
                else None,
                "speedKing": {
                    "label": speed_king["label"],
                    "emoji": speed_king["emoji"],
                    "avgTps": speed_king["avgTps"],
                    "isLocal": speed_king["isLocal"],
                }
                if speed_king
                else None,
                "heavyWarning": {
                    "label": heavy_king["label"],
                    "emoji": heavy_king["emoji"],
                    "avgPctPerStep": heavy_king["weekly"]["avgPctPerStep"],
                    "avgH5PctPerStep": heavy_king["h5"]["avgPctPerStep"],
                    "costMultiplier": heavy_king["costMultiplier"],
                }
                if heavy_king
                else None,
            },
            "models": mv_rows,
            "recentDeltas": list(reversed(delta_intervals[-14:])),
        }

        return out_pools, model_value

    @staticmethod
    def _split_output_tokens(
        out_tok: int,
        thinking_txt: Any = "",
        answer_txt: Any = "",
        tool_calls: Any = None,
    ) -> tuple[int, int]:
        """Split total output_tokens into (thinking_tokens, answer_and_tool_tokens) by CJK-aware text weight."""
        if out_tok <= 0:
            return 0, 0
        t_str = str(thinking_txt or "")
        a_str = str(answer_txt or "")
        if not t_str:
            return 0, out_tok

        def _w(s: str) -> float:
            if not s:
                return 0.0
            n = len(s)
            # Sample fast for very long strings
            if n > 2000:
                sample = s[:2000]
                cjk_ratio = sum(1 for ch in sample if "\u4e00" <= ch <= "\u9fff") / 2000.0
                cjk = n * cjk_ratio
            else:
                cjk = sum(1 for ch in s if "\u4e00" <= ch <= "\u9fff")
            return cjk * 0.8 + (n - cjk) / 3.5

        wt_think = _w(t_str)
        wt_ans = _w(a_str)
        if tool_calls and isinstance(tool_calls, list):
            try:
                tc_len = sum(len(str(tc.get("name") or "")) + len(json.dumps(tc.get("args") or {}, ensure_ascii=False)) for tc in tool_calls if isinstance(tc, dict))
                wt_ans += tc_len / 3.5
            except Exception:
                pass
        tot_w = wt_think + wt_ans
        if tot_w <= 0.0:
            return 0, out_tok
        think_tok = int(round(out_tok * (wt_think / tot_w)))
        think_tok = max(0, min(out_tok, think_tok))
        return think_tok, out_tok - think_tok

    @staticmethod
    def _summarize_tool_call(tname: str, args: dict[str, Any]) -> str:
        if not isinstance(args, dict):
            return str(args or "")[:240]
        if tname == "search_web":
            q = _clean_arg_str(args.get("query"))
            dom = _clean_arg_str(args.get("domain"))
            return f"{q}  [site:{dom}]" if dom else q
        if tname == "run_command":
            s = _clean_arg_str(args.get("toolSummary"))
            cmd = _clean_arg_str(args.get("CommandLine")).replace("\n", " ").strip()
            if s and cmd:
                return f"{s} — {cmd[:180]}"
            return (s or cmd)[:220]
        if tname in ("read_file", "edit_file", "write_file"):
            p = _clean_arg_str(args.get("Path"))
            sl = args.get("StartLine")
            el = args.get("EndLine")
            if sl:
                return f"{p}#L{sl}" + (f"-L{el}" if el else "")
            return p[:220]
        if tname == "generate_image":
            nm = _clean_arg_str(args.get("ImageName"))
            pr = _clean_arg_str(args.get("Prompt"))
            return f"[{nm}] {pr[:180]}" if nm else pr[:220]
        if tname == "invoke_subagent":
            role = _clean_arg_str(args.get("Role"))
            tn = _clean_arg_str(args.get("TypeName"))
            pr = _clean_arg_str(args.get("Prompt"))
            return f"{role} ({tn}) — {pr[:150]}"
        if tname == "schedule":
            dur = args.get("DurationSeconds")
            cron = _clean_arg_str(args.get("CronExpression"))
            pr = _clean_arg_str(args.get("Prompt"))
            prefix = f"timer {dur}s" if dur else (f"cron {cron}" if cron else "schedule")
            return f"[{prefix}] {pr[:160]}"
        if tname == "manage_task":
            return f"{_clean_arg_str(args.get('Action'))} {_clean_arg_str(args.get('TaskId'))}".strip()
        parts: list[str] = []
        for k, v in list(args.items())[:4]:
            sv = _clean_arg_str(v).replace("\n", " ")
            if len(sv) > 80:
                sv = sv[:77] + "…"
            parts.append(f"{k}={sv}")
        return ", ".join(parts)[:240]

    def get_tool_calls_detail(
        self,
        tool_name: str,
        range_key: str = "latest_reset",
        model_filter: str = "",
        limit: int = 200,
        period: str = "",
        source: str = "agy",
        claude_engine: Any = None,
    ) -> dict[str, Any]:
        """Return detailed drill-down history for a specific tool across all brains in range."""
        tname_target = (tool_name or "").strip()
        if not tname_target:
            return {"ok": False, "error": "Missing tool name"}

        now_dt = datetime.now(TZ_TW)
        now_ts = now_dt.timestamp()
        reset_cycles = self._load_and_sync_reset_cycles(None, now_ts)
        win = self._resolve_time_window(range_key, period, reset_cycles, now_dt)
        rk = win["range"]
        cutoff_ts = float(win["startTs"])
        end_ts = float(win["endTs"])

        mf = (model_filter or "").strip().lower()
        src_mode = (source or "agy").strip().lower()
        items: list[dict[str, Any]] = []

        if src_mode == "claude":
            if claude_engine is not None and hasattr(claude_engine, "list_sessions"):
                for s_meta in (claude_engine.list_sessions() or []):
                    sid = str(s_meta.get("sessionId") or "")
                    if not sid:
                        continue
                    title = str(s_meta.get("title") or f"Claude {sid[:8]}")
                    hist = claude_engine.get_history(sid, limit=100) if hasattr(claude_engine, "get_history") else {}
                    for m in (hist.get("items") or []):
                        if m.get("role") == "user":
                            continue
                        ts = _parse_iso_ts(str(m.get("createdAt") or ""))
                        if (cutoff_ts > 0 and ts < cutoff_ts) or (end_ts > 0 and ts >= end_ts):
                            continue
                        model = str(m.get("model") or s_meta.get("model") or "claude-sonnet")
                        m_key, m_label, m_emoji, m_color = classify_model(model)
                        if mf and mf not in m_key and mf not in model.lower():
                            continue
                        for t in (m.get("tools") or []):
                            if not isinstance(t, dict):
                                continue
                            tn = str(t.get("name") or "").strip() or str(t.get("title") or "").split(":", 1)[0].strip()
                            if tn != tname_target and tn.lower() != tname_target.lower():
                                continue
                            raw_in = str(t.get("rawInput") or "")
                            raw_out = str(t.get("rawOutput") or "")
                            st = str(t.get("status") or "").lower()
                            is_err = st in ("error", "failed")
                            args_dict: dict[str, str] = {}
                            if raw_in:
                                try:
                                    parsed_in = json.loads(raw_in)
                                    if isinstance(parsed_in, dict):
                                        args_dict = {str(k): _redact_secrets(_clean_arg_str(v))[:1200] for k, v in parsed_in.items()}
                                    else:
                                        args_dict = {"input": _redact_secrets(raw_in)[:1200]}
                                except Exception:
                                    args_dict = {"input": _redact_secrets(raw_in)[:1200]}
                            out_clean = _redact_secrets(raw_out)
                            items.append({
                                "ts": ts,
                                "at": datetime.fromtimestamp(ts, TZ_TW).strftime("%Y-%m-%d %H:%M:%S") if ts > 0 else "-",
                                "sessionId": sid,
                                "sessionTitle": title,
                                "isSubagent": False,
                                "parentId": "",
                                "model": m_label,
                                "emoji": m_emoji,
                                "color": m_color,
                                "summary": _redact_secrets(self._summarize_tool_call(tn, args_dict)),
                                "args": args_dict,
                                "ok": not is_err,
                                "error": out_clean[:300] if is_err else "",
                                "outputPreview": out_clean[:900] + ("…" if len(out_clean) > 900 else ""),
                            })
            items.sort(key=lambda x: x["ts"], reverse=True)
            total_matched = len(items)
            ok_cnt = sum(1 for x in items if x["ok"])
            fail_cnt = total_matched - ok_cnt
            return {
                "ok": True,
                "toolName": tname_target,
                "range": rk,
                "totalMatched": total_matched,
                "okCount": ok_cnt,
                "failCount": fail_cnt,
                "items": items[: max(1, min(300, int(limit)))],
            }

        titles, parents, subagent_ids = self._resolve_titles_and_parents()

        if BRAIN_ROOT.is_dir():
            for d in BRAIN_ROOT.iterdir():
                if not d.is_dir() or not SAFE_SESSION_RE.match(d.name):
                    continue
                sid = d.name
                tpath = d / ".system_generated" / "logs" / "transcript.jsonl"
                if not tpath.is_file():
                    continue
                try:
                    raw_lines = tpath.read_text(encoding="utf-8", errors="replace").splitlines()
                except OSError:
                    continue

                pending_queue: list[dict[str, Any]] = []
                for ln in raw_lines:
                    if not ln.strip():
                        continue
                    if not pending_queue and (tname_target not in ln):
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    stype = obj.get("type") or ""
                    ts = _parse_iso_ts(str(obj.get("created_at") or ""))

                    if stype == "PLANNER_RESPONSE":
                        pending_queue.clear()
                        if (cutoff_ts > 0 and ts < cutoff_ts) or (end_ts > 0 and ts >= end_ts):
                            continue
                        model = str(obj.get("model") or "")
                        m_key, m_label, m_emoji, m_color = classify_model(model)
                        if mf and mf not in m_key and mf not in model.lower():
                            continue
                        tcalls = obj.get("tool_calls") or []
                        if not isinstance(tcalls, list):
                            continue
                        for tc in tcalls:
                            if not isinstance(tc, dict):
                                continue
                            tn = str(tc.get("name") or "").strip()
                            if tn != tname_target:
                                continue
                            raw_args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
                            clean_args = {str(k): _redact_secrets(_clean_arg_str(v))[:1200] for k, v in raw_args.items()}
                            rec = {
                                "ts": ts,
                                "at": datetime.fromtimestamp(ts, TZ_TW).strftime("%Y-%m-%d %H:%M:%S") if ts > 0 else "-",
                                "sessionId": sid,
                                "sessionTitle": titles.get(sid, f"對話 {sid[:8]}"),
                                "isSubagent": sid in subagent_ids,
                                "parentId": parents.get(sid, ""),
                                "model": m_label,
                                "emoji": m_emoji,
                                "color": m_color,
                                "summary": _redact_secrets(self._summarize_tool_call(tn, raw_args)),
                                "args": clean_args,
                                "ok": True,
                                "error": "",
                                "outputPreview": "",
                            }
                            items.append(rec)
                            pending_queue.append(rec)
                    elif stype == "GENERIC" and pending_queue:
                        rec = pending_queue.pop(0)
                        st = str(obj.get("status") or "").upper()
                        is_err = st == "ERROR" or bool(obj.get("error"))
                        rec["ok"] = not is_err
                        rec["error"] = _redact_secrets(str(obj.get("error") or ""))[:300]
                        out_txt = _redact_secrets(str(obj.get("content") or ""))
                        rec["outputPreview"] = out_txt[:900] + ("…" if len(out_txt) > 900 else "")
                    elif stype == "USER_INPUT":
                        pending_queue.clear()

        items.sort(key=lambda x: x["ts"], reverse=True)
        total_matched = len(items)
        ok_cnt = sum(1 for x in items if x["ok"])
        fail_cnt = total_matched - ok_cnt
        return {
            "ok": True,
            "toolName": tname_target,
            "range": rk,
            "totalMatched": total_matched,
            "okCount": ok_cnt,
            "failCount": fail_cnt,
            "items": items[: max(1, min(300, int(limit)))],
        }

    def get_subagent_detail(self, session_id: str, parent_id: str = "") -> dict[str, Any]:
        """Return full forensic timeline for a subagent session (read-only, 0-Token)."""
        if not session_id or not SAFE_SESSION_RE.match(session_id):
            raise ValueError("Invalid subagent sessionId")
        tpath = BRAIN_ROOT / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        if not tpath.is_file():
            return {"ok": False, "error": "找不到子代理 transcript 紀錄"}

        parent_meta: dict[str, Any] = {}
        if parent_id and SAFE_SESSION_RE.match(parent_id):
            roles = self.get_subagent_roles_for_parent(parent_id)
            parent_meta = roles.get(session_id) or {}

        timeline: list[dict[str, Any]] = []
        total_in = 0
        total_cache = 0
        total_out = 0
        model_last = ""
        first_ts = 0.0
        last_ts = 0.0
        tool_ok = 0
        tool_err = 0
        task_prompt = parent_meta.get("prompt") or ""

        with tpath.open("r", encoding="utf-8", errors="replace") as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                stype = obj.get("type") or ""
                ts = _parse_iso_ts(str(obj.get("created_at") or ""))
                at_str = datetime.fromtimestamp(ts, TZ_TW).strftime("%H:%M:%S") if ts > 0 else ""
                if ts > 0:
                    if first_ts == 0.0 or ts < first_ts:
                        first_ts = ts
                    if ts > last_ts:
                        last_ts = ts

                if stype == "USER_INPUT":
                    txt = _redact_secrets(_extract_user_text(str(obj.get("content") or "")))
                    if not task_prompt and txt:
                        task_prompt = txt
                    timeline.append({"kind": "prompt", "at": at_str, "text": txt[:2500]})
                elif stype == "PLANNER_RESPONSE":
                    in_t = int(obj.get("input_tokens") or 0)
                    c_t = int(obj.get("cache_read_tokens") or 0)
                    o_t = int(obj.get("output_tokens") or 0)
                    total_in += in_t
                    total_cache += c_t
                    total_out += o_t
                    if obj.get("model"):
                        model_last = str(obj["model"])
                    thought = str(obj.get("thinking") or "").strip()
                    reply = str(obj.get("content") or "").strip()
                    tcalls = []
                    for tc in obj.get("tool_calls") or []:
                        if isinstance(tc, dict):
                            tcalls.append(
                                {
                                    "name": str(tc.get("name") or ""),
                                    "args": {k: _redact_secrets(_clean_arg_str(v))[:180] for k, v in (tc.get("args") or {}).items()}
                                    if isinstance(tc.get("args"), dict)
                                    else {},
                                }
                            )
                    timeline.append(
                        {
                            "kind": "planner",
                            "at": at_str,
                            "step": obj.get("step_index"),
                            "model": _friendly_model(model_last),
                            "inTokens": in_t,
                            "cacheTokens": c_t,
                            "outTokens": o_t,
                            "thought": _redact_secrets(thought)[:1500],
                            "text": _redact_secrets(reply)[:4000],
                            "toolCalls": tcalls,
                        }
                    )
                elif stype == "GENERIC":
                    st = str(obj.get("status") or "").upper()
                    is_err = st == "ERROR" or bool(obj.get("error"))
                    if is_err:
                        tool_err += 1
                    else:
                        tool_ok += 1
                    timeline.append(
                        {
                            "kind": "tool_result",
                            "at": at_str,
                            "step": obj.get("step_index"),
                            "ok": not is_err,
                            "error": _redact_secrets(str(obj.get("error") or ""))[:400],
                            "output": _redact_secrets(str(obj.get("content") or ""))[:1600],
                        }
                    )
                elif stype == "ERROR_MESSAGE":
                    tool_err += 1
                    timeline.append(
                        {
                            "kind": "error",
                            "at": at_str,
                            "error": _redact_secrets(str(obj.get("error") or obj.get("content") or ""))[:600],
                        }
                    )

        # Check if likely still running (file modified within last 15s and last event is not final text reply)
        mtime = tpath.stat().st_mtime
        running = (time.time() - mtime) < 15.0 and (not timeline or timeline[-1]["kind"] != "planner" or bool(timeline[-1].get("toolCalls")))
        status = "running" if running else ("error" if tool_err > 0 and tool_ok == 0 else "done")
        _, m_label, m_emoji, m_color = classify_model(model_last)
        pt = total_in + total_cache
        cache_hit = round((total_cache / pt * 100.0) if pt > 0 else 0.0, 1)
        dur_sec = round(max(0.0, last_ts - first_ts), 1) if first_ts > 0 and last_ts >= first_ts else 0.0

        # Artifacts inside subagent brain dir
        artifacts: list[dict[str, Any]] = []
        sdir = BRAIN_ROOT / session_id
        try:
            for item in sorted(sdir.iterdir()):
                if item.name.startswith(".") or not item.is_file():
                    continue
                artifacts.append(
                    {
                        "name": item.name,
                        "path": str(item).replace("\\", "/"),
                        "size": item.stat().st_size,
                        "ext": item.suffix.lower(),
                    }
                )
        except OSError:
            pass

        return {
            "ok": True,
            "sessionId": session_id,
            "parentId": parent_id,
            "role": parent_meta.get("role") or f"子代理 {session_id[:8]}",
            "typeName": parent_meta.get("typeName") or "subagent",
            "taskPrompt": task_prompt[:2500],
            "status": status,
            "model": m_label,
            "modelEmoji": m_emoji,
            "modelColor": m_color,
            "durationSec": dur_sec,
            "startedAt": datetime.fromtimestamp(first_ts, TZ_TW).strftime("%Y-%m-%d %H:%M:%S") if first_ts > 0 else "",
            "endedAt": datetime.fromtimestamp(last_ts, TZ_TW).strftime("%H:%M:%S") if last_ts > 0 else "",
            "tokens": {
                "uncached": total_in,
                "cacheRead": total_cache,
                "output": total_out,
                "total": total_in + total_cache + total_out,
                "cacheHitPct": cache_hit,
            },
            "toolStats": {"ok": tool_ok, "failed": tool_err},
            "artifacts": artifacts,
            "timeline": timeline[-120:],
        }
