#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Passive Binary-Search Prompt Cache TTL Estimator & Drift Detector (0 Extra Probe Tokens).

Learns each cloud model family's real prompt-cache TTL purely from the user's real turns
(and bootstraps from existing local `transcript.jsonl` logs at zero token cost):
- Tracks `[lowAliveSec, highExpiredSec]` per normalized model family.
- Every real turn with `prompt_tokens >= 4096` and `gapSec in [20, 7200]` narrows the bracket:
  * Cache HIT (`cacheHitPct >= 55%`): advances `lowAliveSec = max(lowAliveSec, gapSec)`.
  * Cache MISS (`cacheHitPct <= 15%`): lowers `highExpiredSec = min(highExpiredSec, gapSec)`.
- Drift Detection:
  * If a model with an established `lowAliveSec` (>= 2 hits) unexpectedly MISSES at
    `gapSec <= lowAliveSec * 0.85` (and `lowAliveSec - gapSec >= 20s`), flags `drift = "shortened"`
    so the user immediately notices silent provider TTL reductions!
  * If a model HITS significantly above its prior `highExpiredSec` (`>= 1.08x`), flags `drift = "extended"`
    and clears the stale upper bound to re-converge upward.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

# Conservative priors used ONLY before real observations arrive
_DEFAULT_PRIOR_SEC = 300.0
_HIT_THRESHOLD_PCT = 55.0
_MISS_THRESHOLD_PCT = 15.0
_MIN_PROMPT_TOKENS = 4096
_MIN_GAP_SEC = 20.0
_MAX_GAP_SEC = 7200.0
_MAX_HIT_LOWER_SEC = 7200.0  # Support long-lived implicit caches (e.g. Gemini 4 60-95m+)
_LONG_HIT_GUARD_SEC = 2400.0  # Hits >40m require high hit ratio to exclude system-prompt-only collisions
_LONG_HIT_MIN_PCT = 75.0
_FRESH_WINDOW_DAYS = 7
_STALE_DAYS = 3
_STATE_VERSION = 4

# Official AGY internal enum -> canonical model id mapping (prevents MODEL_PLACEHOLDER_M* leaks)
_PLACEHOLDER_MODEL_MAP: dict[str, str] = {
    "model_placeholder_m318": "gemini-3.8-flash-high",
    "model_placeholder_m319": "gemini-3.8-flash-medium",
    "model_placeholder_m401": "claude-opus-5-5-medium",
    "model_placeholder_m402": "claude-opus-5-5-high",
    "model_placeholder_m404": "claude-sonnet-5-5-medium",
    "model_placeholder_m405": "claude-sonnet-5-5-high",
    "model_placeholder_m417": "gemini-4-argon-high",
    "model_placeholder_m418": "gemini-4-argon-medium",
    "model_placeholder_m419": "gemini-4-argon-low",
    "model_placeholder_m427": "gemini-4-carbon-high",
    "model_placeholder_m437": "gemini-4-carbon-medium",
    "model_placeholder_m525": "gemini-4-hydrogen-high",
    "model_placeholder_m526": "gemini-4-hydrogen-medium",
    "model_placeholder_m528": "gemini-4-hydrogen-xhigh",
    "model_placeholder_m532": "gemini-4-neon-high",
    "model_placeholder_m533": "gemini-4-neon-medium",
    "model_placeholder_m534": "gemini-4-neon-low",
    "model_placeholder_m535": "gemini-4-neon-xhigh",
    "model_placeholder_m537": "gemini-pro-orchestrator-neon",
    "model_placeholder_m667": "gemini-pro-orchestrator-carbon",
    "model_placeholder_m668": "gemini-pro-orchestrator-argon",
    "model_placeholder_m681": "gemini-pro-orchestrator-argon",
}
_DYNAMIC_PLACEHOLDER_CACHE: dict[str, str] = {}
_DYNAMIC_PLACEHOLDER_SCAN_TS: float = 0.0
_PLACEHOLDER_LOG_RX = re.compile(r"to:\s*(.+?)\s*\(enum:\s*(MODEL_[A-Z0-9_]+)\)")


