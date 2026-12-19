# -*- coding: utf-8 -*-
"""Zero-token System Health, Environment Topology & Periodic Ops Audit Engine.

Pure Python 3.12 stdlib. Provides:
1. Live parallel probing of all 5 ecosystem nodes (WebUI, LAN Strata 本地 GPU, Chrome CDP, DSH Bridge, AGY CLI/MCP)
2. 24-hour schedule vs DSH「礎」blackout timeline & conflict detection
3. Disk bloat monitoring & Python process guard (detects duplicate runners)
4. Token-saving telemetry summary (cloud pools vs zero-quota local Strata)
5. Safe 0-token periodic audit + log rotation + Markdown report archival
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from profile_loader import load_profile, normalize_blackout_windows
from security_utils import atomic_write_text, build_safe_child_env

# Default blackout windows are empty for portable clean shells;
# host-specific GPU/schedule blackout windows are loaded from `data/profile.json`.
BLACKOUT_WINDOWS: list[dict[str, Any]] = []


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


def _hm_to_mins(h: int, m: int) -> int:
    return h * 60 + m


def _parse_hhmm(raw: str) -> int | None:
    try:
        hh, mm = map(int, str(raw or "").strip().split(":"))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return hh * 60 + mm
    except Exception:
        pass
    return None


def _http_json(url: str, timeout: float = 1.8) -> tuple[bool, Any, int, str]:
    t0 = time.monotonic()
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "AGY-OpsEngine/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(65536).decode("utf-8", errors="replace")
            ms = int((time.monotonic() - t0) * 1000)
            try:
                return True, json.loads(raw), ms, ""
            except Exception:
                return True, raw[:200], ms, ""
    except urllib.error.HTTPError as exc:
        ms = int((time.monotonic() - t0) * 1000)
        return False, None, ms, f"HTTP {exc.code}"
    except Exception as exc:
        ms = int((time.monotonic() - t0) * 1000)
        return False, None, ms, str(exc)[:120]


def _dir_stats(path: Path) -> tuple[int, int]:
    if not path.exists():
        return 0, 0
    if path.is_file():
        try:
            return 1, path.stat().st_size
        except OSError:
            return 1, 0
    cnt = 0
    total = 0
    try:
        for f in path.rglob("*"):
            if f.is_file():
                cnt += 1
                try:
                    total += f.stat().st_size
                except OSError:
                    pass
    except Exception:
        pass
    return cnt, total


def _fmt_bytes(n: int) -> str:
    if n >= 1024 * 1024 * 1024:
        return f"{n / (1024 ** 3):.2f} GB"
    if n >= 1024 * 1024:
        return f"{n / (1024 ** 2):.2f} MB"
    if n >= 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n} B"


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


class OpsEngine:
    """Zero-token observability, schedule conflict auditor, and safe maintenance engine."""

    def __init__(
        self,
        data_dir: Path,
        workspace_root: str | Path,
        *,
        local_llm: Any = None,
        scheduler: Any = None,
        analytics: Any = None,
        telemetry: Any = None,
        broadcast_fn: Any = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.workspace_root = Path(workspace_root)
        self.reports_dir = self.data_dir / "reports"
        self.archive_dir = self.data_dir / "archive"
        self.reports_dir.mkdir(parents=True, exist_ok=True)
        self.local_llm = local_llm
        self.scheduler = scheduler
        self.analytics = analytics
        self.telemetry = telemetry
        self._broadcast = broadcast_fn or (lambda *_a, **_kw: None)
        self.started_at = time.time()
        self._rotate_lock = threading.Lock()

    # ---------------------------------------------------------
    # Blackout & Schedule Conflict Analysis
    # ---------------------------------------------------------
    def _get_profile(self) -> dict[str, Any]:
        return load_profile(self.data_dir)

    def _get_blackout_windows(self) -> list[dict[str, Any]]:
        prof = self._get_profile()
        wins = normalize_blackout_windows(prof.get("blackoutWindows"))
        return wins if wins else list(BLACKOUT_WINDOWS)

    def _blackout_status(self, now: dt.datetime | None = None) -> dict[str, Any]:
        now = now or dt.datetime.now()
        cur = now.hour * 60 + now.minute
        active = None
        next_win = None
        next_delta = 24 * 60 + 1

        for w in self._get_blackout_windows():
            s = _hm_to_mins(*w["start"])
            e = _hm_to_mins(*w["end"])
            if s <= cur < e:
                active = {
                    "kind": w["kind"],
                    "label": w["label"],
                    "range": f"{w['start'][0]:02d}:{w['start'][1]:02d}–{w['end'][0]:02d}:{w['end'][1]:02d}",
                    "remainingMins": e - cur,
                }
            if w["kind"] == "dsh":
                delta = (s - cur) % (24 * 60)
                if delta == 0 and s <= cur < e:
                    continue
                if 0 < delta < next_delta:
                    next_delta = delta
                    next_win = {
                        "label": w["label"],
                        "range": f"{w['start'][0]:02d}:{w['start'][1]:02d}–{w['end'][0]:02d}:{w['end'][1]:02d}",
                        "inMins": delta,
                    }
        return {"active": active, "nextDsh": next_win, "nowMins": cur, "nowStr": now.strftime("%H:%M")}

    def _uses_local_gpu(self, task: dict[str, Any]) -> bool:
        m = str(task.get("model") or "").lower()
        k = str(task.get("kind") or "").lower()
        return m.startswith("local:") or k == "bedtime_chat"

    def _analyze_timeline(self, now: dt.datetime | None = None) -> dict[str, Any]:
        now = now or dt.datetime.now()
        cur = now.hour * 60 + now.minute
        tasks_raw: list[dict[str, Any]] = []
        if self.scheduler is not None:
            try:
                tasks_raw = list(self.scheduler.list_tasks().get("tasks") or [])
            except Exception:
                tasks_raw = []
        if not tasks_raw:
            sched_path = self.data_dir / "schedules.json"
            if sched_path.is_file():
                try:
                    tasks_raw = json.loads(sched_path.read_text(encoding="utf-8"))
                except Exception:
                    tasks_raw = []

        all_windows = self._get_blackout_windows()
        dsh_windows = [w for w in all_windows if w["kind"] == "dsh"]
        timeline_tasks: list[dict[str, Any]] = []
        conflicts: list[dict[str, Any]] = []
        zero_quota_count = 0
        enabled_count = 0

        for t in tasks_raw:
            enabled = bool(t.get("enabled", True))
            if enabled:
                enabled_count += 1
            model = str(t.get("model") or "")
            kind = str(t.get("kind") or "")
            is_zero = model.lower().startswith("local:") or model.lower().startswith("system:") or kind == "ops_audit"
            if enabled and is_zero:
                zero_quota_count += 1
            mins = _parse_hhmm(str(t.get("time") or "08:00"))
            uses_gpu = self._uses_local_gpu(t)
            conflict_reason = ""
            if enabled and uses_gpu and mins is not None:
                # Check start time and +10m finish margin against DSH blackout windows
                for w in dsh_windows:
                    ws = _hm_to_mins(*w["start"])
                    we = _hm_to_mins(*w["end"])
                    if (ws <= mins < we) or (ws < mins + 10 <= we):
                        conflict_reason = (
                            f"撞上避讓時段 {w['start'][0]:02d}:{w['start'][1]:02d}–{w['end'][0]:02d}:{w['end'][1]:02d}（{w['label']}）"
                        )
                        break
            item = {
                "id": str(t.get("id") or ""),
                "name": str(t.get("name") or ""),
                "kind": kind,
                "time": str(t.get("time") or ""),
                "mins": mins if mins is not None else 0,
                "model": model,
                "enabled": enabled,
                "usesGpu": uses_gpu,
                "zeroCloudQuota": is_zero,
                "conflict": conflict_reason,
                "lastRunAt": str(t.get("lastRunAt") or ""),
                "lastStatus": str(t.get("lastStatus") or ""),
            }
            timeline_tasks.append(item)
            if conflict_reason:
                conflicts.append(item)

        timeline_tasks.sort(key=lambda x: x["mins"])
        blackouts = [
            {
                "startMins": _hm_to_mins(*w["start"]),
                "endMins": _hm_to_mins(*w["end"]),
                "kind": w["kind"],
                "label": w["label"],
                "range": f"{w['start'][0]:02d}:{w['start'][1]:02d}–{w['end'][0]:02d}:{w['end'][1]:02d}",
            }
            for w in all_windows
        ]
        return {
            "nowMins": cur,
            "nowStr": now.strftime("%H:%M"),
            "blackouts": blackouts,
            "tasks": timeline_tasks,
            "conflicts": conflicts,
            "enabledCount": enabled_count,
            "zeroQuotaCount": zero_quota_count,
        }

    # ---------------------------------------------------------
    # Live 5-Node Probes (Parallel, Fast, 0 Token)
    # ---------------------------------------------------------
    def _load_strata_base(self) -> tuple[str, str]:
        from paths_config import get_local_llm_base_url
        raw_default = get_local_llm_base_url(self.data_dir)
        base = raw_default[:-3].rstrip("/") if raw_default.lower().endswith("/v1") else raw_default
        model = "local-model"
        cfg_p = self.data_dir / "local_provider.json"
        if cfg_p.is_file():
            try:
                cfg = json.loads(cfg_p.read_text(encoding="utf-8"))
                raw_b = str(cfg.get("baseUrl") or "").strip().rstrip("/")
                if raw_b:
                    base = raw_b[:-3].rstrip("/") if raw_b.lower().endswith("/v1") else raw_b
                if cfg.get("model"):
                    model = str(cfg["model"]).strip()
            except Exception:
                pass
        return base, model

    def _probe_strata(self, blk: dict[str, Any]) -> dict[str, Any]:
        base, cfg_model = self._load_strata_base()
        ok_h, health, ms_h, err_h = _http_json(f"{base}/health", timeout=1.0)
        if ok_h:
            ok_s, slots, ms_s, _ = _http_json(f"{base}/slots", timeout=1.0)
        else:
            ok_s, slots, ms_s = False, None, ms_h
        online = ok_h or ok_s
        busy = isinstance(slots, list) and any(bool(s.get("is_processing")) for s in slots)
        slots_n = len(slots) if isinstance(slots, list) else 0
        model_name = (health.get("model") if isinstance(health, dict) else None) or cfg_model
        max_ctx = int((health.get("max_context") if isinstance(health, dict) else 0) or 262144)

        if not online:
            state = "down"
            detail = f"離線 ({err_h or '無法連線'})"
        elif blk.get("active") and blk["active"].get("kind") == "dsh":
            state = "warn"
            detail = f"保留時段避讓中 ({blk['active']['range']}) · {model_name}"
        elif busy:
            state = "warn"
            detail = f"本地 GPU 推理中 (/slots 忙碌) · {model_name}"
        else:
            state = "ok"
            detail = f"待命可用 (0 雲端額度 · {slots_n or 1} slot · {max_ctx // 1024}K ctx)"

        return {
            "id": "strata",
            "name": "區網 Local LLM (本地 GPU)",
            "endpoint": f"{base}/v1",
            "state": state,
            "latencyMs": ms_h if ok_h else ms_s,
            "model": model_name,
            "busy": busy,
            "detail": detail,
        }

    def _probe_cdp(self) -> dict[str, Any]:
        from paths_config import get_cdp_url
        cdp_base = get_cdp_url(self.data_dir)
        ok, ver, ms, err = _http_json(f"{cdp_base}/json/version", timeout=1.2)
        tabs_n = 0
        if ok:
            ok_t, tabs, _, _ = _http_json(f"{cdp_base}/json/list", timeout=1.2)
            if ok_t and isinstance(tabs, list):
                tabs_n = sum(1 for t in tabs if t.get("type") == "page")
        browser = ver.get("Browser", "Chrome") if isinstance(ver, dict) else "Chrome"
        return {
            "id": "cdp",
            "name": "本機 Chrome CDP",
            "endpoint": cdp_base,
            "state": "ok" if ok else "idle",
            "latencyMs": ms,
            "detail": f"已就緒 · {tabs_n} 個分頁 ({browser})" if ok else "未啟動（需要時雙擊 start_cdp_chrome.bat）",
            "error": "" if ok else err,
        }

    def _probe_dsh_bridge(self) -> dict[str, Any]:
        prof = self._get_profile()
        bridge_url = str(prof.get("dshBridgeUrl") or "").strip().rstrip("/")
        bridge_name = str(prof.get("dshBridgeName") or "跨機橋接服務（選配）")
        if not bridge_url:
            return {
                "id": "dsh_bridge",
                "name": bridge_name,
                "endpoint": "未設定",
                "state": "idle",
                "latencyMs": 0,
                "detail": "選配服務未設定（如需啟用請於 data/profile.json 填入 dshBridgeUrl）",
            }
        ok, body, ms, err = _http_json(f"{bridge_url}/healthz", timeout=1.0)
        return {
            "id": "dsh_bridge",
            "name": bridge_name,
            "endpoint": bridge_url,
            "state": "ok" if ok else "idle",
            "latencyMs": ms,
            "detail": f"橋接服務在線 ({ms}ms)" if ok else f"未回應（{err or '未使用'}）",
        }

    def _probe_agy_mcp(self) -> dict[str, Any]:
        from paths_config import MCP_DIR
        gemini_md = self.workspace_root / "GEMINI.md"
        mcp_dir = MCP_DIR
        mcp_names = sorted(p.name for p in mcp_dir.iterdir() if p.is_dir()) if mcp_dir.is_dir() else []
        has_rule = gemini_md.is_file()
        ok = bool(mcp_names) or has_rule
        return {
            "id": "agy_mcp",
            "name": "AGY CLI & MCP 規則",
            "endpoint": f"stdio · {len(mcp_names)} MCP",
            "state": "ok" if ok else "idle",
            "latencyMs": 0,
            "detail": (
                f"已掛載 {len(mcp_names)} 個 MCP ({', '.join(mcp_names) or '無'}) · GEMINI.md={'已就緒' if has_rule else '未設定'}"
            ),
        }

    def _probe_webui(self) -> dict[str, Any]:
        from paths_config import get_webui_url
        uptime_s = int(max(0, time.time() - self.started_at))
        hrs, rem = divmod(uptime_s, 3600)
        mins = rem // 60
        up_str = f"{hrs}h {mins}m" if hrs else f"{mins}m"
        return {
            "id": "webui",
            "name": "AGY WebUI 中樞",
            "endpoint": get_webui_url(),
            "state": "ok",
            "latencyMs": 1,
            "detail": f"運行中 · 已開機 {up_str} · 純 Python 3.12 stdlib",
        }

    # ---------------------------------------------------------
    # Process Guard & Storage Check
    # ---------------------------------------------------------
    def _inspect_processes(self) -> dict[str, Any]:
        procs: list[dict[str, Any]] = []
        warnings: list[str] = []
        prof = load_profile(self.data_dir)
        extra_watch: list[tuple[str, str]] = []
        raw_watch = prof.get("opsWatchProcesses")
        if isinstance(raw_watch, list):
            for entry in raw_watch[:16]:
                if isinstance(entry, str) and entry.strip():
                    tok = entry.strip().lower()
                    extra_watch.append((tok, entry.strip()))
                elif isinstance(entry, dict):
                    tok = str(entry.get("match") or "").strip().lower()
                    lbl = str(entry.get("role") or entry.get("label") or tok).strip()
                    if tok:
                        extra_watch.append((tok, lbl))

        if os.name == "nt":
            ps_cmd = (
                "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'python' } "
                "| Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress"
            )
            try:
                res = subprocess.run(
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=4.0,
                    env=build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
                    **_popen_kwargs(),
                )
                raw = (res.stdout or "").strip()
                if raw:
                    parsed = json.loads(raw)
                    items = parsed if isinstance(parsed, list) else [parsed]
                    for it in items:
                        cmd = str(it.get("CommandLine") or "")
                        pid = int(it.get("ProcessId") or 0)
                        role = ""
                        low = cmd.lower()
                        if "agy_webui\\server.py" in low or "agy_webui/server.py" in low:
                            role = "AGY WebUI server.py"
                        else:
                            for match_tok, match_role in extra_watch:
                                if match_tok in low:
                                    role = match_role
                                    break
                        if not role:
                            continue
                        procs.append({"pid": pid, "role": role, "cmd": _mask_secret_cmdline(cmd)[:140]})
            except Exception as exc:
                warnings.append(f"行程檢查略過：{exc}")

        server_cnt = sum(1 for p in procs if p["role"] == "AGY WebUI server.py")
        if server_cnt > 1:
            warnings.append(f"偵測到 {server_cnt} 個 server.py 行程")

        return {"processes": procs, "warnings": warnings}

    def _inspect_storage(self) -> list[dict[str, Any]]:
        targets: list[tuple[str, Path, int, str]] = [
            ("auto_approve_log.jsonl", self.data_dir / "auto_approve_log.jsonl", 1024 * 1024, "工具授權日誌（>1MB 巡檢會自動輪轉歸檔）"),
            ("MEMORY.md", self.data_dir / "memory" / "MEMORY.md", 12 * 1024, "記憶索引（注入新對話固定開銷）"),
            ("data/uploads", self.data_dir / "uploads", 2 * 1024 * 1024 * 1024, "對話上傳圖片與附件（已啟用 SHA-256 內容去重）"),
            ("data/reports", self.data_dir / "reports", 10 * 1024 * 1024, "每日報告與巡檢報告"),
            (".venv", self.workspace_root / ".venv", 50 * 1024 * 1024, "備用虛擬環境（主力純 stdlib 未依賴，可依需手動清理）"),
        ]
        prof = load_profile(self.data_dir)
        extra_paths = prof.get("opsWatchPaths")
        if isinstance(extra_paths, list):
            for entry in extra_paths[:12]:
                if not isinstance(entry, dict):
                    continue
                raw_p = str(entry.get("path") or "").strip()
                if not raw_p:
                    continue
                p_obj = Path(raw_p)
                if not p_obj.is_absolute():
                    p_obj = (self.workspace_root / p_obj).resolve()
                label = str(entry.get("label") or p_obj.name).strip()[:48]
                try:
                    warn_bytes = max(1024, int(float(entry.get("warnMb") or 20) * 1024 * 1024))
                except (TypeError, ValueError):
                    warn_bytes = 20 * 1024 * 1024
                note = str(entry.get("note") or "自訂監控路徑").strip()[:120]
                targets.append((label, p_obj, warn_bytes, note))
        rows: list[dict[str, Any]] = []
        for label, path, warn_bytes, note in targets:
            exists = path.exists()
            cnt, sz = _dir_stats(path) if exists else (0, 0)
            status = "ok"
            if not exists:
                status = "missing"
            elif sz > warn_bytes:
                status = "warn"
            rows.append(
                {
                    "label": label,
                    "path": _mask_secret_cmdline(str(path)),
                    "exists": exists,
                    "files": cnt,
                    "bytes": sz,
                    "humanSize": _fmt_bytes(sz) if exists else "不存在",
                    "warnThreshold": _fmt_bytes(warn_bytes),
                    "status": status,
                    "note": note,
                }
            )
        return rows

    # ---------------------------------------------------------
    # Token-Saving Insights
    # ---------------------------------------------------------
    def _build_token_savings(self, timeline: dict[str, Any]) -> dict[str, Any]:
        quota_snap = None
        if self.telemetry is not None:
            try:
                quota_snap = self.telemetry.get_quota(force=False)
            except Exception:
                quota_snap = None

        an = None
        if self.analytics is not None:
            try:
                an = self.analytics.get_analytics(range_key="7d", quota_snapshot=quota_snap)
            except Exception:
                an = None

        kpi = (an or {}).get("kpi") or {}
        pools = (an or {}).get("quotaPools") or []
        cloud_uncached = int(kpi.get("uncachedInput") or 0)
        cloud_out = int(kpi.get("outputTokens") or 0)
        cloud_effective = cloud_uncached + cloud_out
        local_total = int(kpi.get("localTotalTokens") or 0)
        local_steps = int(kpi.get("localSteps") or 0)
        cache_hit = float(kpi.get("cacheHitPct") or 0.0)
        total_eff = cloud_effective + local_total
        local_share_pct = round((local_total / total_eff) * 100, 1) if total_eff > 0 else 0.0

        tips: list[str] = []
        for p in pools:
            wk = p.get("remainingPct") if p.get("remainingPct") is not None else p.get("weeklyPct")
            pname = p.get("title") or p.get("label") or "雲端池"
            if isinstance(wk, (int, float)) and wk < 45:
                tips.append(
                    f"⚠️ {pname} 週額度剩 {wk:.1f}%：建議優先讓大檔探索／摘要／翻譯走本地模型（0 額度），長對話達 15–20 輪即 /compact。"
                )
            bl = p.get("baseline") or {}
            if bl.get("status") == "shrink_alert":
                tips.append(
                    f"🚨 {pname} 疑似額度縮水：本週每 1% 加權 ≈ {bl.get('currentPer1PctWeighted', 0):,}，比基準 ({bl.get('baselinePer1PctWeighted', 0):,}) 少了 {abs(bl.get('deltaPct', 0)):.1f}%！"
                )
            elif bl.get("status") == "early_watch":
                tips.append(
                    f"👀 {pname} 額度早期觀察中：目前每 1% 加權 ≈ {bl.get('currentPer1PctWeighted', 0):,}（較改版前基準 {bl.get('baselinePer1PctWeighted', 0):,} 偏低 {abs(bl.get('deltaPct', 0)):.1f}%，待本週用滿 8%+ 後確認）。"
                )
        if timeline.get("conflicts"):
            tips.append(
                f"🚨 發現 {len(timeline['conflicts'])} 條排程與「礎」禁飛窗重疊，建議在「排程與早報」調整執行時間避開 本地 GPU 搶佔。"
            )
        if timeline.get("enabledCount", 0) > 0:
            zc = timeline.get("zeroQuotaCount", 0)
            ec = timeline.get("enabledCount", 0)
            tips.append(f"🏠 目前 {ec} 條啟用排程中，已有 {zc} 條採用本地 0 雲端額度方案（含早報／AutoDream／Strata 札記／系統巡檢）。")
        if cache_hit >= 85:
            tips.append(f"✅ 近 7 天快取命中率達 {cache_hit:.1f}%，保持單對話專注、不頻繁切模型可延續高快取紅利。")
        else:
            tips.append(f"💡 近 7 天快取命中率 {cache_hit:.1f}%，可減少同對話反覆切換模型或過長的系統注入。")

        return {
            "range": "7d",
            "cacheHitPct": cache_hit,
            "cloudEffectiveTokens": cloud_effective,
            "cloudCacheRead": int(kpi.get("cacheRead") or 0),
            "localTotalTokens": local_total,
            "localSteps": local_steps,
            "localSharePct": local_share_pct,
            "quotaPools": pools,
            "tips": tips,
        }

    # ---------------------------------------------------------
    # Public APIs
    # ---------------------------------------------------------
    def list_audit_reports(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        if not self.reports_dir.is_dir():
            return rows
        for p in sorted(self.reports_dir.glob("ops_audit_*.md"), key=lambda x: x.stat().st_mtime, reverse=True)[:20]:
            st = p.stat()
            rows.append(
                {
                    "file": p.name,
                    "size": st.st_size,
                    "humanSize": _fmt_bytes(st.st_size),
                    "modifiedAt": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime)),
                }
            )
        return rows

    def get_overview(self, force: bool = False) -> dict[str, Any]:
        now_ts = time.monotonic()
        cached = getattr(self, "_overview_cache", None)
        if not force and cached is not None and (now_ts - cached[0]) < 8.0:
            return cached[1]
        now = dt.datetime.now()
        blk = self._blackout_status(now)

        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
            f_strata = ex.submit(self._probe_strata, blk)
            f_cdp = ex.submit(self._probe_cdp)
            f_dsh = ex.submit(self._probe_dsh_bridge)
            f_mcp = ex.submit(self._probe_agy_mcp)
            f_proc = ex.submit(self._inspect_processes)

            nodes = [
                self._probe_webui(),
                f_strata.result(),
                f_cdp.result(),
                f_dsh.result(),
                f_mcp.result(),
            ]
            proc_info = f_proc.result()

        timeline = self._analyze_timeline(now)
        storage = self._inspect_storage()
        savings = self._build_token_savings(timeline)
        reports = self.list_audit_reports()

        issues: list[str] = []
        for n in nodes:
            if n["state"] == "down":
                issues.append(f"{n['name']} 離線：{n['detail']}")
            elif n["state"] == "warn" and n["id"] != "strata":
                issues.append(f"{n['name']} 注意：{n['detail']}")
        for c in timeline["conflicts"]:
            issues.append(f"排程撞車：{c['name']} ({c['time']}) {c['conflict']}")
        for w in proc_info["warnings"]:
            issues.append(f"行程警告：{w}")
        for s in storage:
            if s["status"] == "warn":
                issues.append(f"檔案偏大：{s['label']} 目前 {s['humanSize']}（門檻 {s['warnThreshold']}）")

        overall = "ok" if not issues else ("warn" if not any(n["state"] == "down" for n in nodes) else "degraded")

        result = {
            "ok": True,
            "generatedAt": now.strftime("%Y-%m-%d %H:%M:%S"),
            "overall": overall,
            "issues": issues,
            "blackout": blk,
            "nodes": nodes,
            "timeline": timeline,
            "processes": proc_info,
            "storage": storage,
            "savings": savings,
            "recentAudits": reports,
        }
        self._overview_cache = (time.monotonic(), result)
        return result

    def run_audit(self, trigger: str = "manual", auto_rotate: bool = True) -> dict[str, Any]:
        """Execute a 0-cloud-token, 0-GPU deterministic health check & safe maintenance."""
        ov = self.get_overview()
        actions: list[str] = []

        if auto_rotate:
            # 1. Safely rotate auto_approve_log.jsonl if > 1 MB (keep last 200 entries)
            with self._rotate_lock:
                aal = self.data_dir / "auto_approve_log.jsonl"
                if aal.is_file() and aal.stat().st_size > 1024 * 1024:
                    try:
                        self.archive_dir.mkdir(parents=True, exist_ok=True)
                        ts = time.strftime("%Y%m%d_%H%M")
                        arch = self.archive_dir / f"auto_approve_log_{ts}.jsonl"
                        lines = aal.read_text(encoding="utf-8", errors="replace").splitlines()
                        atomic_write_text(arch, "\n".join(lines) + "\n")
                        tail = lines[-200:]
                        atomic_write_text(aal, "\n".join(tail) + "\n")
                        actions.append(f"已輪轉歸檔 auto_approve_log.jsonl（原 {len(lines)} 行 → 保留最近 {len(tail)} 行，備份於 archive/{arch.name}）")
                    except Exception as exc:
                        actions.append(f"輪轉 auto_approve_log.jsonl 略過：{exc}")

            # 2. Clean stale .tmp leftovers only inside agy_webui/data (older than 1h)
            cleaned_tmp = 0
            cutoff = time.time() - 3600
            try:
                for tmp_f in self.data_dir.glob("*.tmp"):
                    if tmp_f.is_file() and tmp_f.stat().st_mtime < cutoff:
                        tmp_f.unlink()
                        cleaned_tmp += 1
            except Exception:
                pass
            if cleaned_tmp:
                actions.append(f"已清理 {cleaned_tmp} 個過期暫存 .tmp 檔")

        now_str = ov["generatedAt"]
        ts_tag = time.strftime("%Y-%m-%d_%H%M")
        report_file = f"ops_audit_{ts_tag}.md"

        md_lines = [
            f"# 🔧 系統健康巡檢報告（{now_str} · 0 雲端 Token）",
            "",
            f"- **觸發方式**：`{trigger}` ｜ **整體狀態**：`{ov['overall'].upper()}`",
            f"- **發現提醒**：{len(ov['issues'])} 項 ｜ **自動維護動作**：{len(actions)} 項",
            "",
            "## 1. 五大環境節點即時狀態",
            "| 節點 | 狀態 | 延遲 | 端點 | 摘要 |",
            "|---|---|---:|---|---|",
        ]
        icon_map = {"ok": "✅ 正常", "warn": "⚠️ 注意", "down": "❌ 離線", "idle": "⏸️ 待命"}
        for n in ov["nodes"]:
            md_lines.append(
                f"| **{n['name']}** | {icon_map.get(n['state'], n['state'])} | {n.get('latencyMs', 0)} ms | `{n['endpoint']}` | {n['detail']} |"
            )

        md_lines.extend(
            [
                "",
                "## 2. 排程 × 避讓時段檢查",
                f"- 啟用排程：{ov['timeline']['enabledCount']} 條（其中 **{ov['timeline']['zeroQuotaCount']} 條為 0 雲端額度**）",
                f"- 禁飛窗衝突：**{len(ov['timeline']['conflicts'])}** 條",
            ]
        )
        for c in ov["timeline"]["conflicts"]:
            md_lines.append(f"  - ⚠️ `{c['time']}` {c['name']}：{c['conflict']}")

        md_lines.extend(
            [
                "",
                "## 3. 儲存空間與檔案體積",
                "| 項目 | 大小 | 檔案數 | 狀態 | 說明 |",
                "|---|---:|---:|---|---|",
            ]
        )
        for s in ov["storage"]:
            st_lbl = "✅" if s["status"] == "ok" else ("⚠️ 偏大" if s["status"] == "warn" else "—")
            md_lines.append(f"| `{s['label']}` | {s['humanSize']} | {s['files']} | {st_lbl} | {s['note']} |")

        md_lines.extend(["", "## 4. 偷啃節流觀察（近 7 天）"])
        sav = ov["savings"]
        md_lines.append(
            f"- 快取命中率：**{sav['cacheHitPct']}%** ｜ 本地模型 0 額度扛量：**{sav['localTotalTokens']:,} tokens**（{sav['localSteps']} 步，佔有效吞吐 {sav['localSharePct']}%）"
        )
        for tip in sav.get("tips") or []:
            md_lines.append(f"- {tip}")

        if ov["issues"]:
            md_lines.extend(["", "## 5. 待關注項目"])
            for iss in ov["issues"]:
                md_lines.append(f"- ⚠️ {iss}")

        if actions:
            md_lines.extend(["", "## 6. 本次自動維護動作"])
            for act in actions:
                md_lines.append(f"- 🔧 {act}")

        (self.reports_dir / report_file).write_text("\n".join(md_lines) + "\n", encoding="utf-8")
        ov["recentAudits"] = self.list_audit_reports()
        self._broadcast("ops_audit_done", {"file": report_file, "overall": ov["overall"], "issuesCount": len(ov["issues"])})
        return {
            "ok": True,
            "file": report_file,
            "overall": ov["overall"],
            "issuesCount": len(ov["issues"]),
            "actions": actions,
            "status": f"0-Token 巡檢完成（{ov['overall'].upper()} · {len(ov['issues'])} 提醒）→ {report_file}",
            "overview": ov,
        }
