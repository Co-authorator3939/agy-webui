"""Claude Code / Pi grade local agent harness primitives for AGY WebUI.

Strictly scoped to the Local OpenAI-compatible engine (`openai_client.py`) so it
never interferes with the cloud AGY CLI track.

Provides 6 core harness capabilities:
1. Spill-to-Disk (`spill_large_output`): auto-saves huge tool outputs to temp files
   and returns head+tail preview + file path + line count instead of silent truncation.
2. Read-Before-Edit & Stale Check (`SessionFileTracker`): tracks read file mtime/size
   per session to prevent blind edits or overwriting concurrent external edits.
3. PreToolUse Safety Guard (`check_command_safety`) & PostToolUse Hooks
   (`run_post_edit_hook`): blocks catastrophic shell commands and auto-runs
   `py_compile` / JSON syntax checks right after edits.
4. Lightweight Task State Machine (`normalize_todos`, `format_todo_board`):
   structured pending/in_progress/completed checklist persisted per session.
5. Hierarchical Scoped Rules (`discover_scoped_rules`): lazily injects folder-local
   `LOCAL_RULES.md` / `AGENTS.md` / `CLAUDE.md` once per session when entering a dir.
6. Unified Local Model Profile (`resolve_local_model_profile`): adapts sampling,
   window sizes, and vision batch limits across heterogeneous local models
   (Qwen4-1M, Qwen3.8-FN-256K, future 27B/DeepSeek/Gemma, etc.).
"""

from __future__ import annotations

import json
import os
import py_compile
import re
import secrets
import threading
import urllib.parse
import time
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# 1. Unified Local Model Profile (heterogeneous local model compatibility)
# ---------------------------------------------------------------------------

def resolve_local_model_profile(model_name: str, max_ctx: int = 262144) -> dict[str, Any]:
    """Return capability & sampling profile for any local OpenAI-compatible model."""
    ml = (model_name or "").strip().lower()
    is_qwen4 = "qwen4" in ml
    is_qwen3 = ("qwen3" in ml or "qwen-3" in ml) and not is_qwen4
    is_1m = max_ctx >= 500_000 or is_qwen4

    if is_1m:
        round_image_limit = 20
        window_hard_max = 240
        window_stride = 60
    elif max_ctx >= 200_000:
        round_image_limit = 8
        window_hard_max = 120
        window_stride = 40
    else:
        round_image_limit = 4
        window_hard_max = 80
        window_stride = 24

    return {
        "family": "qwen4" if is_qwen4 else ("qwen3" if is_qwen3 else "generic"),
        "isQwen4": is_qwen4,
        "is1M": is_1m,
        "roundImageLimit": round_image_limit,
        "windowHardMax": window_hard_max,
        "windowStride": window_stride,
        "spillThresholdChars": 9000 if is_1m else 6000,
    }


# ---------------------------------------------------------------------------
# 2. Spill-to-Disk (Large Tool Output Externalization)
# ---------------------------------------------------------------------------

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9_-]+")


def spill_large_output(
    spill_root: Path,
    session_id: str,
    tool_name: str,
    text: str,
    *,
    threshold: int = 6000,
    preview_head: int = 2200,
    preview_tail: int = 1200,
) -> tuple[str, Path | None]:
    """If `text` exceeds `threshold`, persist full text to disk and return a rich pointer."""
    if not text or len(text) <= threshold:
        return text, None

    safe_sid = _SAFE_NAME_RE.sub("_", (session_id or "default")).strip("_")[:48] or "default"
    safe_tool = _SAFE_NAME_RE.sub("_", (tool_name or "tool")).strip("_")[:32] or "tool"
    root_resolved = spill_root.resolve()
    target_dir = (root_resolved / safe_sid).resolve()
    try:
        if not target_dir.is_relative_to(root_resolved):
            raise OSError("spill target_dir escapes spill_root")
        target_dir.mkdir(parents=True, exist_ok=True)
        fname = f"{int(time.time() * 1000)}_{safe_tool}.txt"
        out_path = (target_dir / fname).resolve()
        if not out_path.is_relative_to(root_resolved):
            raise OSError("spill out_path escapes spill_root")
        out_path.write_text(text, encoding="utf-8", errors="replace")
    except OSError:
        # Fallback to clean head+tail truncation if disk write fails
        omitted = len(text) - preview_head - preview_tail
        fallback = (
            text[:preview_head]
            + f"\n\n... [中間省略約 {max(0, omitted):,} 字] ...\n\n"
            + text[-preview_tail:]
        )
        return fallback, None

    total_lines = text.count("\n") + 1
    total_chars = len(text)
    head_part = text[:preview_head].rstrip()
    tail_part = text[-preview_tail:].lstrip() if preview_tail > 0 else ""
    rel_path = str(out_path).replace("\\", "/")
    pointer = (
        f"{head_part}\n\n"
        f"── [Spill-to-Disk 完整輸出已落盤] ──\n"
        f"• 完整長度：{total_chars:,} 字 / {total_lines:,} 行\n"
        f"• 暫存檔案：{rel_path}\n"
        f"• 提示：如需檢視中間省略內容，請用 `read_file(path=\"{rel_path}\", start_line=..., end_line=...)` 或 `search_files` 精準查詢。\n"
        f"── [尾段預覽] ──\n"
        f"{tail_part}"
    )
    return pointer, out_path


# ---------------------------------------------------------------------------
# 3. Read-Before-Edit & External Modification Stale Check
# ---------------------------------------------------------------------------