def _label_to_canonical_id(label: str) -> str:
    s = str(label or "").strip().lower()
    if not s:
        return ""
    thought = ""
    for lvl in ("xhigh", "high", "medium", "low"):
        if f"({lvl})" in s:
            thought = f"-{lvl}"
            break
    if "orchestrator" in s:
        if "neon" in s:
            return "gemini-pro-orchestrator-neon"
        if "argon" in s:
            return "gemini-pro-orchestrator-argon"
        return "gemini-pro-orchestrator-carbon"
    if "4 neon" in s or "4-neon" in s:
        return f"gemini-4-neon{thought}"
    if "4 carbon" in s or "4-carbon" in s:
        return f"gemini-4-carbon{thought}"
    if "4 hydrogen" in s or "4-hydrogen" in s:
        return f"gemini-4-hydrogen{thought}"
    if "4 argon" in s or "4-argon" in s:
        return f"gemini-4-argon{thought}"
    if "3.8 flash" in s or "3.8-flash" in s:
        return f"gemini-3.8-flash{thought}"
    if "claude opus" in s:
        return f"claude-opus-5-5{thought}"
    if "claude sonnet" in s:
        return f"claude-sonnet-5-5{thought}"
    if "claude haiku" in s:
        return f"claude-haiku{thought}"
    return ""


def _scan_acp_logs_for_placeholders() -> None:
    global _DYNAMIC_PLACEHOLDER_SCAN_TS
    now = time.time()
    if now - _DYNAMIC_PLACEHOLDER_SCAN_TS < 300.0:
        return
    _DYNAMIC_PLACEHOLDER_SCAN_TS = now
    from paths_config import LOG_DIR
    log_dir = LOG_DIR
    if not log_dir.is_dir():
        return
    try:
        logs = sorted(log_dir.glob("acp-server-*.log"), key=lambda p: p.stat().st_mtime, reverse=True)[:5]
    except OSError:
        return
    for p in logs:
        try:
            with p.open("r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    if "enum: MODEL_" not in line:
                        continue
                    m = _PLACEHOLDER_LOG_RX.search(line)
                    if not m:
                        continue
                    cid = _label_to_canonical_id(m.group(1))
                    if cid:
                        _DYNAMIC_PLACEHOLDER_CACHE[m.group(2).lower()] = cid
        except OSError:
            continue


def resolve_model_placeholder(model_id: str) -> str:
    """Resolve internal AGY enum IDs like `MODEL_PLACEHOLDER_M427` -> `gemini-4-carbon-high`."""
    raw = str(model_id or "").strip()
    if not raw:
        return ""
    low = raw.lower()
    if not low.startswith("model_placeholder_"):
        return raw
    hit = _PLACEHOLDER_MODEL_MAP.get(low) or _DYNAMIC_PLACEHOLDER_CACHE.get(low)
    if hit:
        return hit
    _scan_acp_logs_for_placeholders()
    return _DYNAMIC_PLACEHOLDER_CACHE.get(low, raw)


def _fmt_dur_cn(sec: float) -> str:
    s = max(0, round(float(sec)))
    if s >= 3600:
        h = s // 3600
        m = (s % 3600) // 60
        return f"{h}h{m:02d}m"
    m, r = divmod(s, 60)
    return f"{m}m{r:02d}s" if m > 0 else f"{r}s"

_RETIRED_FAMILIES: set[str] = {
    "gemini-4-argon",
    "gemini-3.8-flash",
}

_FAMILY_LABELS: dict[str, str] = {
    "gemini-4-neon": "💜 Gemini 4 Neon",
    "gemini-4-hydrogen": "💙 Gemini 4 Hydrogen",
    "gemini-4-carbon": "💎 Gemini 4 Carbon",
    "gemini-4-argon": "❤️ Gemini 4 Argon",
    "gemini-3.8-flash": "⚡ Gemini 3.8 Flash",
    "claude-sonnet": "🟠 Claude Sonnet",
    "claude-opus": "🟤 Claude Opus",
    "claude-haiku": "🟡 Claude Haiku",
    "gpt": "🟢 GPT",
}


def normalize_model_family(model_id: str) -> tuple[str, str]:
    """Map concrete model id (e.g. `gemini-4-neon-high`) -> `(family_key, display_name)`."""
    resolved = resolve_model_placeholder(model_id)
    raw = str(resolved or "").strip().lower()
    if not raw or raw.startswith("local:") or raw.startswith("model_placeholder_"):
        return "", ""
    # Strip thinking-level suffixes because thinking variants share prompt cache TTL
    base = re.sub(r"-(xhigh|high|medium|low|minimal|thinking|off)$", "", raw)
    if "gemini-4-neon" in base or "orchestrator-neon" in base:
        fam = "gemini-4-neon"
    elif "gemini-4-hydrogen" in base:
        fam = "gemini-4-hydrogen"
    elif "gemini-4-carbon" in base or "pro-orchestrator" in base:
        fam = "gemini-4-carbon"
    elif "gemini-4-argon" in base:
        fam = "gemini-4-argon"
    elif "gemini-3.8-flash" in base:
        fam = "gemini-3.8-flash"
    elif "claude" in base and "opus" in base:
        fam = "claude-opus"
    elif "claude" in base and "sonnet" in base:
        fam = "claude-sonnet"
    elif "claude" in base and "haiku" in base:
        fam = "claude-haiku"
    elif base.startswith("gpt"):
        fam = "gpt"
    else:
        fam = re.sub(r"[^a-z0-9._-]", "", base)[:36]
    return fam, _FAMILY_LABELS.get(fam, fam or "Unknown")


def parse_iso_utc_ts(val: Any) -> float:
    if isinstance(val, (int, float)):
        v = float(val)
        return v / 1000.0 if v > 1e12 else v
    s = str(val or "").strip()
    if not s:
        return 0.0
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return dt.datetime.fromisoformat(s).timestamp()
    except Exception:
        return 0.0


def _now_iso() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


class CacheTtlTracker:
    """Thread-safe passive binary-search cache TTL tracker persisted in JSON."""

    def __init__(self, data_dir: Path, brain_dir: Path | None = None) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.store_path = self.data_dir / "cache_ttl_stats.json"
        from paths_config import BRAIN_DIR
        self.brain_dir = Path(brain_dir) if brain_dir is not None else BRAIN_DIR
        self._lock = threading.RLock()
        self._state: dict[str, Any] = self._load_state()
        if int(self._state.get("version") or 0) < _STATE_VERSION or not self._state.get("bootstrapped"):
            try:
                self.bootstrap_from_transcripts(limit_files=80, fresh_rebuild=True)
            except Exception:
                pass

    def _default_state(self) -> dict[str, Any]:
        return {
            "version": _STATE_VERSION,
            "bootstrapped": False,
            "updatedAt": "",
            "families": {},
            "seenKeys": [],
            "sessionIdleSince": {},
        }

    def _load_state(self) -> dict[str, Any]:
        st = self._default_state()
        if self.store_path.is_file():
            try:
                raw = json.loads(self.store_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    st.update(raw)
            except Exception:
                pass
        if not isinstance(st.get("families"), dict):
            st["families"] = {}
        if not isinstance(st.get("seenKeys"), list):
            st["seenKeys"] = []
        if not isinstance(st.get("sessionIdleSince"), dict):
            st["sessionIdleSince"] = {}
        return st

    def _save_locked(self) -> None:
        self._state["version"] = _STATE_VERSION
        self._state["updatedAt"] = _now_iso()
        # Cap seenKeys ring buffer
        if len(self._state["seenKeys"]) > 1600:
            self._state["seenKeys"] = self._state["seenKeys"][-1000:]
        # Cap sessionIdleSince to latest 64 sessions
        idle_map = self._state.get("sessionIdleSince")
        if isinstance(idle_map, dict) and len(idle_map) > 64:
            ordered = sorted(idle_map.items(), key=lambda kv: float(kv[1] or 0.0))
            for k, _ in ordered[:-64]:
                idle_map.pop(k, None)
        tmp = self.store_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.store_path)

    def mark_turn_idle(self, session_id: str, ts: float | None = None) -> float:
        """Record the exact wall-clock timestamp when a turn + all its tools became completely idle."""
        sid = str(session_id or "").strip()
        now_ts = float(ts) if ts is not None and ts > 0 else time.time()
        if not sid:
            return now_ts
        with self._lock:
            idle_map = self._state.setdefault("sessionIdleSince", {})
            idle_map[sid] = round(now_ts, 2)
            self._save_locked()
        return now_ts

    def clear_turn_idle(self, session_id: str) -> None:
        """Clear recorded idle start time (e.g. immediately after /compact before next warm-up turn)."""
        sid = str(session_id or "").strip()
        if not sid:
            return
        with self._lock:
            idle_map = self._state.get("sessionIdleSince")
            if isinstance(idle_map, dict) and sid in idle_map:
                idle_map.pop(sid, None)
                self._save_locked()

    def get_turn_idle_ts(self, session_id: str) -> float:
        sid = str(session_id or "").strip()
        if not sid:
            return 0.0
        with self._lock:
            idle_map = self._state.get("sessionIdleSince") or {}
            try:
                return float(idle_map.get(sid) or 0.0)
            except Exception:
                return 0.0

    def _ensure_family_locked(self, fam: str, display: str) -> dict[str, Any]:
        fams = self._state.setdefault("families", {})
        rec = fams.get(fam)
        if not isinstance(rec, dict):
            rec = {
                "family": fam,
                "displayName": display,
                "priorSec": _DEFAULT_PRIOR_SEC,
                "lowAliveSec": None,
                "highExpiredSec": None,
                "hits": 0,
                "misses": 0,
                "ambiguous": 0,
                "drift": "none",  # none | shortened | extended
                "driftNote": "",
                "driftAt": "",
                "lastObservedAt": "",
                "recentSamples": [],
            }
            fams[fam] = rec
        else:
            rec["displayName"] = display or rec.get("displayName") or fam
        return rec

    @staticmethod
    def _format_summary(rec: dict[str, Any], active_families: set[str] | None = None) -> dict[str, Any]:
        fam = str(rec.get("family") or "")
        low = rec.get("lowAliveSec")
        high = rec.get("highExpiredSec")
        prior = float(rec.get("priorSec") or _DEFAULT_PRIOR_SEC)
        hits = int(rec.get("hits") or 0)
        misses = int(rec.get("misses") or 0)
        total = hits + misses

        if low is not None and high is not None:
            low_f = float(low)
            high_f = float(high)
            if high_f < low_f:
                est = round(high_f)
                band = 0
            else:
                est = round((low_f + high_f) / 2.0)
                band = round(high_f - low_f)
            next_probe = round((low_f + high_f) / 2.0) if high_f > low_f else round(low_f)
            if band <= 45:
                confidence = "locked"
            elif band <= 120:
                confidence = "narrow"
            else:
                confidence = "bracketed"
        elif low is not None:
            low_f = float(low)
            est = round(max(low_f + 30.0, prior))
            band = None
            next_probe = round(max(low_f + 60.0, low_f * 1.35))
            confidence = "lower_only"
        elif high is not None:
            high_f = float(high)
            est = round(max(45.0, high_f * 0.7))
            band = None
            next_probe = round(max(45.0, high_f * 0.6))
            confidence = "upper_only"
        else:
            est = round(prior)
            band = None
            next_probe = round(prior)
            confidence = "uncalibrated"

        last_obs = str(rec.get("lastObservedAt") or "")
        last_obs_ts = parse_iso_utc_ts(last_obs)
        age_hours = round(max(0.0, (time.time() - last_obs_ts) / 3600.0), 1) if last_obs_ts > 0 else None
        stale_days = int(age_hours // 24) if age_hours is not None else None
        is_stale = bool(age_hours is not None and age_hours >= _STALE_DAYS * 24)

        retired = fam in _RETIRED_FAMILIES
        if (not retired) and active_families:
            if fam and fam not in active_families:
                retired = True

        return {
            "family": fam,
            "displayName": rec.get("displayName") or fam,
            "estTtlSec": int(est),
            "lowAliveSec": round(float(low)) if low is not None else None,
            "highExpiredSec": round(float(high)) if high is not None else None,
            "bandWidthSec": int(band) if band is not None else None,
            "nextSuggestedGapSec": int(next_probe),
            "confidence": confidence,
            "hits": hits,
            "misses": misses,
            "sampleCount": total,
            "drift": rec.get("drift") or "none",
            "driftNote": rec.get("driftNote") or "",
            "driftAt": rec.get("driftAt") or "",
            "lastObservedAt": last_obs,
            "ageHours": age_hours,
            "staleDays": stale_days,
            "isStale": is_stale,
            "retired": retired,
            "recentSamples": list(rec.get("recentSamples") or [])[-12:],
        }

    def observe_point(
        self,
        model_id: str,
        gap_sec: float,
        cache_hit_pct: float,
        prompt_tokens: int,
        *,
        dedupe_key: str = "",
        observed_ts: float | None = None,
        save: bool = True,
    ) -> dict[str, Any] | None:
        """Feed one real-turn observation into the passive binary-search bracket."""
        fam, display = normalize_model_family(model_id)
        if not fam:
            return None
        if prompt_tokens < _MIN_PROMPT_TOKENS:
            return None
        if gap_sec < _MIN_GAP_SEC or gap_sec > _MAX_GAP_SEC:
            return None

        if cache_hit_pct >= _HIT_THRESHOLD_PCT:
            outcome = "hit"
        elif cache_hit_pct <= _MISS_THRESHOLD_PCT:
            outcome = "miss"
        else:
            outcome = "ambiguous"

        obs_iso = (
            dt.datetime.fromtimestamp(observed_ts).isoformat(timespec="seconds")
            if observed_ts
            else _now_iso()
        )
        g_round = round(float(gap_sec), 1)
        hit_round = round(float(cache_hit_pct), 1)

        with self._lock:
            seen_list: list[str] = self._state.setdefault("seenKeys", [])
            if dedupe_key:
                if dedupe_key in seen_list:
                    return None
                seen_list.append(dedupe_key)

            rec = self._ensure_family_locked(fam, display)
            low = rec.get("lowAliveSec")
            high = rec.get("highExpiredSec")

            if outcome == "hit":
                rec["hits"] = int(rec.get("hits") or 0) + 1
                rec["consecEarlyMiss"] = 0
                valid_lower = (
                    g_round <= _LONG_HIT_GUARD_SEC
                    or (g_round <= _MAX_HIT_LOWER_SEC and hit_round >= _LONG_HIT_MIN_PCT)
                )
                if valid_lower and (low is None or g_round > float(low)):
                    rec["lowAliveSec"] = g_round
                # Maintain invariant low <= high: if a fresh valid hit exceeds old upper bound, clear stale upper bound
                if valid_lower and high is not None and g_round > float(high):
                    if rec.get("drift") == "shortened":
                        # Recovered above previously shortened upper bound -> clear stale shortened warning
                        rec["drift"] = "none"
                        rec["driftNote"] = ""
                        rec["driftAt"] = ""
                    elif g_round >= float(high) * 1.12 and (g_round - float(high)) >= 25.0:
                        rec["drift"] = "extended"
                        rec["driftNote"] = f"原本 {_fmt_dur_cn(float(high))} 已失溫，剛剛間隔 {_fmt_dur_cn(g_round)} 仍命中 {hit_round}%（疑官方延長 TTL）"
                        rec["driftAt"] = obs_iso
                    rec["highExpiredSec"] = None
            elif outcome == "miss":
                rec["misses"] = int(rec.get("misses") or 0) + 1
                is_early_miss = (
                    low is not None
                    and int(rec.get("hits") or 0) >= 2
                    and g_round <= float(low) * 0.85
                    and (float(low) - g_round) >= 25.0
                )
                if is_early_miss:
                    # Require 2 consecutive early misses to avoid single-request prefix-change false alarms
                    consec = int(rec.get("consecEarlyMiss") or 0) + 1
                    rec["consecEarlyMiss"] = consec
                    if consec >= 2:
                        rec["drift"] = "shortened"
                        rec["driftNote"] = (
                            f"原本 {_fmt_dur_cn(float(low))} 仍命中，近 {consec} 次在 {_fmt_dur_cn(g_round)} 即失溫（快取 {hit_round}%），疑官方縮短快取 TTL！"
                        )
                        rec["driftAt"] = obs_iso
                        rec["highExpiredSec"] = g_round
                        rec["lowAliveSec"] = round(max(_MIN_GAP_SEC, g_round * 0.65), 1) if g_round > 35.0 else None
                else:
                    rec["consecEarlyMiss"] = 0
                    if (low is None or g_round > float(low)) and (high is None or g_round < float(high)):
                        rec["highExpiredSec"] = g_round
            else:
                rec["ambiguous"] = int(rec.get("ambiguous") or 0) + 1

            if obs_iso > str(rec.get("lastObservedAt") or ""):
                rec["lastObservedAt"] = obs_iso
            samples = rec.setdefault("recentSamples", [])
            samples.append({
                "at": obs_iso,
                "gapSec": round(g_round),
                "hitPct": hit_round,
                "outcome": outcome,
                "promptK": round(prompt_tokens / 1000.0, 1),
            })
            if len(samples) > 20:
                del samples[:-20]

            if save:
                self._save_locked()
            return self._format_summary(rec)

    @staticmethod
    def _extract_transcript_events(
        tpath: Path,
        session_id: str,
        *,
        min_ts: float = 0.0,
    ) -> list[tuple[float, str, float, float, int, str]]:
        """Extract passive turn-to-turn cache observations measured from previous turn's full idle end."""
        if not tpath.is_file():
            return []
        events: list[tuple[float, str, float, float, int, str]] = []
        prev_idle_ts = 0.0
        prev_fam = ""
        saw_user_since_prev = False
        pending_user_ts = 0.0
        saw_restart_since_prev = False
        try:
            with tpath.open("r", encoding="utf-8", errors="replace") as f:
                for idx, raw_line in enumerate(f):
                    if '"CHECKPOINT"' in raw_line:
                        prev_idle_ts = 0.0
                        prev_fam = ""
                        saw_user_since_prev = False
                        pending_user_ts = 0.0
                        saw_restart_since_prev = False
                        continue
                    if '"SYSTEM_MESSAGE"' in raw_line and "due to server restart" in raw_line:
                        saw_restart_since_prev = True
                        continue
                    if '"USER_INPUT"' in raw_line:
                        saw_user_since_prev = True
                        try:
                            uobj = json.loads(raw_line)
                            pending_user_ts = parse_iso_utc_ts(uobj.get("created_at") or uobj.get("timestamp"))
                        except Exception:
                            pending_user_ts = 0.0
                        continue
                    if '"PLANNER_RESPONSE"' not in raw_line:
                        # Tool / generic outputs extend the previous turn's true idle-end timestamp
                        if (not saw_user_since_prev) and prev_idle_ts > 0 and '"created_at"' in raw_line:
                            try:
                                tobj = json.loads(raw_line)
                                tts = parse_iso_utc_ts(tobj.get("created_at") or tobj.get("timestamp"))
                                if tts > prev_idle_ts:
                                    prev_idle_ts = tts
                            except Exception:
                                pass
                        continue
                    try:
                        obj = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue
                    if obj.get("type") != "PLANNER_RESPONSE":
                        continue
                    model_id = str(obj.get("model") or "")
                    fam, _ = normalize_model_family(model_id)
                    ts = parse_iso_utc_ts(obj.get("created_at") or obj.get("timestamp"))
                    in_tok = int(obj.get("input_tokens") or 0)
                    cache_tok = int(obj.get("cache_read_tokens") or 0)
                    out_tok = int(obj.get("output_tokens") or 0)
                    prompt_total = in_tok + cache_tok
                    if not fam or ts <= 0 or prompt_total <= 0:
                        continue

                    if saw_user_since_prev and prev_idle_ts > 0 and prev_fam == fam:
                        # Cache lookup happens when the user's new turn fires (or first planner call)
                        probe_ts = pending_user_ts if pending_user_ts >= prev_idle_ts else ts
                        gap = probe_ts - prev_idle_ts
                        if (
                            (min_ts <= 0 or ts >= min_ts)
                            and _MIN_GAP_SEC <= gap <= _MAX_GAP_SEC
                            and prompt_total >= _MIN_PROMPT_TOKENS
                        ):
                            hit_pct = (cache_tok / prompt_total) * 100.0
                            # Server/ACP restart can cause shard-hop misses unrelated to natural TTL;
                            # skip restart misses/ambiguous turns, while keeping genuine hits that survived restart!
                            if (not saw_restart_since_prev) or hit_pct >= _HIT_THRESHOLD_PCT:
                                dkey = f"{session_id}:{int(ts)}:{idx}"
                                events.append((ts, model_id, gap, hit_pct, prompt_total, dkey))

                    # Estimate when this planner response finished streaming (idle start if no more tools follow)
                    est_gen_sec = min(45.0, max(1.0, out_tok / 60.0)) if out_tok > 0 else 1.0
                    prev_idle_ts = max(ts + est_gen_sec, prev_idle_ts if not saw_user_since_prev else 0.0)
                    prev_fam = fam
                    saw_user_since_prev = False
                    pending_user_ts = 0.0
                    saw_restart_since_prev = False
        except OSError:
            return []
        return events

    def _scan_transcript_file(self, tpath: Path, session_id: str, *, save: bool = True, min_ts: float = 0.0) -> int:
        events = self._extract_transcript_events(tpath, session_id, min_ts=min_ts)
        added = 0
        for ts, model_id, gap, hit_pct, prompt_total, dkey in events:
            res = self.observe_point(
                model_id,
                gap,
                hit_pct,
                prompt_total,
                dedupe_key=dkey,
                observed_ts=ts,
                save=False,
            )
            if res is not None:
                added += 1
        if save and added > 0:
            with self._lock:
                self._save_locked()
        return added

    def observe_session(
        self,
        session_id: str,
        *,
        active_families: set[str] | None = None,
    ) -> dict[str, Any] | None:
        """Scan the latest turns of `session_id`'s transcript and update TTL stats."""
        if not session_id:
            return None
        tpath = self.brain_dir / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        min_ts = time.time() - (_FRESH_WINDOW_DAYS * 86400)
        added = self._scan_transcript_file(tpath, session_id, save=True, min_ts=min_ts)
        if added > 0:
            return self.get_all_stats(active_families=active_families)
        return None

    def bootstrap_from_transcripts(
        self,
        *,
        limit_files: int = 80,
        max_age_days: int = _FRESH_WINDOW_DAYS,
        fresh_rebuild: bool = False,
        active_families: set[str] | None = None,
    ) -> dict[str, Any]:
        """Zero-token cold start: harvest recent passive observations in strict chronological order."""
        now = time.time()
        min_ts = (now - max_age_days * 86400) if max_age_days > 0 else 0.0
        all_events: list[tuple[float, str, float, float, int, str]] = []
        if self.brain_dir.is_dir():
            candidates: list[tuple[float, str, Path]] = []
            try:
                for entry in self.brain_dir.iterdir():
                    tpath = entry / ".system_generated" / "logs" / "transcript.jsonl"
                    try:
                        st = tpath.stat()
                        if min_ts > 0 and st.st_mtime < min_ts:
                            continue
                        candidates.append((st.st_mtime, entry.name, tpath))
                    except OSError:
                        continue
            except OSError:
                pass
            candidates.sort(key=lambda x: x[0], reverse=True)
            for _mt, sid, tpath in candidates[:limit_files]:
                all_events.extend(self._extract_transcript_events(tpath, sid, min_ts=min_ts))

        # Sort ALL extracted events strictly chronologically across all sessions!
        all_events.sort(key=lambda ev: ev[0])

        total_added = 0
        with self._lock:
            if fresh_rebuild:
                self._state["families"] = {}
                self._state["seenKeys"] = []
            for ts, model_id, gap, hit_pct, prompt_total, dkey in all_events:
                res = self.observe_point(
                    model_id,
                    gap,
                    hit_pct,
                    prompt_total,
                    dedupe_key=dkey,
                    observed_ts=ts,
                    save=False,
                )
                if res is not None:
                    total_added += 1
            self._state["bootstrapped"] = True
            self._save_locked()
        return {"ok": True, "added": total_added, **self.get_all_stats(active_families=active_families)}

    def get_family_info(
        self,
        model_id: str,
        *,
        active_families: set[str] | None = None,
    ) -> dict[str, Any] | None:
        fam, display = normalize_model_family(model_id)
        if not fam:
            return None
        with self._lock:
            rec = self._state.get("families", {}).get(fam)
            if not isinstance(rec, dict):
                return self._format_summary({
                    "family": fam,
                    "displayName": display,
                    "priorSec": _DEFAULT_PRIOR_SEC,
                }, active_families=active_families)
            return self._format_summary(rec, active_families=active_families)

    def get_all_stats(self, *, active_families: set[str] | None = None) -> dict[str, Any]:
        with self._lock:
            fams = self._state.get("families") or {}
            items = [
                self._format_summary(v, active_families=active_families)
                for v in fams.values()
                if isinstance(v, dict)
            ]
            # Sort: active models first, then fresh before stale, then sampleCount desc
            items.sort(
                key=lambda x: (
                    0 if not x.get("retired") else 1,
                    0 if not x.get("isStale") else 1,
                    -int(x.get("sampleCount") or 0),
                    -(parse_iso_utc_ts(x.get("lastObservedAt") or "")),
                )
            )
            has_drift = any((not x.get("retired")) and x.get("drift") == "shortened" for x in items)
            return {
                "ok": True,
                "updatedAt": self._state.get("updatedAt") or "",
                "freshWindowDays": _FRESH_WINDOW_DAYS,
                "staleDays": _STALE_DAYS,
                "hasShortenedDrift": has_drift,
                "models": items,
            }

    def reset_family(
        self,
        family: str = "",
        *,
        clear_drift_only: bool = False,
        active_families: set[str] | None = None,
    ) -> dict[str, Any]:
        fam = str(family or "").strip().lower()
        with self._lock:
            fams = self._state.setdefault("families", {})
            if fam:
                rec = fams.get(fam)
                if isinstance(rec, dict):
                    if clear_drift_only:
                        rec["drift"] = "none"
                        rec["driftNote"] = ""
                        rec["driftAt"] = ""
                    else:
                        fams.pop(fam, None)
            else:
                if clear_drift_only:
                    for rec in fams.values():
                        if isinstance(rec, dict):
                            rec["drift"] = "none"
                            rec["driftNote"] = ""
                            rec["driftAt"] = ""
                else:
                    self._state["families"] = {}
                    self._state["seenKeys"] = []
                    self._state["bootstrapped"] = False
            self._save_locked()
        return self.get_all_stats(active_families=active_families)