class SessionFileTracker:
    """Tracks per-session file reads (mtime_ns, size) to guard against blind/stale edits."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # session_id -> { resolved_path_str: (mtime_ns, size) }
        self._reads: dict[str, dict[str, tuple[int, int]]] = {}
        # session_id -> set of already-injected scoped rule file paths
        self._rules_loaded: dict[str, set[str]] = {}

    @staticmethod
    def _norm(path: Path) -> str:
        try:
            return str(path.resolve()).lower()
        except OSError:
            return str(path).lower()

    def record_read(self, session_id: str, path: Path) -> None:
        if not session_id:
            return
        try:
            st = path.stat()
            stamp = (st.st_mtime_ns, st.st_size)
        except OSError:
            return
        key = self._norm(path)
        with self._lock:
            self._reads.setdefault(session_id, {})[key] = stamp

    def record_write(self, session_id: str, path: Path) -> None:
        """Refresh recorded stat after our own successful write/edit."""
        self.record_read(session_id, path)

    def check_before_edit(self, session_id: str, path: Path, *, allow_new: bool = False) -> tuple[bool, str]:
        """Verify file was read in this session and not externally modified since."""
        if not path.exists():
            if allow_new:
                return True, ""
            return False, f"檔案不存在：{path}"
        if not session_id:
            return True, ""
        key = self._norm(path)
        with self._lock:
            prev = (self._reads.get(session_id) or {}).get(key)
        if prev is None:
            return (
                False,
                f"[安全防撞 Read-Before-Edit] 編輯既有檔案前，請先呼叫 `read_file` 讀取 `{path}` 的最新內容，避免憑記憶盲改或覆蓋既有程式碼。",
            )
        try:
            st = path.stat()
            cur = (st.st_mtime_ns, st.st_size)
        except OSError:
            return True, ""
        if cur != prev:
            return (
                False,
                f"[外部修改防撞 Stale Check] `{path}` 在你上次讀取後已被外部程式或使用者修改（檔案大小/時間已變動），請先重新 `read_file` 確認最新版再進行修改！",
            )
        return True, ""

    def clear_session(self, session_id: str) -> None:
        with self._lock:
            self._reads.pop(session_id, None)
            self._rules_loaded.pop(session_id, None)

    def mark_rule_loaded(self, session_id: str, rule_path: Path) -> bool:
        """Return True if this rule was NOT yet loaded for `session_id` (and mark it loaded)."""
        if not session_id:
            return False
        key = self._norm(rule_path)
        with self._lock:
            bucket = self._rules_loaded.setdefault(session_id, set())
            if key in bucket:
                return False
            bucket.add(key)
            return True


# ---------------------------------------------------------------------------
# 4. PreToolUse Safety Guard & PostToolUse Verification Hooks
# ---------------------------------------------------------------------------

try:
    from paths_config import DEFAULT_WEBUI_PORT as _DEFAULT_WEBUI_PORT
except Exception:
    _DEFAULT_WEBUI_PORT = 8765

_DANGEROUS_CMD_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(/|~|\*|[A-Za-z]:[/\\]?)\s*$"), "禁止遞迴強制刪除根目錄或磁碟"),
    (re.compile(r"(?i)\bRemove-Item\b[^\n]*-Recurse[^\n]*([A-Za-z]:\\[\"']?\s*$|\\Users\\[^\\]+[\"']?\s*$)"), "禁止遞迴刪除磁碟根目錄或家目錄"),
    (re.compile(r"(?i)\b(format\s+[a-z]:|diskpart\b|bcdedit\b|cipher\s+/w)\b"), "禁止執行磁碟格式化或系統分區破壞指令"),
    (re.compile(r"(?i)\b(shutdown|restart-computer|stop-computer)\b"), "禁止在本地 Agent 內自動關機或重啟主機"),
    (re.compile(r"(?i)\bgit\s+push\b[^\n]*(--force|-f)\b"), "禁止自動執行 `git push --force`，請先向使用者確認"),
    (re.compile(r"(?i)\bgit\s+reset\s+--hard\b"), "禁止自動執行 `git reset --hard`（可能遺失未提交修改），請先向使用者確認"),
    (re.compile(rf"(?i)(Stop-Process|taskkill|kill)[^\n]*(server\.py|ytdlp_webui|{int(_DEFAULT_WEBUI_PORT)})"), "禁止殺掉或重啟使用者執行中的 WebUI 服務"),
]


def check_command_safety(command: str) -> tuple[bool, str]:
    """PreToolUse guard for `run_command` to block catastrophic operations."""
    cmd = (command or "").strip()
    if not cmd:
        return False, "缺少 command 參數"
    for pat, reason in _DANGEROUS_CMD_PATTERNS:
        if pat.search(cmd):
            return False, f"[PreToolUse 安全護欄攔截] {reason}。若確實需要執行，請說明風險並由使用者親自執行。"
    return True, ""


def run_post_edit_hook(path: Path) -> str:
    """PostToolUse automatic syntax verification hook for Python & JSON files."""
    if not path.is_file():
        return ""
    suffix = path.suffix.lower()
    if suffix == ".py":
        try:
            py_compile.compile(str(path), doraise=True)
            return "\n[PostEdit Hook] ✅ `py_compile` 語法檢查通過"
        except py_compile.PyCompileError as exc:
            return f"\n[PostEdit Hook] ❌ `py_compile` 語法錯誤（請立刻修正）：{exc.msg}"
        except Exception as exc:
            return f"\n[PostEdit Hook] ⚠️ 語法檢查異常：{exc}"
    if suffix == ".json":
        try:
            json.loads(path.read_text(encoding="utf-8", errors="replace"))
            return "\n[PostEdit Hook] ✅ JSON 語法驗證通過"
        except Exception as exc:
            return f"\n[PostEdit Hook] ❌ JSON 語法錯誤（請立刻修正）：{exc}"
    return ""


# ---------------------------------------------------------------------------
# 5. Hierarchical Scoped Rules Discovery (AGENTS.md / LOCAL_RULES.md / CLAUDE.md)
# ---------------------------------------------------------------------------

_SCOPED_RULE_NAMES = ("LOCAL_RULES.md", "AGENTS.md", "CLAUDE.md")


def discover_scoped_rules(
    target_path: Path,
    workspace_root: Path,
    tracker: SessionFileTracker,
    session_id: str,
    *,
    max_chars_per_rule: int = 2000,
) -> str:
    """Lazily load folder-scoped rules between target_path and workspace_root (once per session)."""
    if not session_id:
        return ""
    try:
        ws = workspace_root.resolve()
        cur = target_path.resolve()
        if cur.is_file():
            cur = cur.parent
    except OSError:
        return ""

    # Only walk inside workspace_root (avoid walking arbitrary OS root dirs)
    try:
        cur.relative_to(ws)
    except ValueError:
        return ""

    chain: list[Path] = []
    node = cur
    for _ in range(8):
        chain.append(node)
        if node == ws or node.parent == node:
            break
        node = node.parent

    # Inject from closest subfolder upward; skip root GEMINI.md (already global)
    injected: list[str] = []
    for folder in reversed(chain):
        for fname in _SCOPED_RULE_NAMES:
            candidate = folder / fname
            if not candidate.is_file():
                continue
            if not tracker.mark_rule_loaded(session_id, candidate):
                continue
            try:
                raw = candidate.read_text(encoding="utf-8", errors="replace").strip()
            except OSError:
                continue
            if not raw:
                continue
            if len(raw) > max_chars_per_rule:
                raw = raw[:max_chars_per_rule] + "\n…(規則已截斷，可用 read_file 查閱全文)"
            rel = str(candidate.relative_to(ws)).replace("\\", "/")
            injected.append(f"### 📜 子目錄就近規則：{rel}\n{raw}")
    if not injected:
        return ""
    return "\n\n[Hierarchical Scoped Rules 自動載入]\n" + "\n\n".join(injected)


# ---------------------------------------------------------------------------
# 6. Lightweight Task State Machine (`todo_write`)
# ---------------------------------------------------------------------------

_VALID_TODO_STATUS = {"pending", "in_progress", "completed", "cancelled"}


def normalize_todos(raw_todos: Any) -> list[dict[str, str]]:
    """Validate & normalize todo list items."""
    if not isinstance(raw_todos, list):
        return []
    out: list[dict[str, str]] = []
    for idx, item in enumerate(raw_todos[:30], 1):
        if isinstance(item, str):
            text = item.strip()
            if text:
                out.append({"id": str(idx), "content": text[:200], "status": "pending"})
            continue
        if not isinstance(item, dict):
            continue
        content = str(item.get("content") or item.get("title") or "").strip()
        if not content:
            continue
        status = str(item.get("status") or "pending").strip().lower()
        if status not in _VALID_TODO_STATUS:
            status = "pending"
        tid = str(item.get("id") or idx).strip()[:24]
        out.append({"id": tid, "content": content[:200], "status": status})
    return out


def format_todo_board(todos: list[dict[str, str]], *, compact: bool = False) -> str:
    """Render structured todo list for tool reply or system context reminder."""
    if not todos:
        return "目前任務清單為空。"
    icons = {"pending": "⬜", "in_progress": "🔄", "completed": "✅", "cancelled": "✖️"}
    done_cnt = sum(1 for t in todos if t.get("status") == "completed")
    active_cnt = sum(1 for t in todos if t.get("status") == "in_progress")
    total_cnt = len(todos)
    lines = [f"📋 任務進度板（已完成 {done_cnt}/{total_cnt} · 進行中 {active_cnt}）："]
    for t in todos:
        st = str(t.get("status") or "pending")
        if compact and st == "cancelled":
            continue
        lines.append(f"- {icons.get(st, '⬜')} [{t.get('id')}] ({st}) {t.get('content')}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 7. Wall-Clock Awareness & Time-Budgeted Deep Work Verification
# ---------------------------------------------------------------------------

_TIME_BUDGET_RE = re.compile(
    r"(?:給[你妳]|花|跑|研究|深入|深挖|分析|探索|至少|限時|預算|用)\s*"
    r"(\d{1,3})\s*(分鐘|分|min|mins|minute|minutes|小時|hr|hrs|hour|hours)",
    re.IGNORECASE,
)


def parse_time_budget_seconds(user_text: str) -> int:
    """Detect explicit time budget from user prompt (clamped to 60s..3600s; 0 if none)."""
    txt = (user_text or "").strip()
    if not txt:
        return 0
    m = _TIME_BUDGET_RE.search(txt)
    if not m:
        return 0
    val = int(m.group(1))
    unit = m.group(2).lower()
    sec = val * 3600 if unit in ("小時", "hr", "hrs", "hour", "hours") else val * 60
    if sec < 60:
        return 0
    return min(sec, 3600)


def format_clock_receipt(
    elapsed_sec: float,
    round_idx: int,
    max_rounds: int,
    budget_sec: int = 0,
) -> str:
    """Append-only wall-clock receipt added to tool results (never mutates prefix KV-cache)."""
    now_hms = time.strftime("%H:%M:%S")
    el = int(max(0, round(elapsed_sec)))
    if budget_sec > 0:
        rem = max(0, budget_sec - el)
        pct = min(100.0, (el / max(1, budget_sec)) * 100.0)
        return (
            f"\n[⏱️ {now_hms} · 時間預算進度：已用 {el}s / 目標 {budget_sec}s（{pct:.0f}%，剩餘 {rem}s）"
            f" · 工具輪次 {round_idx + 1}/{max_rounds}]"
        )
    return f"\n[⏱️ {now_hms} · 本輪已耗時 {el}s · 工具輪次 {round_idx + 1}/{max_rounds}]"


def should_request_budget_review(
    *,
    elapsed_sec: float,
    budget_sec: int,
    review_count: int,
    round_idx: int,
    max_rounds: int,
    subagent_calls: int = 0,
    fetch_calls: int = 0,
    fact_check_done: bool = False,
) -> tuple[str, bool]:
    """If model tries to finish far below explicit time budget or before final fact-check,
    return ``(review_prompt, is_fact_check_pass)``.
    """
    if budget_sec <= 0:
        return "", False
    if round_idx >= max_rounds - 2:
        return "", False

    # Dynamic review cap scaled by explicit user budget (e.g. 20min => up to 6 reviews)
    max_reviews = 2 if budget_sec <= 300 else (4 if budget_sec <= 900 else 6)
    el = int(max(0, round(elapsed_sec)))
    rem = max(0, budget_sec - el)

    # Phase 1: Deepening pass when far below time budget (< 45% used and >= 90s left)
    if review_count < max_reviews and elapsed_sec < budget_sec * 0.45 and rem >= 90:
        extra_hints: list[str] = []
        if subagent_calls == 0 and budget_sec >= 300:
            extra_hints.append(
                "• 你尚未動用 `ask_subagent`！請至少拆分 2–4 個獨立面向（如①官方原文與架構規格、②發布日期/版本與關鍵數據時效、③效能實測與競品對比、④資安事故/爭議/反面評價）同時平行派發 `ask_subagent` 深挖，再彙整回來。"
            )
        if fetch_calls < 3:
            extra_hints.append(
                f"• 目前僅實際讀取 {fetch_calls} 篇一手網頁原文（`fetch_url`）。請優先精讀官方文件、GitHub README/Release、或關鍵深度報導原文，不要只靠搜尋摘要寫報告。"
            )
        hint_block = ("\n" + "\n".join(extra_hints)) if extra_hints else ""
        prompt = (
            f"[⏱️ 時間預算驗收提醒 #{review_count + 1}/{max_reviews}] "
            f"使用者給了 {budget_sec // 60} 分鐘深度研究預算，但目前只耗時 {el} 秒（尚餘約 {rem} 秒）。\n"
            "現在交卷還太早，請立刻補強深度：\n"
            "1. 還有哪些一手官方原文、架構細節、發布日期／時效性、實測基準或反面評價尚未徹底查證？\n"
            "2. 請用工具繼續深挖，不要只寫「三輪查證完畢可以收工」就草率結案。"
            f"{hint_block}"
        )
        return prompt, False

    # Phase 2: One mandatory "Strata Quick-Verify" grade cross-check pass before final delivery
    if not fact_check_done and budget_sec >= 300 and round_idx < max_rounds - 2:
        prompt = (
            "[🔎 交卷前事實核查（隨堂解惑級交叉驗收）]\n"
            "在輸出最終定稿前，請用「逐點挑刺」視角自我核查一遍：\n"
            "1. **關鍵時效與定位**：所有發布日、開源日、DAU/Token 數據都已標明「截至日期」，且明確寫出官方當前定位（GA / Preview / Beta）了嗎？\n"
            "2. **缺漏補搜**：有沒有剛剛漏掉、但對判斷至關重要的關鍵細節或反面證據？若有請立刻補查 1–2 次 `web_search` / `fetch_url`。\n"
            "3. **高密度定稿結構**：最終回覆請採用「核心結論（3–5 條）→ 關鍵事實與時效表 → 技術／架構深挖 → 爭議與反面評價 → 總評與建議」，"
            "行文精準俐落，不要寫流水帳或「報告到這裡可以收工」之類的收尾廢話。"
        )
        return prompt, True

    return "", False


# ---------------------------------------------------------------------------
# 8. Long-Horizon Goal State Machine (`goal_manage` — create/get/update)
# ---------------------------------------------------------------------------

_VALID_GOAL_STATUS = {"active", "paused", "completed", "blocked"}


def create_goal_state(
    objective: str,
    max_goal_rounds: int = 12,
    budget_minutes: float | None = None,
) -> dict[str, Any]:
    """Create a fresh persistent Goal state for a local Strata session."""
    obj = str(objective or "").strip()[:500]
    try:
        mr = max(1, min(40, int(max_goal_rounds or 12)))
    except (TypeError, ValueError):
        mr = 12
    b_sec = 0
    if budget_minutes is not None:
        try:
            b_sec = max(0, min(7200, int(round(float(budget_minutes) * 60))))
        except (TypeError, ValueError):
            b_sec = 0
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
    return {
        "id": f"goal_{secrets.token_hex(3)}",
        "revision": 1,
        "objective": obj,
        "status": "active",
        "max_goal_rounds": mr,
        "rounds_used": 0,
        "budget_sec": b_sec,
        "blocked_reason": "",
        "summary": "",
        "createdAt": now_iso,
        "updatedAt": now_iso,
    }


def update_goal_state(
    goal: dict[str, Any] | None,
    action: str,
    *,
    objective: str = "",
    max_goal_rounds: int | None = None,
    budget_minutes: float | None = None,
    blocked_reason: str = "",
    summary: str = "",
    expected_revision: int | None = None,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Apply a state transition (edit/pause/resume/complete/blocked/clear) to a session goal."""
    act = str(action or "").strip().lower()
    if act == "clear":
        return True, None, "已清除本對話的長期目標。"

    if not isinstance(goal, dict) or not goal.get("objective"):
        return False, goal, "目前沒有進行中的長期目標，請先使用 `goal_manage(action=\"create\", objective=\"...\")` 建立。"

    cur_rev = int(goal.get("revision") or 1)
    if expected_revision is not None:
        try:
            exp = int(expected_revision)
        except (TypeError, ValueError):
            exp = cur_rev
        if exp != cur_rev:
            return False, goal, f"目標版本號不符（目前 revision={cur_rev}，傳入 {exp}），請先 `get` 確認最新狀態。"

    updated = dict(goal)
    if objective and str(objective).strip():
        updated["objective"] = str(objective).strip()[:500]
    if max_goal_rounds is not None:
        try:
            updated["max_goal_rounds"] = max(1, min(40, int(max_goal_rounds)))
        except (TypeError, ValueError):
            pass
    if budget_minutes is not None:
        try:
            updated["budget_sec"] = max(0, min(7200, int(round(float(budget_minutes) * 60))))
        except (TypeError, ValueError):
            pass
    if summary and str(summary).strip():
        updated["summary"] = str(summary).strip()[:400]

    if act == "edit":
        pass
    elif act == "pause":
        updated["status"] = "paused"
    elif act == "resume":
        updated["status"] = "active"
        updated["blocked_reason"] = ""
    elif act == "complete":
        updated["status"] = "completed"
        updated["blocked_reason"] = ""
    elif act == "blocked":
        reason = str(blocked_reason or "").strip()[:300]
        if not reason:
            return False, goal, "標記為 `blocked` 必須填寫具體的 `blocked_reason` 說明卡點原因。"
        updated["status"] = "blocked"
        updated["blocked_reason"] = reason
    else:
        return False, goal, f"不支援的 goal_manage action：{act}"

    updated["revision"] = cur_rev + 1
    updated["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    return True, updated, ""


def format_goal_banner(goal: dict[str, Any] | None, *, compact: bool = False) -> str:
    """Format goal state for tool response or append-only user-turn reminder."""
    if not isinstance(goal, dict) or not goal.get("objective"):
        return "目前沒有設定長期目標。"
    st = str(goal.get("status") or "active")
    st_label = {
        "active": "🎯 進行中 (active)",
        "paused": "⏸️ 已暫停 (paused)",
        "completed": "✅ 已達成 (completed)",
        "blocked": "🚧 已阻塞 (blocked)",
    }.get(st, st)
    used = int(goal.get("rounds_used") or 0)
    mx = int(goal.get("max_goal_rounds") or 12)
    rev = int(goal.get("revision") or 1)
    gid = str(goal.get("id") or "goal")
    lines = [
        f"🎯 長期目標 [{gid} · rev {rev}] — {st_label}（推進輪次 {used}/{mx}）",
        f"• 目標：{goal.get('objective')}",
    ]
    if goal.get("summary"):
        lines.append(f"• 進度備註：{goal.get('summary')}")
    if st == "blocked" and goal.get("blocked_reason"):
        lines.append(f"• 阻塞原因：{goal.get('blocked_reason')}")
    if not compact and st == "active":
        lines.append("• 提醒：達成所有驗收標準後請呼叫 `goal_manage(action=\"complete\", summary=\"...\")` 正式結案。")
    return "\n".join(lines)


def should_continue_goal_loop(
    goal: dict[str, Any] | None,
    *,
    round_idx: int,
    max_rounds: int,
    goal_nudges_done: int,
) -> str:
    """If an active Goal has not been marked complete/paused/blocked, prompt agent to verify or keep going."""
    if not isinstance(goal, dict) or goal.get("status") != "active":
        return ""
    max_gr = max(1, int(goal.get("max_goal_rounds") or 12))
    used = int(goal.get("rounds_used") or 0)
    if used >= max_gr or goal_nudges_done >= min(max_gr, 6):
        return ""
    if round_idx >= max_rounds - 2:
        return ""
    return (
        f"[🎯 長期目標驗收檢查 #{goal_nudges_done + 1} · 推進 {used + 1}/{max_gr}]\n"
        f"目前仍有進行中的長期目標：{goal.get('objective')}\n"
        "在結束本輪之前，請立刻核對：\n"
        "1. 目標的所有核心項目與驗收標準是否都已實際完成並驗證？\n"
        "2. 若尚未完成，請繼續呼叫工具推進（可搭配 `todo_write` / `ask_subagent`）。\n"
        "3. 若已全部達成，請先呼叫 `goal_manage(action=\"complete\", summary=\"簡要成果\")` 正式結案，再輸出最終完整報告；\n"
        "4. 若遇到無法自行突破的外部限制，請呼叫 `goal_manage(action=\"blocked\", blocked_reason=\"具體原因\")` 說明卡點。"
    )


# ---------------------------------------------------------------------------
# 9. Verified Web Source Extraction (for clickable Source Pills in main chat)
# ---------------------------------------------------------------------------

_SEARCH_ITEM_RE = re.compile(
    r"^\s*\d+\.\s*\*\*(.+?)\*\*(?:\s*\[[^\]]*\])?\s*\n\s*URL:\s*(https?://\S+)",
    re.MULTILINE,
)
_FETCH_TITLE_RE = re.compile(r"^(?:標題|Title)\s*[:：]\s*(.+)$", re.MULTILINE | re.IGNORECASE)


def _extract_domain(url: str) -> str:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").strip().lower()
        if host.startswith("www."):
            host = host[4:]
        return host[:60]
    except Exception:
        return ""


def collect_web_sources_from_tool(
    sources_map: dict[str, dict[str, Any]],
    fn_name: str,
    parsed_args: dict[str, Any],
    out_text: str,
    ok_tool: bool = True,
) -> None:
    """Record verified URLs from `web_search` / `fetch_url` tool outputs into `sources_map`.

    URLs actually read via `fetch_url` are promoted with `fetched=True` so primary
    sources appear first in the UI source pills strip.
    """
    if not ok_tool or not isinstance(sources_map, dict):
        return
    txt = str(out_text or "")
    if fn_name == "web_search":
        for m in _SEARCH_ITEM_RE.finditer(txt):
            title = m.group(1).strip()[:120]
            url = m.group(2).strip().rstrip(".,;)>")
            if not url.startswith(("http://", "https://")):
                continue
            dom = _extract_domain(url)
            if url not in sources_map:
                sources_map[url] = {
                    "title": title or dom or url,
                    "url": url,
                    "domain": dom,
                    "fetched": False,
                }
            elif title and (not sources_map[url].get("title") or sources_map[url]["title"] == dom):
                sources_map[url]["title"] = title
    elif fn_name in ("fetch_url", "cdp_read_page"):
        url = str((parsed_args or {}).get("url") or "").strip()
        if not url.startswith(("http://", "https://")):
            return
        dom = _extract_domain(url)
        tm = _FETCH_TITLE_RE.search(txt[:800])
        title = (tm.group(1).strip()[:120] if tm else "")
        if url in sources_map:
            sources_map[url]["fetched"] = True
            if title and (not sources_map[url].get("title") or sources_map[url]["title"] == dom):
                sources_map[url]["title"] = title
        else:
            sources_map[url] = {
                "title": title or dom or url,
                "url": url,
                "domain": dom,
                "fetched": True,
            }


def finalize_web_sources(sources_map: dict[str, dict[str, Any]], limit: int = 16) -> list[dict[str, Any]]:
    """Return ordered list of verified web sources (fetched primary sources first)."""
    if not sources_map:
        return []
    fetched = [v for v in sources_map.values() if v.get("fetched")]
    searched = [v for v in sources_map.values() if not v.get("fetched")]
    ordered = fetched + searched
    return ordered[: max(1, int(limit or 16))]


# ---------------------------------------------------------------------------
# 10. Silent Background CDP Page Reader (`cdp_read_page`)
# ---------------------------------------------------------------------------

def _validate_public_http_url(url: str) -> tuple[bool, str]:
    """Validate that a URL is public http(s) and does not resolve to private/local IPs."""
    u = str(url or "").strip()
    parsed = urllib.parse.urlparse(u)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False, "僅支援公開的 http:// 或 https:// 網址"
    try:
        import web_search_free as wsf
        blocked, reason = wsf._is_private_or_local_host(parsed.hostname or "")
        if blocked:
            return False, f"安全封鎖：{reason}"
        return True, ""
    except Exception:
        host = (parsed.hostname or "").lower()
        if host in ("localhost", "127.0.0.1", "::1") or host.startswith(("10.", "192.168.", "172.", "169.254.")):
            return False, "安全封鎖：禁止讀取本機或內網位址"
        return True, ""


def cdp_read_page_silent(
    url: str,
    *,
    wait_s: float = 4.0,
    max_chars: int = 12000,
    cdp_url: str | None = None,
) -> tuple[bool, str]:
    """Read a JS-rendered public webpage via a silent background Chrome tab.

    Hard guardrails:
    - Blocks private/LAN/localhost URLs (SSRF protection) both before navigation and after redirects.
    - Requires an isolated CDP browser context (`Target.createBrowserContext`) so cookies are strictly isolated
      and disposed in `finally`; fails closed if isolated context creation fails (never falls back to main profile).
    """
    u = str(url or "").strip()
    ok_url, reason_url = _validate_public_http_url(u)
    if not ok_url:
        return False, reason_url

    wait_sec = max(1.0, min(15.0, float(wait_s or 4.0)))
    cap = max(1000, min(24000, int(max_chars or 12000)))
    try:
        import sys as _sys
        ws_root = str(Path(__file__).resolve().parent.parent)
        if ws_root not in _sys.path:
            _sys.path.insert(0, ws_root)
        from cdp_core.browser import BrowserClient
    except Exception as exc:
        return False, f"cdp_core 載入失敗（請改用 fetch_url）：{exc}"

    def _extract_after_wait(sess: Any) -> tuple[bool, str]:
        time.sleep(wait_sec)
        # Re-verify final window.location.href against SSRF validator before reading page content
        href_res = sess.call(
            "Runtime.evaluate",
            {"expression": "String(window.location.href || '')", "returnByValue": True},
        )
        final_href = str((href_res.get("result") or {}).get("value") or u).strip()
        ok_final, reason_final = _validate_public_http_url(final_href)
        if not ok_final:
            return False, f"重導向後目標被安全規則阻擋（{final_href}）：{reason_final}"

        js_expr = (
            "(() => {"
            "  const title = (document.title || '').trim();"
            "  const href = location.href || '';"
            "  const body = (document.body && document.body.innerText) ? document.body.innerText : '';"
            "  return { title, href, text: body };"
            "})()"
        )
        res = sess.call("Runtime.evaluate", {"expression": js_expr, "returnByValue": True})
        val = (res.get("result") or {}).get("value") or {}
        title = str(val.get("title") or "").strip()
        href = str(val.get("href") or final_href or u).strip()
        ok_href2, reason_href2 = _validate_public_http_url(href)
        if not ok_href2:
            return False, f"重導向後目標被安全規則阻擋（{href}）：{reason_href2}"
        raw_txt = str(val.get("text") or "")
        # Collapse excessive blank lines while keeping table/list readability
        cleaned = re.sub(r"\n{3,}", "\n\n", raw_txt.replace("\r\n", "\n")).strip()
        if not cleaned:
            return False, f"背景分頁載入完成但正文為空（可能需要登入或反爬驗證）：{href}"
        truncated_note = ""
        if len(cleaned) > cap:
            cleaned = cleaned[:cap]
            truncated_note = f"\n\n[…已截斷至 {cap} 字元；原頁共 {len(raw_txt)} 字元]"
        header = f"標題: {title or _extract_domain(href)}\nURL: {href}\n方式: CDP 靜默背景渲染（wait {wait_sec:.1f}s）\n\n"
        return True, header + cleaned + truncated_note

    try:
        from paths_config import get_cdp_url
        resolved_cdp = (cdp_url or "").strip() or get_cdp_url()
        bc = BrowserClient(resolved_cdp)
        # Prefer isolated incognito browser context via Target.createBrowserContext for cookie isolation
        bsess = bc.get_browser_session()
        browser_ctx_id: str | None = None
        iso_target_id: str | None = None
        iso_tab: dict[str, Any] | None = None
        if bsess is not None:
            try:
                ctx_res = bsess.call("Target.createBrowserContext", {"disposeOnDetach": True}, timeout=5.0)
                browser_ctx_id = str((ctx_res or {}).get("browserContextId") or "") or None
                if browser_ctx_id:
                    t_res = bsess.call(
                        "Target.createTarget",
                        {"url": u, "background": True, "browserContextId": browser_ctx_id},
                        timeout=10.0,
                    )
                    iso_target_id = str((t_res or {}).get("targetId") or "") or None
                    if iso_target_id:
                        for _ in range(10):
                            for t in bc.list_tabs():
                                if t.get("id") == iso_target_id:
                                    iso_tab = t
                                    break
                            if iso_tab is not None:
                                break
                            time.sleep(0.15)
            except Exception:
                iso_tab = None

        if iso_tab is not None:
            try:
                sess = bc.get_session(iso_tab)
                return _extract_after_wait(sess)
            finally:
                if iso_target_id:
                    try:
                        bc.close_child_tabs(iso_target_id)
                    except Exception:
                        pass
                    try:
                        bc.drop_tab_sessions(iso_target_id)
                    except Exception:
                        pass
                    try:
                        bsess.call("Target.closeTarget", {"targetId": iso_target_id}, timeout=5.0)
                    except Exception:
                        pass
                if browser_ctx_id:
                    try:
                        bsess.call("Target.disposeBrowserContext", {"browserContextId": browser_ctx_id}, timeout=5.0)
                    except Exception:
                        pass
        else:
            # Fail-closed: clean up any partial isolated context and never fall back to main Chrome profile cookies
            if iso_target_id and bsess is not None:
                try:
                    bsess.call("Target.closeTarget", {"targetId": iso_target_id}, timeout=5.0)
                except Exception:
                    pass
            if browser_ctx_id and bsess is not None:
                try:
                    bsess.call("Target.disposeBrowserContext", {"browserContextId": browser_ctx_id}, timeout=5.0)
                except Exception:
                    pass
            return (
                False,
                "安全沙盒阻擋：無法建立隔離的無痕 CDP BrowserContext，已拒絕回退至主瀏覽器分頁（請確認 Chrome CDP 支援 Target.createBrowserContext 或改用 fetch_url）。",
            )
    except Exception as exc:
        return False, f"CDP 靜默讀頁失敗（請確認本機 Chrome CDP 已開或改用 fetch_url）：{exc}"


def cdp_verify_canvas_html(
    file_path: Path,
    *,
    wait_s: float = 1.4,
    cdp_url: str | None = None,
) -> tuple[bool, Path | None, list[str], str]:
    """Silently render a local sandboxed .html/.svg Canvas in a background Chrome tab,
    capture a 1280x800 PNG screenshot + JS console/runtime errors + blank-screen check.
    Never steals focus or touches existing user tabs; degrades gracefully if CDP is offline.
    """
    target = Path(file_path).resolve()
    if not target.is_file():
        return False, None, [], "檔案不存在，略過視覺自檢"
    try:
        import base64 as _b64
        import sys as _sys
        ws_root = str(Path(__file__).resolve().parent.parent)
        if ws_root not in _sys.path:
            _sys.path.insert(0, ws_root)
        from cdp_core.browser import BrowserClient
    except Exception as exc:
        return False, None, [], f"cdp_core 不可用：{exc}"

    wait_sec = max(0.5, min(6.0, float(wait_s or 1.4)))
    out_png = target.parent / f".preview_{target.stem}.png"
    try:
        from paths_config import get_cdp_url
        resolved_cdp = (cdp_url or "").strip() or get_cdp_url()
        bc = BrowserClient(resolved_cdp)
        with bc.temp_tab("about:blank", activate=False, new_window=False) as tab:
            sess = bc.get_session(tab)
            sess.call("Page.enable", {})
            sess.call("Runtime.enable", {})
            sess.call(
                "Emulation.setDeviceMetricsOverride",
                {"width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": False},
            )
            sess.call(
                "Page.addScriptToEvaluateOnNewDocument",
                {
                    "source": (
                        "window.__agyCanvasErrors = [];"
                        "window.addEventListener('error', e => {"
                        "  window.__agyCanvasErrors.push(String(e.message || e.error || 'Script error') + (e.lineno ? ' (L' + e.lineno + ')' : ''));"
                        "});"
                        "window.addEventListener('unhandledrejection', e => {"
                        "  window.__agyCanvasErrors.push('UnhandledPromise: ' + String(e.reason || 'unknown'));"
                        "});"
                        "const _origErr = console.error;"
                        "console.error = function(...args) {"
                        "  try { window.__agyCanvasErrors.push('console.error: ' + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').slice(0, 200)); } catch(_) {}"
                        "  return _origErr.apply(console, args);"
                        "};"
                    )
                },
            )
            sess.call("Page.navigate", {"url": target.as_uri()})
            time.sleep(wait_sec)
            loc_res = sess.call(
                "Runtime.evaluate",
                {"expression": "String(window.location.href || '')", "returnByValue": True},
            )
            loc_href = str((loc_res.get("result") or {}).get("value") or "").strip()
            if loc_href and not loc_href.startswith(("file://", "about:blank")):
                ok_loc, reason_loc = _validate_public_http_url(loc_href)
                if not ok_loc:
                    return False, None, [], f"本地 Canvas 試圖導向受限位址（{loc_href}）：{reason_loc}"
            ev = sess.call(
                "Runtime.evaluate",
                {
                    "expression": (
                        "(() => {"
                        "  const errs = Array.isArray(window.__agyCanvasErrors) ? window.__agyCanvasErrors.slice(0, 12) : [];"
                        "  const c = document.querySelector('canvas, svg');"
                        "  const rect = c ? c.getBoundingClientRect() : null;"
                        "  const txtLen = (document.body && document.body.innerText) ? document.body.innerText.trim().length : 0;"
                        "  return { errs, hasVisualEl: !!(rect && rect.width > 16 && rect.height > 16), txtLen };"
                        "})()"
                    ),
                    "returnByValue": True,
                },
            )
            val = (ev.get("result") or {}).get("value") or {}
            errs = [str(x).strip() for x in (val.get("errs") or []) if str(x).strip()]
            shot = sess.call("Page.captureScreenshot", {"format": "png"})
            raw_png = _b64.b64decode(shot["data"])
            out_png.write_bytes(raw_png)

        blank_warn = ""
        try:
            from PIL import Image, ImageStat
            with Image.open(out_png) as im:
                rgb = im.convert("RGB").resize((160, 100))
                st = ImageStat.Stat(rgb)
                max_std = max(st.stddev) if st.stddev else 99.0
                if max_std < 2.0:
                    blank_warn = "畫面偵測到幾乎全單色（疑似空白／黑屏／渲染失敗）"
        except Exception:
            pass

        diag_parts = []
        if errs:
            diag_parts.append(f"JS 報錯 {len(errs)} 筆")
        if blank_warn:
            diag_parts.append(blank_warn)
        return True, out_png, errs, "；".join(diag_parts)
    except Exception as exc:
        return False, None, [], f"CDP 靜默截圖略過：{exc}"


# ---------------------------------------------------------------------------
# 11. Sandboxed Research Notes & Interactive Canvas Store
# ---------------------------------------------------------------------------

_ALLOWED_RESEARCH_EXTS = {".md", ".txt", ".json", ".csv", ".html", ".htm", ".svg"}


def _safe_slug(name: str, fallback: str = "note") -> str:
    s = re.sub(r"[^\w\u4e00-\u9fff.-]+", "_", (name or "").strip()).strip("._-")
    return s[:80] if s else fallback


def write_research_note_safe(
    research_root: Path,
    session_id: str,
    filename: str,
    content: str,
    mode: str = "overwrite",
) -> tuple[bool, str, dict[str, Any] | None]:
    """Safely write a markdown/text/json/csv research note strictly inside `research_root/<sid>/`."""
    safe_sid = _safe_slug(session_id or "default", "default")
    raw_fn = str(filename or "").strip().replace("\\", "/")
    if not raw_fn:
        raw_fn = f"note_{time.strftime('%H%M%S')}.md"
    # Allow at most one safe subfolder (e.g. tmp/note-A.md)
    parts = [p for p in raw_fn.split("/") if p and p not in (".", "..")]
    if not parts:
        return False, "檔名無效", None
    safe_parts = [_safe_slug(p, "note") for p in parts[:2]]
    leaf = safe_parts[-1]
    ext = Path(leaf).suffix.lower()
    if not ext:
        leaf += ".md"
        ext = ".md"
        safe_parts[-1] = leaf
    if ext not in _ALLOWED_RESEARCH_EXTS:
        return False, f"研究筆記沙箱僅允許 {', '.join(sorted(_ALLOWED_RESEARCH_EXTS))} 檔案（收到 {ext}）。", None

    sess_dir = (research_root / safe_sid).resolve()
    target = (sess_dir / Path(*safe_parts)).resolve()
    if sess_dir != target and sess_dir not in target.parents:
        return False, "拒絕路徑穿越：僅能寫入專屬研究筆記目錄。", None

    target.parent.mkdir(parents=True, exist_ok=True)
    text = str(content or "")
    if str(mode or "overwrite").strip().lower() == "append" and target.exists():
        prev = target.read_text(encoding="utf-8", errors="replace")
        sep = "\n\n" if prev and not prev.endswith("\n\n") else ""
        text = prev + sep + text
    target.write_text(text, encoding="utf-8")
    rel_name = "/".join(safe_parts)
    line_cnt = text.count("\n") + (1 if text else 0)
    meta = {
        "filename": rel_name,
        "path": str(target),
        "chars": len(text),
        "lines": line_cnt,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    return True, f"已寫入研究筆記 `{rel_name}`（{line_cnt} 行 · {len(text)} 字元 · 路徑：{target}）", meta


def upsert_canvas_doc(
    canvases: list[dict[str, Any]] | None,
    *,
    doc_id: str,
    title: str,
    content: str,
    filename: str,
    file_path: str,
    max_docs: int = 12,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Create or update an interactive Canvas document in session state."""
    items = [dict(c) for c in (canvases or []) if isinstance(c, dict)]
    clean_id = _safe_slug(doc_id or filename or title or f"doc_{int(time.time())}", "canvas")
    clean_title = str(title or filename or clean_id).strip()[:120]
    text = str(content or "")
    doc: dict[str, Any] = {
        "id": clean_id,
        "title": clean_title,
        "filename": filename,
        "filePath": file_path,
        "content": text,
        "chars": len(text),
        "lines": text.count("\n") + (1 if text else 0),
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    replaced = False
    for i, c in enumerate(items):
        if str(c.get("id") or "") == clean_id:
            items[i] = doc
            replaced = True
            break
    if not replaced:
        items.append(doc)
    if len(items) > max_docs:
        items = items[-max_docs:]
    return items, doc




