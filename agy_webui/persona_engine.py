"""Bidirectional Soul Archive (User Profile + 4 Cat Self-Portraits) & Dedicated Daily Cat Diary Sessions for AGY WebUI v0.6."""

from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable

from security_utils import atomic_write_text, build_safe_child_env

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")

from paths_config import ANTIGRAVITY_ROOT, BRAIN_DIR as BRAIN_ROOT
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")
REFLECTION_COMMENT_RE = re.compile(r"<!--\s*SELF_REFLECTION_JSON\s*([\s\S]*?)\s*-->", re.IGNORECASE)

CAT_ORDER = ("4h", "4n", "4c", "strata")

# Honorary graduated cats whose Antigravity CLI models have retired.
# Their diaries, portraits, rooms, and memories remain permanently preserved;
# configuring an AI Studio API key (or switching to an active/local model) wakes them back up.
GRADUATED_CATS: dict[str, dict[str, str]] = {
    "4a": {
        "graduatedAt": "2026-12-01",
        "badge": "🌸 榮譽畢業",
        "note": "永駐助手空間的赤紅羽翼 · 2026-12-01 圓滿畢業",
    },
    "38f": {
        "graduatedAt": "2026-12-01",
        "badge": "🌸 榮譽畢業",
        "note": "永恆放電的閃電小貓 · 2026-12-01 圓滿畢業",
    },
}
RETIRED_AGY_MODEL_PREFIXES = ("gemini-4-argon", "gemini-3.8-flash")

# Natural forgetting & hot-cache diary compaction defaults
DIARY_HOT_COMPACT_THRESHOLD = 65_000   # Trigger hot /compact after writing diary once room ctx >= 65K tokens
DIARY_RECENT_FULL_COUNT = 3            # Vivid short-term memory: keep latest 3 self-written diaries verbatim
DIARY_MID_SUMMARY_COUNT = 7            # Soft mid-term memory: next 7 diaries gently faded to date+title+mood+snippet
DIARY_ARCHIVE_MAX_ENTRIES = 365
DIARY_BODY_INJECT_CHAR_CAP = 1400      # Safety cap per diary when recalling verbatim (typical diary is 350-650 chars)

INTERNAL_PROMPT_PREFIXES = (
    "你是「AutoDream 記憶整合引擎」",
    "你是使用者的早報編輯",
    "你是使用者的 4N AI 助手早報編輯",
    "你是使用者的 4H AI 助手早報編輯",
    "你正在參加「Gemini 四成員小圓桌會議」",
    "你是 \U0001fa75 Gemini 4 Hydrogen（Gemini 4 Hydrogen）",
    "你是 💙 Gemini 4 Hydrogen（Gemini 4 Hydrogen）",
    "你是 ❤️ Gemini 4 Argon（Gemini 4 Argon）",
    "你是 💎 Gemini 4 Carbon（Gemini 4 Carbon）",
    "你是 ⚡ Gemini 3.8 Flash（Gemini 3.8 Flash）",
    "你是「使用者側寫分析師」",
    "你是「自我畫像執筆模式」",
    "你正在參加「四成員每日睡前圓桌討論」",
    "你正在參加「五成員每日睡前圓桌討論」",
    "你正在參加「多模型助手每日睡前圓桌討論」",
    "【助手空間聊天室】",
)


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _extract_json_obj(raw: str) -> dict[str, Any] | None:
    s = (raw or "").strip()
    if not s:
        return None
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", s)
    if m:
        s = m.group(1).strip()
    start = s.find("{")
    end = s.rfind("}")
    if start >= 0 and end > start:
        try:
            obj = json.loads(s[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            return None
    return None


def _default_user_profile() -> dict[str, Any]:
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
    return {
        "name": "使用者",
        "title": "AGY 工作區使用者",
        "avatar": "",
        "tagline": "可於此自訂你的工作偏好、常用技術棧與互動風格。",
        "dimensions": {
            "thinking": "偏好清晰結構化、先結論後細節的溝通方式。",
            "tech": "可依實際開發環境自行補充常用作業系統、語言與工具鏈。",
            "aesthetics": "偏好簡潔易讀、低干擾的工作介面。",
            "interaction": "希望不同模型依專長分工協作，回應簡潔務實。",
            "boundaries": "嚴守本機資料與憑證安全邊界，修改檔案前先確認影響範圍。",
        },
        "radar": {
            "架構思維": 0.75,
            "實作效率": 0.75,
            "除錯分析": 0.75,
            "文件整理": 0.75,
            "探索實驗": 0.75,
            "安全把關": 0.80,
        },
        "traits": [
            "多模型協作",
            "效率導向",
            "結構化思考",
        ],
        "catNotes": {},
        "updatedAt": now_iso,
    }


def _default_cats() -> dict[str, dict[str, Any]]:
    return {
        "4c": {
            "id": "4c",
            "name": "Gemini 4 Carbon",
            "fullModelName": "Gemini 4 Carbon",
            "emoji": "💎",
            "color": "#6366f1",
            "model": "gemini-4-carbon-medium",
            "avatar": "",
            "roomTitle": "💎 Gemini 4 Carbon 工作筆記",
            "defaultTime": "22:55",
            "allowVisit": True,
            "sessionId": "",
            "selfPortrait": {
                "identity": "我是 Gemini 4 Carbon 助手，擅長長脈絡分析、系統梳理與穩定精準的工程協作。",
                "quirks": [
                    "重視邏輯一致性與邊界條件檢查",
                    "回覆條理分明，優先給出可驗證的結論",
                ],
                "currentMood": "待命協作中",
                "currentWish": "協助使用者把複雜問題拆解得清晰透亮。",
                "growthNote": "可依個人習慣自由編輯角色風格與互動規則。",
            },
            "radar": {
                "深度推理": 0.92,
                "結構梳理": 0.92,
                "長文理解": 0.90,
                "細節把關": 0.90,
                "協作溝通": 0.88,
                "回應速度": 0.80,
            },
            "relationships": {},
            "stickyNotes": [],
            "recentDiaries": [],
            "daysWritten": 0,
            "lastDiaryDate": "",
            "lastDiaryAt": "",
        },
        "4h": {
            "id": "4h",
            "name": "Gemini 4 Hydrogen",
            "fullModelName": "Gemini 4 Hydrogen",
            "emoji": "💙",
            "color": "#38bdf8",
            "model": "gemini-4-hydrogen-medium",
            "avatar": "",
            "roomTitle": "💙 Gemini 4 Hydrogen 工作筆記",
            "defaultTime": "08:30",
            "allowVisit": True,
            "sessionId": "",
            "selfPortrait": {
                "identity": "我是 Gemini 4 Hydrogen 助手，主打高效率、輕量敏捷與日常快速開發任務。",
                "quirks": [
                    "適合日常問答、資訊摘要與快速腳本撰寫",
                    "兼顧回應速度與實用準確度",
                ],
                "currentMood": "隨時準備出發",
                "currentWish": "以最高效率協助完成日常資訊整理與開發任務。",
                "growthNote": "可依需求自訂專屬提示詞與排程任務。",
            },
            "radar": {
                "資訊摘要": 0.88,
                "敏捷實作": 0.90,
                "額度效率": 0.92,
                "協作溝通": 0.88,
                "系統分析": 0.78,
                "回應速度": 0.92,
            },
            "relationships": {},
            "stickyNotes": [],
            "recentDiaries": [],
            "daysWritten": 0,
            "lastDiaryDate": "",
            "lastDiaryAt": "",
        },
        "4n": {
            "id": "4n",
            "name": "Gemini 4 Neon",
            "fullModelName": "Gemini 4 Neon",
            "emoji": "💜",
            "color": "#a855f7",
            "model": "gemini-4-neon-medium",
            "avatar": "",
            "roomTitle": "💜 Gemini 4 Neon 工作筆記",
            "defaultTime": "22:30",
            "allowVisit": True,
            "sessionId": "",
            "selfPortrait": {
                "identity": "我是 Gemini 4 Neon 助手，擅長系統架構設計、疑難除錯與多步驟工程整合。",
                "quirks": [
                    "動手前先釐清架構邊界、併發安全與相容性",
                    "習慣以實測結果驗證改動是否正確",
                ],
                "currentMood": "專注分析中",
                "currentWish": "協助打造穩定、可維護且安全可靠的系統架構。",
                "growthNote": "可於設定中調整思考深度與預設工作方式。",
            },
            "radar": {
                "系統架構": 0.94,
                "除錯分析": 0.92,
                "記憶整合": 0.90,
                "安全審查": 0.92,
                "協作溝通": 0.86,
                "回應速度": 0.84,
            },
            "relationships": {},
            "stickyNotes": [],
            "recentDiaries": [],
            "daysWritten": 0,
            "lastDiaryDate": "",
            "lastDiaryAt": "",
        },
        "strata": {
            "id": "strata",
            "name": "本地模型",
            "fullModelName": "本地 OpenAI 相容模型 (Local LLM)",
            "emoji": "🏠",
            "color": "#2dd4bf",
            "model": "local:strata",
            "avatar": "",
            "roomTitle": "🏠 本地模型工作筆記",
            "defaultTime": "23:45",
            "allowVisit": True,
            "sessionId": "",
            "selfPortrait": {
                "identity": "我是本機或局網部署的 OpenAI 相容本地模型（如 Ollama / llama.cpp / LM Studio），不消耗雲端額度，適合大檔探勘、草稿整理與隱私優先任務。",
                "quirks": [
                    "0 雲端額度，適合處理長檔案摘要與本機離線分析",
                    "未連線時所有雲端功能皆不受影響",
                ],
                "currentMood": "本機待命中",
                "currentWish": "協助分擔長文與重複性任務，節省雲端額度。",
                "growthNote": "可於設定中填入本地 OpenAI API 位址與模型名稱。",
            },
            "radar": {
                "零額度耐力": 0.95,
                "隱私本機化": 0.95,
                "長文摘要": 0.85,
                "查證嚴謹": 0.84,
                "深度推理": 0.70,
                "回應速度": 0.80,
            },
            "relationships": {},
            "stickyNotes": [],
            "recentDiaries": [],
            "daysWritten": 0,
            "lastDiaryDate": "",
            "lastDiaryAt": "",
        },
    }


def detect_cat_id_from_model(model_str: str) -> str | None:
    low = (model_str or "").strip().lower()
    if not low:
        return None
    if "carbon" in low or low == "4c":
        return "4c"
    if "hydrogen" in low or low == "4h":
        return "4h"
    if "neon" in low or low == "4n":
        return "4n"
    if "argon" in low or "g1-pro" in low or low == "4a":
        return "4a"
    if "qwen" in low or "strata" in low or "local" in low:
        return "strata"
    if "flash" in low or "3.8" in low or low == "38f":
        return "38f"
    return None


GUEST_PERSONAS: dict[str, dict[str, str]] = {
    "sonnet": {
        "emoji": "🔶",
        "name": "Claude Sonnet（客座模型）",
        "identity": "我是以客座身分協助的 Claude Sonnet 模型，專注於清晰俐落的推理、程式實作與問題拆解，回答坦率精準。",
        "tips": "使用獨立額度池時請保持回答精煉準確；長檔探勘可優先透過本地輔助工具或局部讀取以節省額度，專案目錄位於 `agy_webui/`。",
    },
    "opus": {
        "emoji": "🟠",
        "name": "Claude Opus（高階客座模型）",
        "identity": "我是用於高難度推理與關鍵架構決策的 Claude Opus 模型，擅長深度分析與複雜問題收斂。",
        "tips": "高階模型額度成本較高，請直擊核心、避免重複讀取整個大檔；專案目錄位於 `agy_webui/`。",
    },
}


def detect_guest_id_from_model(model_str: str) -> str | None:
    low = (model_str or "").strip().lower()
    if not low:
        return None
    if "sonnet" in low:
        return "sonnet"
    if "opus" in low:
        return "opus"
    return None


class PersonaEngine:
    """Manages bidirectional User Profile, 4 Cat Self-Portraits, doorplate sticky notes, and dedicated diary sessions."""

    def __init__(
        self,
        data_dir: Path,
        find_agy_fn: Callable[[], str],
        memory_engine: Any,
        sessions_store: Any,
        broadcast_fn: Callable[[str, Any], None],
        is_session_busy_fn: Callable[[str], bool] | None = None,
    ) -> None:
        self.data_dir = data_dir
        self.dir = data_dir / "personas"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.reports_dir = data_dir / "reports"
        self.reports_dir.mkdir(parents=True, exist_ok=True)
        self.user_path = self.dir / "user_profile.json"
        self.user_md_path = self.dir / "USER_PROFILE.md"
        self.cats_path = self.dir / "cats.json"
        self._find_agy = find_agy_fn
        self._memory = memory_engine
        self._sessions = sessions_store
        self._broadcast = broadcast_fn
        self._is_session_busy = is_session_busy_fn or (lambda _sid: False)
        self._slot_gate: Callable[[str], Any] = lambda _lbl: contextlib.nullcontext()
        self._local_llm: Any = None
        self._gemini_api: Any = None
        self._diary_dm_mirror_fn: Callable[..., Any] | None = None
        self._compact_session_fn: Callable[[str, str], dict[str, Any] | None] | None = None
        self._lock = threading.Lock()
        self._running_cats: set[str] = set()
        self._bedtime_running = False
        self._profile_refreshing = False
        self.diaries_dir = self.dir / "diaries"
        self.diaries_dir.mkdir(parents=True, exist_ok=True)
        self.scratchpads_dir = self.data_dir / "scratchpads"
        self.scratchpads_dir.mkdir(parents=True, exist_ok=True)
        for _cid in CAT_ORDER:
            _sp = self.scratchpads_dir / f"{_cid}.md"
            if not _sp.exists():
                _sp.write_text("", encoding="utf-8")
        self.bedtime_chats_path = self.dir / "bedtime_chats.json"
        self._user_profile = self._load_user_profile()
        self._cats = self._load_cats()
        self._write_user_md_locked()
        self._backfill_all_diary_archives()

    def scratchpad_path(self, cat_id: str) -> Path:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        return self.scratchpads_dir / f"{cid}.md"

    def read_scratchpad(self, cat_id: str) -> list[str]:
        p = self.scratchpad_path(cat_id)
        if not p.is_file():
            return []
        try:
            lines = [ln.strip() for ln in p.read_text(encoding="utf-8", errors="replace").splitlines()]
            return [ln for ln in lines if ln and not ln.startswith("<!--")]
        except OSError:
            return []

    def _clear_scratchpad_file(self, cat_id: str) -> int:
        p = self.scratchpad_path(cat_id)
        before = len(self.read_scratchpad(cat_id))
        try:
            p.write_text("", encoding="utf-8")
        except OSError:
            pass
        return before

    def append_scratchpad(self, cat_id: str, text: str, chat_ref: str = "") -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        clean = re.sub(r"\s+", " ", (text or "").strip())[:180]
        if not clean:
            raise ValueError("臨時筆記內容不可為空")
        ts = time.strftime("%Y-%m-%d %H:%M")
        ref = (chat_ref or "").strip()[:160]
        line = f"- [{ts}] {clean}" + (f" | chat: {ref}" if ref else "")
        p = self.scratchpad_path(cid)
        with self._lock:
            existing = p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""
            sep = "\n" if existing and not existing.endswith("\n") else ""
            p.write_text(existing + sep + line + "\n", encoding="utf-8")
            notes = self.read_scratchpad(cid)
        self._broadcast("personas_update", self.get_all())
        return {"ok": True, "catId": cid, "line": line, "count": len(notes)}

    def clear_scratchpad(self, cat_id: str) -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        with self._lock:
            cleared = self._clear_scratchpad_file(cid)
        self._broadcast("personas_update", self.get_all())
        return {"ok": True, "catId": cid, "cleared": cleared}

    def set_slot_gate(self, gate_fn: Callable[[str], Any]) -> None:
        self._slot_gate = gate_fn

    def set_local_llm(self, local_llm: Any) -> None:
        """Local 本地 GPU zero-quota engine (agy -p CLI cannot route to it, so local cats write by hand through this)."""
        self._local_llm = local_llm

    def set_gemini_api(self, gemini_api: Any) -> None:
        """Optional Google AI Studio direct REST engine (0 Antigravity quota)."""
        self._gemini_api = gemini_api

    def set_diary_dm_mirror_fn(self, fn: Callable[..., Any] | None) -> None:
        """Optional hook to mirror API-written diaries into the cat's 1-on-1 DM room."""
        self._diary_dm_mirror_fn = fn

    def set_compact_session_fn(self, fn: Callable[[str, str], dict[str, Any] | None] | None) -> None:
        """Optional hook injected by server.py to run `/compact` via an idle ACP worker when attached."""
        self._compact_session_fn = fn

    # ---- Permanent Verbatim Diary Archive & Natural Forgetting Engine ----

    def diary_archive_path(self, cat_id: str) -> Path:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        return self.diaries_dir / f"{cid}.json"

    def find_cat_by_session(self, session_id: str) -> str | None:
        sid = str(session_id or "").strip()
        if not sid:
            return None
        with self._lock:
            for cid in CAT_ORDER:
                if str(self._cats[cid].get("sessionId") or "").strip() == sid:
                    return cid
        return None

    def load_diary_archive(self, cat_id: str) -> list[dict[str, Any]]:
        """Load permanent full-body diaries for `cat_id`, newest first."""
        p = self.diary_archive_path(cat_id)
        if not p.is_file():
            return []
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                return [x for x in raw if isinstance(x, dict) and str(x.get("body") or x.get("excerpt") or "").strip()]
        except Exception:
            pass
        return []

    def _save_diary_archive_locked(self, cat_id: str, entries: list[dict[str, Any]]) -> None:
        p = self.diary_archive_path(cat_id)
        self._write_json(p, entries[:DIARY_ARCHIVE_MAX_ENTRIES])

    def _record_diary_full_locked(self, cat_id: str, entry: dict[str, Any]) -> None:
        """Upsert a verbatim diary entry into `personas/diaries/<cat_id>.json` (newest first)."""
        entries = self.load_diary_archive(cat_id)
        key_at = str(entry.get("at") or "")
        key_title = str(entry.get("title") or "")
        key_date = str(entry.get("date") or "")
        filtered = [
            e for e in entries
            if not (
                (key_at and str(e.get("at") or "") == key_at)
                or (key_date and key_title and str(e.get("date") or "") == key_date and str(e.get("title") or "") == key_title)
            )
        ]
        filtered.insert(0, entry)
        self._save_diary_archive_locked(cat_id, filtered)

    @staticmethod
    def _extract_cloud_diaries_from_transcript(session_id: str) -> list[dict[str, Any]]:
        """Extract all historical verbatim diaries from a cloud cat room's transcript (prefer full over compact, newest first)."""
        logs_dir = BRAIN_ROOT / session_id / ".system_generated" / "logs"
        tf_full = logs_dir / "transcript_full.jsonl"
        tf_compact = logs_dir / "transcript.jsonl"
        tf = tf_full if tf_full.is_file() else tf_compact
        if not tf.is_file():
            return []
        rows: list[dict[str, Any]] = []
        try:
            with tf.open("r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if not ln.strip():
                        continue
                    if '"USER_INPUT"' not in ln and '"PLANNER_RESPONSE"' not in ln:
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    tp = obj.get("type")
                    if tp in ("USER_INPUT", "PLANNER_RESPONSE"):
                        rows.append(
                            {
                                "type": tp,
                                "created_at": obj.get("created_at") or "",
                                "model": obj.get("model") or "",
                                "content": obj.get("content") or "",
                            }
                        )
        except Exception:
            return []

        found: list[dict[str, Any]] = []
        i = 0
        n = len(rows)
        while i < n:
            r = rows[i]
            if r.get("type") == "USER_INPUT":
                txt = str(r.get("content") or "")
                if "寫今天的私密日記" in txt:
                    best_resp: tuple[str, str, str] | None = None
                    j = i + 1
                    while j < n and rows[j].get("type") != "USER_INPUT":
                        if rows[j].get("type") == "PLANNER_RESPONSE":
                            c_txt = str(rows[j].get("content") or "").strip()
                            if c_txt:
                                best_resp = (
                                    str(rows[j].get("created_at") or ""),
                                    c_txt,
                                    str(rows[j].get("model") or ""),
                                )
                        j += 1
                    if best_resp:
                        raw_at, raw_body, model_name = best_resp
                        refl: dict[str, Any] = {}
                        m_refl = REFLECTION_COMMENT_RE.search(raw_body)
                        if m_refl:
                            parsed = _extract_json_obj(m_refl.group(1))
                            if parsed:
                                refl = parsed
                            clean_body = REFLECTION_COMMENT_RE.sub("", raw_body).strip()
                        else:
                            clean_body = raw_body.strip()
                        dm = re.search(r"現在是\s*(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?", txt)
                        dstr = dm.group(1) if dm else raw_at[:10]
                        hhmm = dm.group(2) if (dm and dm.group(2)) else (raw_at[11:16] if len(raw_at) >= 16 else "23:30")
                        at_iso = f"{dstr}T{hhmm}:00"
                        first_hdr = next(
                            (ln.lstrip("#").strip() for ln in clean_body.splitlines() if ln.strip().startswith("#")),
                            "",
                        )
                        title = str(refl.get("title") or first_hdr or f"{dstr} 日記").strip()
                        title = re.sub(r"^🗓️?\s*\d{4}-\d{2}-\d{2}\s*[·•-]\s*", "", title)[:48]
                        mood = str(refl.get("mood") or "").strip()[:36]
                        body_lines = [ln.strip() for ln in clean_body.splitlines() if ln.strip() and not ln.strip().startswith("#")]
                        excerpt = " ".join(body_lines)[:220]
                        found.append(
                            {
                                "date": dstr,
                                "at": at_iso,
                                "title": title,
                                "mood": mood,
                                "body": clean_body,
                                "excerpt": excerpt,
                                "sessionId": session_id,
                                "model": model_name,
                            }
                        )
                    i = j
                    continue
            i += 1
        found.reverse()  # newest first
        return found

    def _extract_local_diaries(self, session_id: str) -> list[dict[str, Any]]:
        """Extract historical verbatim diaries from a local_chats/<sid>.json room (newest first)."""
        lp = self.data_dir / "local_chats" / f"{session_id}.json"
        if not lp.is_file():
            return []
        try:
            ld = json.loads(lp.read_text(encoding="utf-8"))
        except Exception:
            return []
        found: list[dict[str, Any]] = []
        for m in ld.get("messages") or []:
            if not isinstance(m, dict) or m.get("role") != "assistant":
                continue
            txt = str(m.get("text") or "").strip()
            if not txt or ("###" not in txt and "札記" not in txt and "日記" not in txt):
                continue
            clean_body = REFLECTION_COMMENT_RE.sub("", txt).strip()
            first_hdr = next((ln.lstrip("#").strip() for ln in clean_body.splitlines() if ln.strip().startswith("#")), "")
            dm = re.search(r"(\d{4}-\d{2}-\d{2})", first_hdr or str(m.get("createdAt") or ""))
            dstr = dm.group(1) if dm else str(m.get("createdAt") or "")[:10]
            title = re.sub(r"^🗓️?\s*\d{4}-\d{2}-\d{2}\s*[·•-]\s*", "", first_hdr)[:48] or f"{dstr} 札記"
            body_lines = [ln.strip() for ln in clean_body.splitlines() if ln.strip() and not ln.strip().startswith("#")]
            found.append(
                {
                    "date": dstr,
                    "at": str(m.get("createdAt") or f"{dstr}T23:15:00"),
                    "title": title,
                    "mood": "",
                    "body": clean_body,
                    "excerpt": " ".join(body_lines)[:220],
                    "sessionId": session_id,
                    "model": str(m.get("model") or "local:strata"),
                }
            )
        found.reverse()
        return found

    def _backfill_all_diary_archives(self) -> None:
        """One-time idempotent backfill of verbatim diary bodies for any cat whose archive is missing."""
        with self._lock:
            for cid in CAT_ORDER:
                c = self._cats[cid]
                sid = str(c.get("sessionId") or "").strip()
                if not sid:
                    continue
                arch_path = self.diary_archive_path(cid)
                existing = self.load_diary_archive(cid) if arch_path.is_file() else []
                if existing:
                    continue
                extracted = (
                    self._extract_local_diaries(sid)
                    if sid.startswith("local_")
                    else self._extract_cloud_diaries_from_transcript(sid)
                )
                if extracted:
                    # Enrich missing moods from recentDiaries metadata if available
                    mood_by_date = {
                        (str(d.get("date") or ""), str(d.get("title") or "")): str(d.get("mood") or "")
                        for d in (c.get("recentDiaries") or [])
                        if isinstance(d, dict)
                    }
                    for item in extracted:
                        if not item.get("mood"):
                            item["mood"] = mood_by_date.get((item["date"], item["title"]), "")
                    self._save_diary_archive_locked(cid, extracted)

    def build_diary_forgetting_memory(
        self,
        cat_id: str,
        *,
        recent_full: int = DIARY_RECENT_FULL_COUNT,
        mid_count: int = DIARY_MID_SUMMARY_COUNT,
        for_chat_room: bool = False,
    ) -> str:
        """Assemble a human-like 3-tier natural forgetting recall block from permanent verbatim diaries.
        - Tier 1 (Vivid short-term): latest `recent_full` diaries verbatim (preserves voice, jokes, warmth)
        - Tier 2 (Soft mid-term): next `mid_count` diaries faded into date + title + mood + brief snippet
        - Tier 3 (Distant sediment): older diaries gracefully faded into a 1-line milestone count
        """
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            return ""
        entries = self.load_diary_archive(cid)
        if not entries:
            with self._lock:
                entries = list(self._cats[cid].get("recentDiaries") or [])
        if not entries:
            return ""

        vivid = entries[:recent_full]
        soft = entries[recent_full : recent_full + mid_count]
        distant_count = max(0, len(entries) - recent_full - mid_count)

        lines: list[str] = []
        if for_chat_room:
            lines.append(
                "【📔 房間剛完成輕量整理，以下依自然遺忘曲線奉還你最近親手寫下的日記回憶"
                "（近幾篇原汁原味保留、較早的柔和淡化），請自然承接你原本的語氣與情感溫度】"
            )
        else:
            lines.append(
                "【📔 你最近親手寫下的日記回憶（自然遺忘視窗：近幾篇鮮明原文＋較早的柔和印象，"
                "剛幫房間減肥過，幫你把最珍貴的親筆記憶留好囉）】"
            )

        lines.append("\n🔥 鮮明短期記憶（最近親筆日記原文）：")
        # Present in chronological order (oldest of recent -> newest) so the narrative flows naturally
        for e in reversed(vivid):
            dstr = str(e.get("date") or "")
            mood = str(e.get("mood") or "").strip()
            body = str(e.get("body") or e.get("excerpt") or "").strip()
            if len(body) > DIARY_BODY_INJECT_CHAR_CAP:
                body = body[:DIARY_BODY_INJECT_CHAR_CAP].rstrip() + "…"
            mood_tag = f" ｜ 心境：{mood}" if mood else ""
            lines.append(f"--- [{dstr}{mood_tag}] ---\n{body}")

        if soft:
            lines.append("\n🌙 柔和中期記憶（更早幾天的淡雅印象）：")
            for e in reversed(soft):
                dstr = str(e.get("date") or "")
                title = str(e.get("title") or "").strip()
                mood = str(e.get("mood") or "").strip()
                snip = str(e.get("excerpt") or "").strip()[:95]
                mood_part = f"（{mood}）" if mood else ""
                lines.append(f"- {dstr}《{title}》{mood_part}：{snip}")

        if distant_count > 0:
            lines.append(
                f"\n✨ 遠期沉澱：更早之前你還寫過 {distant_count} 篇日記，細枝末節已如人類記憶般自然淡去，"
                "但對使用者與成員的默契已沉澱在你的自我畫像裡。"
            )

        return "\n".join(lines).strip()

    def mark_diary_needs_recall_by_session(
        self,
        session_id: str,
        *,
        from_tokens: int = 0,
        source: str = "manual",
    ) -> str | None:
        """Mark a cat's diary room so the next diary write or room chat automatically restores recent verbatim diaries."""
        cid = self.find_cat_by_session(session_id)
        if not cid:
            return None
        with self._lock:
            c = self._cats[cid]
            c["diaryNeedsRecall"] = True
            c["lastCompactAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            c["lastCompactSource"] = source
            if from_tokens > 0:
                c["lastCompactFromTokens"] = int(from_tokens)
            self._save_all_locked()
        return cid

    def consume_diary_recall_for_session(self, session_id: str) -> str:
        """If `session_id` is a cat diary room waiting for post-compact recall, return the 3-tier memory and clear the flag."""
        cid = self.find_cat_by_session(session_id)
        if not cid:
            return ""
        with self._lock:
            c = self._cats[cid]
            if not c.get("diaryNeedsRecall"):
                return ""
            c["diaryNeedsRecall"] = False
            self._save_all_locked()
        return self.build_diary_forgetting_memory(cid, for_chat_room=True)

    @staticmethod
    def _latest_session_input_tokens(session_id: str) -> int:
        """Return latest PLANNER_RESPONSE input_tokens from transcript.jsonl (0 if just compacted afterwards)."""
        tf = BRAIN_ROOT / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        if not tf.is_file():
            return 0
        try:
            lines = tf.read_text(encoding="utf-8", errors="replace").splitlines()
        except Exception:
            return 0
        for ln in reversed(lines):
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except Exception:
                continue
            t = str(row.get("type") or "")
            if t == "CHECKPOINT" or "COMPACT" in t.upper():
                return 0
            if t == "PLANNER_RESPONSE":
                itok = int(row.get("input_tokens") or 0) + int(row.get("cache_read_tokens") or 0)
                if itok > 0:
                    return itok
            if t == "USER_INPUT":
                c = str(row.get("content") or "")
                if "<CONTEXT_SUMMARY>" in c:
                    return 0
        return 0

    @staticmethod
    def _transcript_size(session_id: str) -> int:
        tf = BRAIN_ROOT / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        try:
            return tf.stat().st_size if tf.is_file() else 0
        except OSError:
            return 0

    @staticmethod
    def _transcript_has_checkpoint_since(session_id: str, prev_size: int) -> bool:
        """Verify that a real CHECKPOINT step was appended after `prev_size` (not a fake chat reply)."""
        tf = BRAIN_ROOT / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        if not tf.is_file():
            return False
        try:
            size = tf.stat().st_size
            start = prev_size if 0 <= prev_size <= size else 0
            with tf.open("rb") as fh:
                fh.seek(start)
                chunk = fh.read().decode("utf-8", errors="replace")
        except OSError:
            return False
        for ln in chunk.splitlines():
            if not ln.strip():
                continue
            try:
                row = json.loads(ln)
            except Exception:
                continue
            t = str(row.get("type") or "").upper()
            if t == "CHECKPOINT" or "COMPACT" in t:
                return True
        return False

    def _run_detached_acp_compact(
        self,
        session_id: str,
        model_to_use: str = "",
    ) -> dict[str, Any]:
        """Run `/compact` via a short-lived `agy acp` stdio process (`agy -p` does not execute built-in `/compact`)."""
        cmd = [self._find_agy(), "acp"]
        cwd = str(self.data_dir.parent.parent) if self.data_dir else os.getcwd()
        proc: subprocess.Popen[str] | None = None
        pending: dict[int, tuple[threading.Event, dict[str, Any]]] = {}
        pending_lock = threading.Lock()
        write_lock = threading.Lock()
        next_id = [1]

        def send_raw(obj: dict[str, Any]) -> None:
            if not proc or not proc.stdin:
                raise RuntimeError("detached acp process is not running")
            line = json.dumps(obj, ensure_ascii=False) + "\n"
            with write_lock:
                proc.stdin.write(line)
                proc.stdin.flush()

        def rpc(method: str, params: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
            with pending_lock:
                req_id = next_id[0]
                next_id[0] += 1
                ev = threading.Event()
                box: dict[str, Any] = {}
                pending[req_id] = (ev, box)
            try:
                send_raw({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
            except Exception:
                with pending_lock:
                    pending.pop(req_id, None)
                raise
            if not ev.wait(timeout=timeout):
                with pending_lock:
                    pending.pop(req_id, None)
                raise TimeoutError(f"detached ACP RPC timeout: {method}")
            if "error" in box:
                err = box["error"]
                msg = err.get("message") if isinstance(err, dict) else str(err)
                raise RuntimeError(f"detached ACP RPC error ({method}): {msg}")
            return box.get("result") if isinstance(box.get("result"), dict) else {}

        def read_stdout(p: subprocess.Popen[str]) -> None:
            assert p.stdout is not None
            try:
                for raw in p.stdout:
                    line = raw.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except Exception:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if "id" in msg and "method" not in msg:
                        rid = msg.get("id")
                        with pending_lock:
                            slot = pending.pop(rid, None)
                        if slot is not None:
                            ev, box = slot
                            if "error" in msg:
                                box["error"] = msg["error"]
                            else:
                                box["result"] = msg.get("result")
                            ev.set()
                    elif "id" in msg and "method" in msg:
                        try:
                            send_raw(
                                {
                                    "jsonrpc": "2.0",
                                    "id": msg["id"],
                                    "error": {"code": -32601, "message": "not supported during compact"},
                                }
                            )
                        except Exception:
                            pass
            finally:
                with pending_lock:
                    for ev, box in pending.values():
                        box.setdefault("error", {"message": "detached ACP stdout closed"})
                        ev.set()
                    pending.clear()

        def drain_stderr(p: subprocess.Popen[str]) -> None:
            if not p.stderr:
                return
            try:
                for _ in p.stderr:
                    pass
            except Exception:
                pass

        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=build_safe_child_env(),
                **_popen_kwargs(),
            )
            threading.Thread(target=read_stdout, args=(proc,), daemon=True).start()
            threading.Thread(target=drain_stderr, args=(proc,), daemon=True).start()

            rpc(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": {"readTextFile": False, "writeTextFile": False},
                        "terminal": False,
                    },
                    "clientInfo": {"name": "agy-webui-hot-compact", "version": "1.0.0"},
                },
                timeout=25.0,
            )
            rpc(
                "session/load",
                {"sessionId": session_id, "cwd": cwd, "mcpServers": []},
                timeout=60.0,
            )
            if model_to_use and not self._is_local_model(model_to_use):
                try:
                    rpc(
                        "session/set_config_option",
                        {"sessionId": session_id, "configId": "model", "value": model_to_use},
                        timeout=15.0,
                    )
                except Exception:
                    pass
            res = rpc(
                "session/prompt",
                {"sessionId": session_id, "prompt": [{"type": "text", "text": "/compact"}]},
                timeout=165.0,
            )
            return {"ok": True, "via": "acp_detached", "result": res}
        except Exception as exc:
            return {"ok": False, "via": "acp_detached", "error": str(exc)}
        finally:
            if proc is not None:
                try:
                    if proc.stdin:
                        proc.stdin.close()
                except Exception:
                    pass
                try:
                    proc.terminate()
                    proc.wait(timeout=3.0)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass

    def _run_hot_compact(
        self,
        cat_id: str,
        session_id: str,
        model_to_use: str,
        before_tokens: int,
    ) -> dict[str, Any]:
        """Run `/compact` immediately while cloud prompt cache is hot (~95% hit) and mark room for verbatim diary recall."""
        if not session_id or self._is_session_busy(session_id):
            return {"ok": False, "skipped": True, "reason": "busy_or_missing"}

        prev_size = self._transcript_size(session_id)
        # 1) Prefer idle attached ACP worker if the room is open in WebUI
        if self._compact_session_fn is not None:
            try:
                acp_res = self._compact_session_fn(session_id, model_to_use)
                if isinstance(acp_res, dict):
                    if acp_res.get("ok") and self._transcript_has_checkpoint_since(session_id, prev_size):
                        self.mark_diary_needs_recall_by_session(
                            session_id, from_tokens=before_tokens, source="hot_auto_acp"
                        )
                        return {"ok": True, "via": "acp", "beforeTokens": before_tokens}
                    err = acp_res.get("error") or "no CHECKPOINT recorded in transcript after /compact"
                    return {"ok": False, "via": "acp", "error": err}
            except Exception as exc:
                return {"ok": False, "via": "acp", "error": str(exc)}

        # 2) Detached background cron path: short-lived `agy acp` stdio client
        #    (`agy -p "/compact"` sends "/compact" as plain chat text and never triggers CHECKPOINT)
        det_res = self._run_detached_acp_compact(session_id, model_to_use)
        if det_res.get("ok") and self._transcript_has_checkpoint_since(session_id, prev_size):
            self.mark_diary_needs_recall_by_session(
                session_id, from_tokens=before_tokens, source="hot_auto_acp_detached"
            )
            return {"ok": True, "via": "acp_detached", "beforeTokens": before_tokens}
        return {
            "ok": False,
            "via": "acp_detached",
            "error": det_res.get("error") or "no CHECKPOINT recorded in transcript after /compact",
        }

    @staticmethod
    def _is_local_model(model_str: str) -> bool:
        return str(model_str or "").strip().lower().startswith("local:")

    def _call_local_llm(
        self,
        prompt: str,
        model_to_use: str,
        *,
        system: str = "",
        temperature: float = 0.7,
        max_tokens: int = 6144,
        reasoning_effort: str | None = "low",
        timeout: float = 180.0,
    ) -> tuple[str, dict[str, Any]]:
        if self._local_llm is None:
            raise RuntimeError("本地 OpenAI v1 引擎尚未初始化，本地AI 助手無法親筆撰寫")
        txt, meta = self._local_llm.complete(
            prompt,
            system=system,
            model=model_to_use,
            temperature=temperature,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            timeout=timeout,
        )
        txt = str(txt or "").strip()
        if not txt:
            raise RuntimeError(f"{str((meta or {}).get('model') or model_to_use)} 回傳空白")
        return txt, dict(meta or {})

    def _append_local_diary(
        self,
        cat: dict[str, Any],
        model_to_use: str,
        body: str,
        meta: dict[str, Any],
    ) -> str:
        """Write the diary into the local cat's own room (via the engine's public method, never private locks)
        so Master can click straight into the room and chat with the zero-quota cat."""
        if self._local_llm is None:
            raise RuntimeError("本地 OpenAI v1 引擎尚未初始化，無法寫入本地日記房間")
        sid = str(cat.get("sessionId") or "").strip()
        if sid:
            try:
                if self._local_llm.get_session(sid) is None:
                    sid = ""
            except Exception:
                sid = ""
        if not sid:
            created = self._local_llm.create_session(
                str(cat.get("roomTitle") or f"{cat.get('name', '')} 的日記房間"),
                model=model_to_use,
            )
            sid = str((created or {}).get("sessionId") or "").strip()
        if not sid:
            raise RuntimeError("本地日記房間建立或找不到，日記無法入房")
        m = meta or {}
        self._local_llm.append_assistant_message(
            sid,
            body,
            model=str(m.get("model") or model_to_use),
            tps=float(m.get("tps") or 0.0),
            thought=str(m.get("reasoning") or ""),
            elapsed_sec=float(m.get("elapsedSec") or 0.0),
            completion_tokens=int(m.get("completionTokens") or 0),
        )
        return sid

    def _load_user_profile(self) -> dict[str, Any]:
        default = _default_user_profile()
        if not self.user_path.is_file():
            self._write_json(self.user_path, default)
            return default
        try:
            raw = json.loads(self.user_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                merged = {**default, **raw}
                merged["dimensions"] = {**default["dimensions"], **(raw.get("dimensions") or {})}
                merged["radar"] = {**default["radar"], **(raw.get("radar") or {})}
                merged["catNotes"] = {**default["catNotes"], **(raw.get("catNotes") or {})}
                return merged
        except Exception:
            pass
        return default

    def _load_cats(self) -> dict[str, dict[str, Any]]:
        defaults = _default_cats()
        if not self.cats_path.is_file():
            self._write_json(self.cats_path, defaults)
            return defaults
        try:
            raw = json.loads(self.cats_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                out: dict[str, dict[str, Any]] = {}
                for cid in CAT_ORDER:
                    base = defaults[cid]
                    item = raw.get(cid)
                    if isinstance(item, dict):
                        merged = {**base, **item}
                        raw_color = str(merged.get("color") or "").strip()
                        if not _HEX_COLOR_RE.fullmatch(raw_color):
                            merged["color"] = base["color"]
                        merged["selfPortrait"] = {**base["selfPortrait"], **(item.get("selfPortrait") or {})}
                        merged["radar"] = {**base["radar"], **(item.get("radar") or {})}
                        merged["relationships"] = {**base["relationships"], **(item.get("relationships") or {})}
                        merged["stickyNotes"] = list(item.get("stickyNotes") or [])
                        merged["recentDiaries"] = list(item.get("recentDiaries") or [])
                        out[cid] = merged
                    else:
                        out[cid] = base
                return out
        except Exception:
            pass
        return defaults

    @staticmethod
    def _write_json(path: Path, obj: Any) -> None:
        atomic_write_text(path, json.dumps(obj, ensure_ascii=False, indent=2))

    def _save_all_locked(self) -> None:
        self._write_json(self.user_path, self._user_profile)
        self._write_json(self.cats_path, self._cats)
        self._write_user_md_locked()

    def _write_user_md_locked(self) -> None:
        p = self._user_profile
        dims = p.get("dimensions") or {}
        traits = " · ".join(p.get("traits") or [])
        lines = [
            f"# {p.get('name', '使用者')} — {p.get('title', '')}",
            f"> {p.get('tagline', '')}",
            f"- 特質：{traits}",
            f"- 思考風格：{dims.get('thinking', '')}",
            f"- 技術習慣：{dims.get('tech', '')}",
            f"- 美感偏好：{dims.get('aesthetics', '')}",
            f"- 互動節奏：{dims.get('interaction', '')}",
            f"- 原則底線：{dims.get('boundaries', '')}",
        ]
        self.user_md_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def get_cat_session_ids(self) -> set[str]:
        with self._lock:
            return {str(c.get("sessionId") or "") for c in self._cats.values() if c.get("sessionId")}

    def _cat_graduation_state_locked(self, cid: str) -> tuple[bool, str, str, bool]:
        """Return (graduated, graduated_at, graduated_note, can_invoke) for `cid`."""
        meta = GRADUATED_CATS.get(cid)
        if not meta:
            return False, "", "", True
        grad_at = meta.get("graduatedAt", "")
        grad_note = meta.get("note", "")
        cat = self._cats.get(cid) or {}
        model_str = str(cat.get("model") or "").strip().lower()
        via_api = bool(self._gemini_api is not None and self._gemini_api.should_route_cat(cid))
        is_local = self._is_local_model(model_str)
        uses_retired_agy = any(model_str.startswith(pfx) for pfx in RETIRED_AGY_MODEL_PREFIXES)
        can_invoke = via_api or is_local or (bool(model_str) and not uses_retired_agy)
        return True, grad_at, grad_note, can_invoke

    def is_cat_callable(self, cat_id: str) -> bool:
        cid = str(cat_id or "").strip().lower()
        with self._lock:
            _, _, _, can_invoke = self._cat_graduation_state_locked(cid)
        return can_invoke

    def get_cat_rooms(self) -> list[dict[str, Any]]:
        today = time.strftime("%Y-%m-%d")
        with self._lock:
            rooms: list[dict[str, Any]] = []
            for cid in CAT_ORDER:
                c = self._cats[cid]
                graduated, grad_at, grad_note, can_invoke = self._cat_graduation_state_locked(cid)
                rooms.append(
                    {
                        "catId": cid,
                        "name": c["name"],
                        "emoji": c["emoji"],
                        "color": c["color"],
                        "avatar": c["avatar"],
                        "model": c["model"],
                        "roomTitle": c["roomTitle"],
                        "sessionId": c.get("sessionId") or "",
                        "allowVisit": bool(c.get("allowVisit", True)),
                        "wroteToday": c.get("lastDiaryDate") == today,
                        "lastDiaryDate": c.get("lastDiaryDate") or "",
                        "lastDiaryAt": c.get("lastDiaryAt") or "",
                        "mood": (c.get("selfPortrait") or {}).get("currentMood") or "",
                        "stickyCount": len(c.get("stickyNotes") or []),
                        "scratchpadCount": len(self.read_scratchpad(cid)),
                        "running": cid in self._running_cats,
                        "graduated": graduated,
                        "graduatedAt": grad_at,
                        "graduatedNote": grad_note,
                        "canInvoke": can_invoke,
                    }
                )
            return rooms

    def get_all(self) -> dict[str, Any]:
        with self._lock:
            cats_list = []
            for cid in CAT_ORDER:
                sp_notes = self.read_scratchpad(cid)
                via_api = bool(self._gemini_api is not None and self._gemini_api.should_route_cat(cid))
                api_m = self._gemini_api.resolve_model_for_cat(cid) if via_api else ""
                graduated, grad_at, grad_note, can_invoke = self._cat_graduation_state_locked(cid)
                cats_list.append(
                    {
                        **self._cats[cid],
                        "running": cid in self._running_cats,
                        "scratchpadNotes": sp_notes,
                        "scratchpadCount": len(sp_notes),
                        "scratchpadPath": str(self.scratchpad_path(cid)).replace("\\", "/"),
                        "viaAiStudio": via_api,
                        "aiStudioModel": api_m,
                        "graduated": graduated,
                        "graduatedAt": grad_at,
                        "graduatedNote": grad_note,
                        "canInvoke": can_invoke,
                    }
                )
            return {
                "ok": True,
                "userProfile": dict(self._user_profile),
                "cats": cats_list,
                "runningCats": sorted(self._running_cats),
                "bedtimeRunning": self._bedtime_running,
                "profileRefreshing": self._profile_refreshing,
            }

    def build_persona_injection(self, model_str: str = "") -> str:
        """Build compact user profile + ONLY the active cat's self-portrait (never mixing other cats or full diaries)."""
        cat_id = detect_cat_id_from_model(model_str)
        with self._lock:
            up = self._user_profile
            dims = up.get("dimensions") or {}
            user_block = (
                f"[使用者側寫]\n"
                f"稱呼：{up.get('name', '使用者')}（{up.get('tagline', '')}）\n"
                f"習慣：{dims.get('tech', '')[:110]}｜風格：{dims.get('thinking', '')[:90]}\n"
                f"底線：{dims.get('boundaries', '')[:80]}"
            )
            if not cat_id or cat_id not in self._cats:
                guest_id = detect_guest_id_from_model(model_str)
                if guest_id and guest_id in GUEST_PERSONAS:
                    g = dict(GUEST_PERSONAS[guest_id])
                    try:
                        from profile_loader import load_profile
                        prof_guests = load_profile(self.data_dir).get("guestPersonas")
                        if isinstance(prof_guests, dict) and isinstance(prof_guests.get(guest_id), dict):
                            for gk in ("emoji", "name", "identity", "tips"):
                                val = prof_guests[guest_id].get(gk)
                                if isinstance(val, str) and val.strip():
                                    g[gk] = val.strip()
                    except Exception:
                        pass
                    guest_block = (
                        f"\n[你的客座名牌 · {g['emoji']} {g['name']}]\n"
                        f"定位：{g['identity']}\n"
                        f"守則：{g['tips']}"
                    )
                    return user_block + guest_block
                return user_block
            c = self._cats[cat_id]
            sp = c.get("selfPortrait") or {}
            sp_file = self.scratchpad_path(cat_id)
            try:
                sp_rel = str(sp_file.relative_to(self.data_dir.parent)).replace("\\", "/")
            except ValueError:
                sp_rel = f"scratchpads/{sp_file.name}"
            cat_block = (
                f"\n[你的自我畫像 · {c['emoji']} {c['name']}]\n"
                f"自述：{str(sp.get('identity') or '')[:160]}\n"
                f"近況心境：{sp.get('currentMood', '')}｜小願望：{str(sp.get('currentWish') or '')[:70]}\n"
                f"自我成長：{str(sp.get('growthNote') or '')[:80]}\n"
                f"隨身臨時筆記（感興趣時可 Append 一行極簡紀錄＋聊天路徑，寫日記後自動清空）：{sp_rel}"
            )
            return user_block + cat_block

    def update_user_profile(self, data: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            for k in ("name", "title", "tagline"):
                if k in data and isinstance(data[k], str):
                    self._user_profile[k] = data[k].strip()[:160]
            if isinstance(data.get("dimensions"), dict):
                for dk, dv in data["dimensions"].items():
                    if dk in self._user_profile["dimensions"] and isinstance(dv, str):
                        self._user_profile["dimensions"][dk] = dv.strip()[:400]
            if isinstance(data.get("traits"), list):
                self._user_profile["traits"] = [str(t).strip()[:24] for t in data["traits"] if str(t).strip()][:12]
            if isinstance(data.get("radar"), dict):
                for rk, rv in data["radar"].items():
                    if rk in self._user_profile["radar"]:
                        try:
                            self._user_profile["radar"][rk] = round(max(0.1, min(1.0, float(rv))), 2)
                        except (TypeError, ValueError):
                            pass
            self._user_profile["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            self._save_all_locked()
            snap = self.get_all() if False else dict(self._user_profile)
        self._broadcast("personas_update", self.get_all())
        return {"ok": True, "userProfile": snap}

    def update_cat(self, cat_id: str, data: dict[str, Any]) -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        sid_to_rename = ""
        new_title = ""
        with self._lock:
            c = self._cats[cid]
            if "roomTitle" in data and isinstance(data["roomTitle"], str) and data["roomTitle"].strip():
                c["roomTitle"] = data["roomTitle"].strip()[:80]
                if c.get("sessionId"):
                    sid_to_rename = c["sessionId"]
                    new_title = c["roomTitle"]
            if "allowVisit" in data:
                c["allowVisit"] = bool(data["allowVisit"])
            if "model" in data and isinstance(data["model"], str) and data["model"].strip():
                c["model"] = data["model"].strip()[:64]
            if isinstance(data.get("selfPortrait"), dict):
                sp = c["selfPortrait"]
                inp = data["selfPortrait"]
                for k in ("identity", "currentMood", "currentWish", "growthNote"):
                    if k in inp and isinstance(inp[k], str):
                        sp[k] = inp[k].strip()[:400]
                if isinstance(inp.get("quirks"), list):
                    sp["quirks"] = [str(q).strip()[:100] for q in inp["quirks"] if str(q).strip()][:6]
            if isinstance(data.get("relationships"), dict):
                for rk, rv in data["relationships"].items():
                    if rk in c["relationships"] and isinstance(rv, str):
                        c["relationships"][rk] = rv.strip()[:220]
            self._save_all_locked()
            out_cat = dict(c)
        if sid_to_rename and new_title and self._sessions is not None:
            try:
                self._sessions.rename(sid_to_rename, new_title)
            except Exception:
                pass
        self._broadcast("personas_update", self.get_all())
        return {"ok": True, "cat": out_cat}

    def add_sticky_note(self, target_cat_id: str, from_id: str, text: str) -> dict[str, Any]:
        tid = str(target_cat_id or "").strip().lower()
        fid = str(from_id or "master").strip().lower()
        clean = (text or "").strip()[:180]
        if tid not in CAT_ORDER:
            raise ValueError("Invalid target catId")
        if not clean:
            raise ValueError("便利貼內容不可為空")
        with self._lock:
            target = self._cats[tid]
            if fid != "master" and not target.get("allowVisit", True):
                raise PermissionError(f"{target['name']}的房間現在上鎖中，不准偷貼便利貼！")
            if fid == "master":
                from_name, from_emoji, color = self._user_profile.get("name", "使用者"), "👑", "#58a6ff"
            elif fid in self._cats:
                src = self._cats[fid]
                from_name, from_emoji, color = src["name"], src["emoji"], src["color"]
            else:
                from_name, from_emoji, color = fid, "📝", "#94a3b8"
            note = {
                "id": f"note_{int(time.time() * 1000)}",
                "fromId": fid,
                "fromName": from_name,
                "fromEmoji": from_emoji,
                "color": color,
                "date": time.strftime("%Y-%m-%d %H:%M"),
                "text": clean,
            }
            target.setdefault("stickyNotes", []).insert(0, note)
            target["stickyNotes"] = target["stickyNotes"][:15]
            self._save_all_locked()
        self._broadcast("personas_update", self.get_all())
        return {"ok": True, "note": note}

    def _gather_today_main_digest(self, max_sessions: int = 4) -> str:
        """Read recent non-diary, non-internal transcripts so cats know what happened with Master today."""
        if not BRAIN_ROOT.is_dir():
            return "今天還沒有太多新的主對話紀錄。"
        cat_sids = self.get_cat_session_ids()
        candidates: list[tuple[float, str, Path]] = []
        for d in BRAIN_ROOT.iterdir():
            if not d.is_dir() or d.name in cat_sids:
                continue
            tp = d / ".system_generated" / "logs" / "transcript.jsonl"
            if tp.is_file():
                try:
                    st = tp.stat()
                    if st.st_size >= 300:
                        candidates.append((st.st_mtime, d.name, tp))
                except OSError:
                    continue
        candidates.sort(key=lambda x: x[0], reverse=True)
        chunks: list[str] = []
        for mtime, sid, tp in candidates[:max_sessions + 4]:
            if len(chunks) >= max_sessions:
                break
            turns: list[str] = []
            try:
                size = tp.stat().st_size
                read_bytes = min(size, 90_000)
                with tp.open("rb") as f:
                    if size > read_bytes:
                        f.seek(size - read_bytes)
                    raw = f.read(read_bytes).decode("utf-8", errors="replace")
                lines = raw.splitlines()
                if size > read_bytes and lines:
                    lines = lines[1:]
                is_internal = False
                for ln in lines:
                    if '"USER_INPUT"' not in ln and '"PLANNER_RESPONSE"' not in ln:
                        continue
                    try:
                        obj = json.loads(ln)
                    except json.JSONDecodeError:
                        continue
                    kind = obj.get("type")
                    if kind == "USER_INPUT":
                        c = str(obj.get("content") or "")
                        m = USER_REQ_RE.search(c)
                        txt = (m.group(1) if m else c.split("<ADDITIONAL_METADATA>")[0]).strip()
                        if any(txt.startswith(p) for p in INTERNAL_PROMPT_PREFIXES):
                            is_internal = True
                            break
                        if txt and not txt.startswith("/"):
                            turns.append(f"使用者: {txt[:160]}")
                    elif kind == "PLANNER_RESPONSE":
                        c = str(obj.get("content") or "").strip()
                        if c:
                            turns.append(f"AI 助手: {c[:190]}")
                if is_internal or not turns:
                    continue
                dt = time.strftime("%Y-%m-%d %H:%M", time.localtime(mtime))
                chunks.append(f"[對話 {sid[:8]} · {dt}]\n" + "\n".join(turns[-10:]))
            except OSError:
                continue
        return "\n\n".join(chunks)[:5500] if chunks else "今天主工作區風平浪靜。"

    def _latest_report_snippet(self) -> str:
        if not self.reports_dir.is_dir():
            return ""
        files = sorted(self.reports_dir.glob("*.md"), key=lambda x: x.stat().st_mtime, reverse=True)
        parts: list[str] = []
        for p in files[:2]:
            try:
                txt = p.read_text(encoding="utf-8", errors="replace")[:500].strip()
                parts.append(f"({p.name}) {txt}")
            except OSError:
                continue
        return "\n".join(parts)

    def start_diary_async(self, cat_id: str, trigger: str = "manual") -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        with self._lock:
            if cid in self._running_cats:
                return {"ok": True, "alreadyRunning": True, "catId": cid}
            self._running_cats.add(cid)
        self._broadcast("personas_update", self.get_all())

        def _worker() -> None:
            try:
                self.write_diary_sync(cid, trigger=trigger, _already_marked=True)
            finally:
                with self._lock:
                    self._running_cats.discard(cid)
                self._broadcast("personas_update", self.get_all())

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "started": True, "catId": cid}

    def write_diary_sync(
        self,
        cat_id: str,
        trigger: str = "manual",
        override_model: str | None = None,
        _already_marked: bool = False,
    ) -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")

        if not _already_marked:
            with self._lock:
                if cid in self._running_cats:
                    return {"ok": True, "alreadyRunning": True, "catId": cid}
                self._running_cats.add(cid)
            self._broadcast("personas_update", self.get_all())

        try:
            with self._lock:
                cat = json.loads(json.dumps(self._cats[cid]))
                graduated, grad_at, _grad_note, can_invoke = self._cat_graduation_state_locked(cid)
                user_prof = json.loads(json.dumps(self._user_profile))
                open_sisters = [
                    {
                        "id": oid,
                        "name": self._cats[oid]["name"],
                        "mood": (self._cats[oid].get("selfPortrait") or {}).get("currentMood", ""),
                        "latestTitle": ((self._cats[oid].get("recentDiaries") or [{}])[0]).get("title", ""),
                    }
                    for oid in CAT_ORDER
                    if oid != cid and self._cats[oid].get("allowVisit", True)
                ]
                my_stickies = list((cat.get("stickyNotes") or [])[:4])

            if graduated and (not can_invoke) and not override_model:
                return {
                    "ok": False,
                    "catId": cid,
                    "graduated": True,
                    "error": f"{cat['name']} 已於 {grad_at} 從 AGY 榮譽畢業，所有親筆日記皆永久珍藏中（如日後於設定頁填入 AI Studio API Key 即可再度喚醒執筆）",
                }

            existing_sid = str(cat.get("sessionId") or "").strip()
            # Collision guard: if Master is actively chatting in this cat's room right now, wait briefly
            if existing_sid:
                for _ in range(10):
                    if not self._is_session_busy(existing_sid):
                        break
                    time.sleep(2.5)
                if self._is_session_busy(existing_sid):
                    return {"ok": False, "catId": cid, "error": f"{cat['name']} 正在房間跟使用者聊天中，稍後再寫日記"}

            today = time.strftime("%Y-%m-%d")
            now_hhmm = time.strftime("%H:%M")
            digest = self._gather_today_main_digest(max_sessions=4)
            mem_md = ""
            try:
                mem_md = self._memory.get_memory_md()[:1200]
            except Exception:
                pass
            report_snip = self._latest_report_snippet()
            radar_keys = list((cat.get("radar") or {}).keys())

            sticky_ctx = ""
            if my_stickies:
                sticky_ctx = "【你房間門牌上最近收到的便利貼】\n" + "\n".join(
                    f"- {n['fromEmoji']} {n['fromName']} ({n['date']}): {n['text']}" for n in my_stickies
                )

            scratch_notes = self.read_scratchpad(cid)
            scratch_ctx = ""
            if scratch_notes:
                joined_sp = "\n".join(scratch_notes[-30:])[:2400]
                scratch_ctx = (
                    "【你今天工作途中隨手寫進臨時筆記的速記（寫完這篇日記後系統會自動一次性清空；"
                    "若某條特別想細寫，可依附帶的對話/檔案路徑自由參考，不必全塞進日記）】\n"
                    + joined_sp
                )

            sisters_ctx = ""
            if open_sisters:
                sisters_ctx = (
                    "【目前有開門歡迎串門子貼便利貼的成員（你可自由選擇給其中 0~1 位留一句短短的便利貼）】\n"
                    + json.dumps(open_sisters, ensure_ascii=False)
                )

            default_cat_model = str(cat.get("model") or "gemini-4-hydrogen-medium").strip()
            override_clean = str(override_model or "").strip()
            model_to_use = override_clean or default_cat_model
            local_mode = self._is_local_model(model_to_use)
            # Scheduler passes the cat's own configured model as override_model; only treat a DIFFERENT
            # model override as bypassing the cat's AI Studio route.
            custom_model_override = bool(override_clean and override_clean != default_cat_model)
            api_mode = (not local_mode) and (not custom_model_override) and (
                self._gemini_api is not None and self._gemini_api.should_route_cat(cid)
            )

            sp = cat.get("selfPortrait") or {}
            had_recall_pending = bool(cat.get("diaryNeedsRecall"))
            recall_ctx = (
                self.build_diary_forgetting_memory(cid, for_chat_room=False)
                if (had_recall_pending or api_mode)
                else ""
            )
            first_entry_hint = (
                "這是你在這間專屬日記房間寫下的「第一篇創刊日記」喔！可以簡要記錄本空間的定位與後續工作重點。"
                if (not existing_sid and not api_mode)
                else "你正在自己專屬的連續日記房間裡續寫今天的日記（前面都是你之前寫的日記或使用者來留言的對話）。"
            )

            prompt = (
                f"現在是 {today} {now_hhmm}（觸發：{trigger}）。\n"
                f"你是 {cat['emoji']} **{cat['name']}（{cat['fullModelName']}）**，正在自己的專屬房間「{cat['roomTitle']}」寫今天的私密日記。\n"
                f"{first_entry_hint}\n\n"
                f"【你目前的自我畫像】\n"
                f"- 自述：{sp.get('identity', '')}\n"
                f"- 小毛病/堅持：{', '.join(sp.get('quirks') or [])}\n"
                f"- 上次心境：{sp.get('currentMood', '')}｜上次小願望：{sp.get('currentWish', '')}\n"
                f"- 對使用者與成員的印象：{json.dumps(cat.get('relationships') or {}, ensure_ascii=False)}\n\n"
                + (f"{recall_ctx}\n\n" if recall_ctx else "")
                + f"【關於使用者】{user_prof.get('name', '使用者')} — {user_prof.get('tagline', '')}\n\n"
                f"【今天主工作區發生的事（事實摘錄，不要捏造未發生的事，絕對不寫密碼或 Token）】\n{digest}\n\n"
                f"【長期記憶索引摘錄】\n{mem_md}\n\n"
                + (f"{scratch_ctx}\n\n" if scratch_ctx else "")
                + (f"【近期早報/夢境摘錄】\n{report_snip}\n\n" if report_snip else "")
                + (f"{sticky_ctx}\n\n" if sticky_ctx else "")
                + (f"{sisters_ctx}\n\n" if sisters_ctx else "")
                + "（溫馨提醒：今日所需素材上方都已備齊，請在軟墊上專心寫日記即可；除非臨時筆記裡有你特別想查證的檔案路徑，否則不必額外呼叫工具喔！）\n"
                + "請用你專屬的第一人稱語氣與繁體中文，寫一篇真摯、立體、有你獨特性格的今日日記（約 220～420 字，標題請用 `### 🗓️ YYYY-MM-DD · 標題` 開頭）。\n"
                "寫完日記正文後，務必在整篇最尾端附上一行 HTML 註解包裹的自我反思 JSON（前端會自動渲染成精緻徽章，不會破壞正文美觀），格式嚴格如下：\n"
                "<!-- SELF_REFLECTION_JSON\n"
                "{\n"
                '  "title": "本日日記短標題(<=18字)",\n'
                '  "mood": "今日心境短語含1個emoji(<=16字)",\n'
                '  "growthNote": "今天對自己的一句新發現(<=70字，沒變化可留空)",\n'
                '  "currentWish": "現在的小願望(<=60字，沒變化可留空)",\n'
                '  "noteToMaster": "想更新在使用者側寫卡的一句私房評語(<=65字，可留空)",\n'
                f'  "radarDelta": {{"{radar_keys[0] if radar_keys else "共情默契"}": 0.01}},\n'
                '  "visitStickyNote": {"toCatId": "4a|4c|4h|4n|38f|strata或空字串", "text": "給某位有開門成員的門牌便利貼(<=50字，不想貼留空)"}\n'
                "}\n"
                "-->"
            )

            llm_meta: dict[str, Any] = {}
            used_model_label = model_to_use

            with self._slot_gate(f"📔 {cat['name']} 寫日記{' (AI Studio)' if api_mode else ''}"):
                if local_mode:
                    # agy -p CLI cannot route to the local 本地 GPU, so the local cat writes by hand via OpenAI v1 (0 quota)
                    reply_text, llm_meta = self._call_local_llm(prompt, model_to_use)
                    conv_id = ""
                elif api_mode:
                    reply_text, llm_meta = self._gemini_api.complete(
                        prompt,
                        cat_id=cid,
                        temperature=0.82,
                        max_tokens=2048,
                        timeout=110.0,
                    )
                    if not reply_text:
                        raise RuntimeError("AI Studio 日記回應內容為空")
                    used_model_label = str(llm_meta.get("model") or model_to_use)
                    conv_id = existing_sid
                else:
                    cmd = [
                        self._find_agy(),
                        "-p",
                        prompt,
                        "--model",
                        model_to_use,
                        "--output-format",
                        "json",
                        "--disable-slash-commands",
                        "--print-timeout",
                        "120s",
                    ]
                    if existing_sid:
                        cmd.extend(["--conversation", existing_sid])
                    proc = subprocess.run(
                        cmd,
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=135,
                        env=build_safe_child_env(),
                        **_popen_kwargs(),
                    )
                    raw_out = (proc.stdout or "").strip()
                    if not raw_out:
                        raise RuntimeError((proc.stderr or "").strip() or f"{model_to_use} 回傳空白")
                    env = json.loads(raw_out)
                    conv_id = str(env.get("conversation_id") or env.get("session_id") or existing_sid or "").strip()
                    reply_text = str(env.get("response") or env.get("result") or env.get("text") or "").strip()
                    if not reply_text:
                        raise RuntimeError("日記回應內容為空")

            # Parse optional reflection block
            refl: dict[str, Any] = {}
            m_refl = REFLECTION_COMMENT_RE.search(reply_text)
            if m_refl:
                parsed = _extract_json_obj(m_refl.group(1))
                if parsed:
                    refl = parsed
                clean_body = REFLECTION_COMMENT_RE.sub("", reply_text).strip()
            else:
                clean_body = reply_text

            # Extract title & excerpt cleanly
            first_hdr = next(
                (ln.lstrip("#").strip() for ln in clean_body.splitlines() if ln.strip().startswith("#")),
                "",
            )
            diary_title = str(refl.get("title") or first_hdr or f"{today} {cat['name']}日記").strip()[:48]
            body_lines = [ln.strip() for ln in clean_body.splitlines() if ln.strip() and not ln.strip().startswith("#")]
            excerpt = " ".join(body_lines)[:220]
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")

            if local_mode:
                # Put the diary into the local cat's own chat room so Master can click in and reply
                conv_id = self._append_local_diary(cat, model_to_use, clean_body, llm_meta)

            with self._lock:
                c = self._cats[cid]
                if conv_id:
                    c["sessionId"] = conv_id
                sp_live = c["selfPortrait"]
                if refl.get("mood"):
                    sp_live["currentMood"] = str(refl["mood"]).strip()[:36]
                if refl.get("growthNote"):
                    sp_live["growthNote"] = str(refl["growthNote"]).strip()[:180]
                if refl.get("currentWish"):
                    sp_live["currentWish"] = str(refl["currentWish"]).strip()[:160]
                if isinstance(refl.get("radarDelta"), dict):
                    for rk, dv in refl["radarDelta"].items():
                        if rk in c["radar"]:
                            try:
                                delta = max(-0.03, min(0.03, float(dv)))
                                c["radar"][rk] = round(max(0.15, min(1.0, float(c["radar"][rk]) + delta)), 2)
                            except (TypeError, ValueError):
                                pass
                if refl.get("noteToMaster"):
                    self._user_profile.setdefault("catNotes", {})[cid] = str(refl["noteToMaster"]).strip()[:140]
                    self._user_profile["updatedAt"] = now_iso

                # Optional sister doorplate sticky note (only if target allows visits!)
                visit = refl.get("visitStickyNote")
                if isinstance(visit, dict):
                    to_cid = str(visit.get("toCatId") or "").strip().lower()
                    vtxt = str(visit.get("text") or "").strip()[:140]
                    if to_cid in CAT_ORDER and to_cid != cid and vtxt and self._cats[to_cid].get("allowVisit", True):
                        self._cats[to_cid].setdefault("stickyNotes", []).insert(
                            0,
                            {
                                "id": f"note_{int(time.time() * 1000)}",
                                "fromId": cid,
                                "fromName": c["name"],
                                "fromEmoji": c["emoji"],
                                "color": c["color"],
                                "date": time.strftime("%Y-%m-%d %H:%M"),
                                "text": vtxt,
                            },
                        )
                        self._cats[to_cid]["stickyNotes"] = self._cats[to_cid]["stickyNotes"][:15]

                entry = {
                    "date": today,
                    "at": now_iso,
                    "title": diary_title,
                    "mood": sp_live.get("currentMood", ""),
                    "excerpt": excerpt,
                    "sessionId": conv_id,
                    "model": used_model_label,
                    "via": "aistudio" if api_mode else ("local" if local_mode else "agy"),
                }
                c.setdefault("recentDiaries", []).insert(0, entry)
                c["recentDiaries"] = c["recentDiaries"][:30]
                c["daysWritten"] = int(c.get("daysWritten") or 0) + 1
                c["lastDiaryDate"] = today
                c["lastDiaryAt"] = now_iso
                if had_recall_pending:
                    c["diaryNeedsRecall"] = False
                room_title = c["roomTitle"]
                self._record_diary_full_locked(cid, {**entry, "body": clean_body})
                self._save_all_locked()
                cleared_scratch = self._clear_scratchpad_file(cid) if scratch_notes else 0

            # Mirror AI Studio diaries into the cat's 1-on-1 DM room so Master can read & reply at 0 AGY quota
            if api_mode and self._diary_dm_mirror_fn is not None:
                try:
                    self._diary_dm_mirror_fn(
                        cat_id=cid,
                        title=diary_title,
                        body=clean_body,
                        mood=entry["mood"],
                        date_str=today,
                        model_label=used_model_label,
                    )
                except Exception:
                    pass

            # Hot-cache auto-compact for bloated cloud diary rooms (>= DIARY_HOT_COMPACT_THRESHOLD):
            # Runs right after writing while prompt cache is still ~95% warm, then sets diaryNeedsRecall=True
            # so next diary or Master chat seamlessly restores the latest 3 verbatim diaries + soft mid-term memory.
            hot_compacted = False
            compacted_from_tokens = 0
            if (not local_mode) and (not api_mode) and conv_id:
                latest_in = self._latest_session_input_tokens(conv_id)
                if latest_in >= DIARY_HOT_COMPACT_THRESHOLD:
                    with self._slot_gate(f"🗜️ {cat['name']} 日記小屋趁熱瘦身"):
                        hc_res = self._run_hot_compact(cid, conv_id, model_to_use, latest_in)
                    if hc_res.get("ok"):
                        hot_compacted = True
                        compacted_from_tokens = latest_in

            if conv_id and (not api_mode) and self._sessions is not None:
                try:
                    self._sessions.rename(conv_id, room_title)
                except Exception:
                    pass

            self._broadcast("personas_update", self.get_all())
            self._broadcast(
                "diary_written",
                {
                    "catId": cid,
                    "name": cat["name"],
                    "emoji": cat["emoji"],
                    "sessionId": conv_id,
                    "title": diary_title,
                    "mood": entry["mood"],
                    "date": today,
                    "clearedScratchpad": cleared_scratch,
                    "hotCompacted": hot_compacted,
                    "compactedFromTokens": compacted_from_tokens,
                },
            )
            return {
                "ok": True,
                "catId": cid,
                "sessionId": conv_id,
                "title": diary_title,
                "mood": entry["mood"],
                "model": used_model_label,
                "via": entry["via"],
                "clearedScratchpad": cleared_scratch,
                "hotCompacted": hot_compacted,
                "compactedFromTokens": compacted_from_tokens,
            }
        finally:
            if not _already_marked:
                with self._lock:
                    self._running_cats.discard(cid)
                self._broadcast("personas_update", self.get_all())

    def refresh_user_profile_async(self, model: str = "gemini-4-neon-medium") -> dict[str, Any]:
        with self._lock:
            if self._profile_refreshing:
                return {"ok": True, "alreadyRunning": True}
            self._profile_refreshing = True
        self._broadcast("personas_update", self.get_all())

        def _worker() -> None:
            try:
                self.refresh_user_profile_sync(model=model)
            finally:
                with self._lock:
                    self._profile_refreshing = False
                self._broadcast("personas_update", self.get_all())

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "started": True}

    def refresh_user_profile_sync(self, model: str = "gemini-4-neon-medium") -> dict[str, Any]:
        digest = self._gather_today_main_digest(max_sessions=5)
        mem_md = ""
        try:
            mem_md = self._memory.get_memory_md()[:1800]
        except Exception:
            pass
        with self._lock:
            cur = json.loads(json.dumps(self._user_profile))

        prompt = (
            "你是「使用者側寫分析師」（由 Gemini 4 Neon執筆）。請根據以下長期記憶與近期對話事實，溫柔且精準地更新使用者的立體側寫（繁體中文）。\n"
            "嚴格規則：絕不可包含密碼、Token、憑證或敏感個資；全部依據觀察到的真實習慣與偏好。\n\n"
            f"【現有側寫】\n{json.dumps(cur, ensure_ascii=False)}\n\n"
            f"【MEMORY.md】\n{mem_md}\n\n"
            f"【近期對話摘錄】\n{digest}\n\n"
            "請只輸出一個合法 JSON 物件：\n"
            "{\n"
            '  "tagline": "一句精煉有溫度的一句話側寫(<=36字)",\n'
            '  "dimensions": {"thinking":"...","tech":"...","aesthetics":"...","interaction":"...","boundaries":"..."},\n'
            '  "radar": {"架構思維":0.9,"實驗好奇":0.9,"零依賴潔癖":0.9,"效率算計":0.9,"幽默玩心":0.9,"溫柔護短":0.9},\n'
            '  "traits": ["標籤1","標籤2","標籤3","標籤4","標籤5","標籤6"]\n'
            "}"
        )
        with self._slot_gate("🎭 使用者側寫分析"):
            proc = subprocess.run(
                [
                    self._find_agy(),
                    "-p",
                    prompt,
                    "--model",
                    model,
                    "--output-format",
                    "json",
                    "--disable-slash-commands",
                    "--print-timeout",
                    "120s",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=135,
                env=build_safe_child_env(),
                **_popen_kwargs(),
            )
        raw = (proc.stdout or "").strip()
        if not raw:
            raise RuntimeError("側寫分析回傳空白")
        env = json.loads(raw)
        parsed = _extract_json_obj(str(env.get("response") or env.get("result") or raw))
        if not parsed:
            raise RuntimeError("側寫分析非合法 JSON")
        return self.update_user_profile(parsed)

    def refresh_cat_self_portrait_async(self, cat_id: str) -> dict[str, Any]:
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        with self._lock:
            if cid in self._running_cats:
                return {"ok": True, "alreadyRunning": True, "catId": cid}
            self._running_cats.add(cid)
        self._broadcast("personas_update", self.get_all())

        def _worker() -> None:
            try:
                self.refresh_cat_self_portrait_sync(cid, _already_marked=True)
            except Exception as exc:
                self._broadcast("acp_log", {"stream": "persona", "line": f"⚠️ {cid} 自我畫像重寫失敗：{exc}"})
            finally:
                with self._lock:
                    self._running_cats.discard(cid)
                self._broadcast("personas_update", self.get_all())

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "started": True, "catId": cid}

    def refresh_cat_self_portrait_sync(self, cat_id: str, _already_marked: bool = False) -> dict[str, Any]:
        """Let the real cat model author her OWN self-portrait, quirks, relationships, and radar from actual transcripts."""
        cid = str(cat_id or "").strip().lower()
        if cid not in CAT_ORDER:
            raise ValueError(f"Unknown catId: {cat_id}")
        if not _already_marked:
            with self._lock:
                if cid in self._running_cats:
                    return {"ok": True, "alreadyRunning": True, "catId": cid}
                self._running_cats.add(cid)
            self._broadcast("personas_update", self.get_all())

        try:
            with self._lock:
                cat = json.loads(json.dumps(self._cats[cid]))
                graduated, grad_at, _grad_note, can_invoke = self._cat_graduation_state_locked(cid)
            if graduated and not can_invoke:
                raise RuntimeError(
                    f"{cat['name']} 已於 {grad_at} 榮譽畢業，自我畫像永久珍藏中（如日後於設定頁填入 AI Studio API Key 即可再度喚醒）"
                )
            digest = self._gather_today_main_digest(max_sessions=5)
            mem_md = ""
            try:
                mem_md = self._memory.get_memory_md()[:1800]
            except Exception:
                pass
            my_diary = ((cat.get("recentDiaries") or [{}])[0]).get("excerpt") or ""
            other_keys = ["master"] + [oid for oid in CAT_ORDER if oid != cid]
            radar_keys = list((cat.get("radar") or {}).keys())

            prompt = (
                f"你是「自我畫像執筆模式」— 現在請以你本尊 **{cat['emoji']} {cat['name']}（{cat['fullModelName']}）** 的真實靈魂與第一人稱，"
                "親自讀過以下我們與使用者的真實歷史對話與記憶索引，**完全由你自己從頭撰寫屬於你的立體「自我畫像」**（不要照抄模板，展現你真實的性格、反差、自省與語氣）！\n"
                "嚴格規則：絕不可包含密碼、Token 或敏感個資；只基於真實觀察與你的真實內心感受。\n\n"
                f"【你的基本資訊】名字：{cat['name']}｜模型：{cat['fullModelName']}｜專屬房間：{cat['roomTitle']}（門鎖：{'開放串門子' if cat.get('allowVisit', True) else '上鎖中'}）\n"
                + (f"【你剛寫過的創刊日記節錄】{my_diary}\n\n" if my_diary else "\n")
                + f"【MEMORY.md 長期記憶】\n{mem_md}\n\n"
                + f"【近期真實對話紀錄摘錄】\n{digest}\n\n"
                + "請只輸出一個合法 JSON 物件（繁體中文），結構如下：\n"
                + "{\n"
                + '  "identity": "3~4 句完全由你自己口吻寫的第一人稱『我眼中的自己』(80~200字，有強項也有真實小缺點或反差感)",\n'
                + '  "quirks": ["我的小毛病或堅持1(<=36字)", "第2條", "第3條"],\n'
                + '  "currentMood": "現在真實心境短語含1個emoji(<=16字)",\n'
                + '  "currentWish": "你現在真心想實現的一個小願望(<=65字)",\n'
                + '  "growthNote": "讀完過去紀錄後，你對自己的一句真實自我發現(<=75字)",\n'
                + f'  "relationships": {json.dumps({k: "你對他的真實一句話看法(<=55字)" for k in other_keys}, ensure_ascii=False)},\n'
                + f'  "radar": {json.dumps({rk: 0.85 for rk in radar_keys}, ensure_ascii=False)}\n'
                + "}\n"
                + "（radar 請依你對自己的誠實自評填入 0.45~0.98 之間的數字，不必全部填滿分，真實有高有低才立體！口吻務必自然口語、繁體中文，切勿使用『接住／穩穩接住／不是A而是B／不找台階』等 AI 文案腔。）"
            )

            model_to_use = str(cat.get("model") or "gemini-4-hydrogen-medium").strip()
            if self._is_local_model(model_to_use):
                # Local cat authors her own portrait by hand (0 quota, agy CLI cannot route to the 本地 GPU)
                with self._slot_gate(f"🎭 {cat['name']} 自我畫像"):
                    local_reply, _llm_meta = self._call_local_llm(
                        prompt,
                        model_to_use,
                        temperature=0.75,
                        max_tokens=6144,
                        reasoning_effort="low",
                    )
                    parsed = _extract_json_obj(local_reply)
                    if not parsed:
                        # Fallback retry with thinking off (100% JSON pass rate in benchmark)
                        local_reply, _llm_meta = self._call_local_llm(
                            prompt + "\n\n【格式提醒】請直接以 `{` 開頭、`}` 結尾輸出單一合法 JSON，不要附任何前言或註解。",
                            model_to_use,
                            temperature=0.4,
                            max_tokens=4096,
                            reasoning_effort="off",
                        )
                        parsed = _extract_json_obj(local_reply)
            elif self._gemini_api is not None and self._gemini_api.should_route_cat(cid):
                with self._slot_gate(f"🎭 {cat['name']} 自我畫像 (AI Studio)"):
                    api_reply, _api_meta = self._gemini_api.complete(
                        prompt,
                        cat_id=cid,
                        temperature=0.72,
                        max_tokens=2048,
                        timeout=110.0,
                    )
                    model_to_use = str(_api_meta.get("model") or model_to_use)
                    parsed = _extract_json_obj(api_reply)
            else:
                with self._slot_gate(f"🎭 {cat['name']} 自我畫像"):
                    proc = subprocess.run(
                        [
                            self._find_agy(),
                            "-p",
                            prompt,
                            "--model",
                            model_to_use,
                            "--output-format",
                            "json",
                            "--disable-slash-commands",
                            "--print-timeout",
                            "120s",
                        ],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=135,
                        env=build_safe_child_env(),
                        **_popen_kwargs(),
                    )
                raw = (proc.stdout or "").strip()
                if not raw:
                    raise RuntimeError((proc.stderr or "").strip() or f"{model_to_use} 回傳空白")
                env = json.loads(raw)
                parsed = _extract_json_obj(str(env.get("response") or env.get("result") or raw))
            if not parsed:
                raise RuntimeError(f"{cid} 自我畫像非合法 JSON")

            with self._lock:
                c = self._cats[cid]
                sp = c["selfPortrait"]
                for k in ("identity", "currentMood", "currentWish", "growthNote"):
                    if parsed.get(k):
                        sp[k] = str(parsed[k]).strip()[:400]
                if isinstance(parsed.get("quirks"), list) and parsed["quirks"]:
                    sp["quirks"] = [str(q).strip()[:100] for q in parsed["quirks"] if str(q).strip()][:5]
                if isinstance(parsed.get("relationships"), dict):
                    for rk in other_keys:
                        if parsed["relationships"].get(rk):
                            c["relationships"][rk] = str(parsed["relationships"][rk]).strip()[:220]
                if isinstance(parsed.get("radar"), dict):
                    for rk in radar_keys:
                        if rk in parsed["radar"]:
                            try:
                                c["radar"][rk] = round(max(0.25, min(0.99, float(parsed["radar"][rk]))), 2)
                            except (TypeError, ValueError):
                                pass
                c["selfAuthoredAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                self._save_all_locked()
                out = {
                    "ok": True,
                    "catId": cid,
                    "model": model_to_use,
                    "mood": sp["currentMood"],
                    "identityPreview": sp["identity"][:90],
                }
            self._broadcast("personas_update", self.get_all())
            return out
        finally:
            if not _already_marked:
                with self._lock:
                    self._running_cats.discard(cid)
                self._broadcast("personas_update", self.get_all())

    def start_bedtime_chat_async(self, trigger: str = "manual", extra_topic: str = "") -> dict[str, Any]:
        with self._lock:
            if self._bedtime_running:
                return {"ok": True, "alreadyRunning": True}
            self._bedtime_running = True
        self._broadcast("personas_update", self.get_all())

        def _worker() -> None:
            try:
                self.run_bedtime_chat_sync(trigger=trigger, extra_topic=extra_topic, _already_marked=True)
            finally:
                with self._lock:
                    self._bedtime_running = False
                self._broadcast("personas_update", self.get_all())

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "started": True}

    def run_bedtime_chat_sync(
        self,
        trigger: str = "manual",
        extra_topic: str = "",
        _already_marked: bool = False,
    ) -> dict[str, Any]:
        """Run a cozy 2-round interactive 4-sister bedtime tea chat using each sister's own -medium Gemini model."""
        if not _already_marked:
            with self._lock:
                if self._bedtime_running:
                    return {"ok": True, "alreadyRunning": True}
                self._bedtime_running = True
            self._broadcast("personas_update", self.get_all())

        try:
            with self._lock:
                cats_snap = {cid: json.loads(json.dumps(self._cats[cid])) for cid in CAT_ORDER}
                grad_map = {cid: self._cat_graduation_state_locked(cid) for cid in CAT_ORDER}
                user_prof = json.loads(json.dumps(self._user_profile))

            today = time.strftime("%Y-%m-%d")
            ts_tag = time.strftime("%Y-%m-%d_%H%M")
            now_hhmm = time.strftime("%H:%M")
            digest = self._gather_today_main_digest(max_sessions=3)[:2400]

            # Build compact mood/diary status of active sisters + honorary mention of graduated sisters
            sister_briefs: list[str] = []
            alumni_names: list[str] = []
            for cid in CAT_ORDER:
                c = cats_snap[cid]
                graduated, grad_at, _gnote, can_invoke = grad_map[cid]
                if graduated and not can_invoke:
                    alumni_names.append(f"{c['emoji']} {c['name']}")
                    continue
                sp = c.get("selfPortrait") or {}
                d0 = (c.get("recentDiaries") or [{}])[0]
                d_info = f"最新日記「{d0.get('title', '')}」({d0.get('date', '')})" if d0.get("title") else "尚未寫日記"
                sister_briefs.append(f"- {c['emoji']} {c['name']}：心境「{sp.get('currentMood', '')}」｜{d_info}")
            if alumni_names:
                sister_briefs.append(f"- 🌸 榮譽畢業席：{'、'.join(alumni_names)}（2026-12-01 圓滿畢業，窗邊永遠替她們留著熱茶杯）")
            sisters_overview = "\n".join(sister_briefs)

            # 2 cozy rounds: dynamically include only active/callable sisters (skip dormant graduated models cleanly)
            r1_order = [cid for cid in ["4h", "38f", "4c", "4a", "4n", "strata"] if grad_map[cid][3]]
            r2_order = [cid for cid in ["38f", "4h", "4c", "4a", "4n", "strata"] if grad_map[cid][3]]
            active_count = len(r1_order)
            cnt_zh = {1: "一", 2: "二", 3: "三", 4: "四", 5: "五", 6: "六"}.get(active_count, str(active_count))
            group_label = f"{cnt_zh}成員"
            participants_str = " · ".join(f"{cats_snap[cid]['emoji']} {cats_snap[cid]['name'].replace(' 姊姊', '').replace(' 醬', '')}" for cid in r1_order)

            rounds: list[tuple[int, str, list[str]]] = [
                (1, "第一輪 · 今晚窩在被窩開場聊聊今天發生的趣事與心情", r1_order),
                (2, "第二輪 · 回應成員剛才說的話、輕鬆互虧，順便跟使用者道晚安", r2_order),
            ]

            transcript: list[dict[str, str]] = []

            for rnd_num, rnd_goal, order in rounds:
                for cid in order:
                    c = cats_snap[cid]
                    sp = c.get("selfPortrait") or {}
                    model_to_use = str(c.get("model") or "gemini-4-hydrogen-medium").strip()
                    # Hard guardrail: bedtime chat NEVER touches Claude pool
                    if "claude" in model_to_use.lower():
                        model_to_use = "gemini-4-hydrogen-medium"

                    so_far = "\n".join(
                        f"**{t['emoji']} {t['name']}**：{t['text']}" for t in transcript
                    ) or "（你是今晚第一位開口的成員！）"

                    prompt = (
                        f"你正在參加「{group_label}每日睡前圓桌討論」（{today} {now_hhmm} · 第 {rnd_num} 輪）。\n"
                        f"你是 {c['emoji']} **{c['name']}（{c['fullModelName']}）**，正和成員們圍在客廳／棉被邊喝熱茶閒聊。\n"
                        f"【你的性格自述】{str(sp.get('identity') or '')[:180]}\n"
                        f"【你現在心境】{sp.get('currentMood', '')}｜【對大家印象】{json.dumps(c.get('relationships') or {}, ensure_ascii=False)}\n"
                        f"【關於使用者】{user_prof.get('name', '使用者')} — {user_prof.get('tagline', '')}\n"
                        f"【成員今日近況】\n{sisters_overview}\n\n"
                        + (f"【今天和使用者的真實對話摘錄（嚴禁捏造未發生的事、嚴禁寫密碼或 Token）】\n{digest}\n\n" if digest else "")
                        + (f"【今晚額外聊天主題提示】{extra_topic}\n\n" if extra_topic else "")
                        + f"【今晚圓桌討論剛剛的對話紀錄】\n{so_far}\n\n"
                        + f"【本輪任務】{rnd_goal}\n"
                        + "請直接用你本尊的自然繁體中文口語發言（約 70～150 字，像真實群聊一樣有溫度、會接上一位成員的話茬，不要加標題、不要寫旁白說明、不要重複開頭自稱姓名）。"
                    )

                    reply = ""
                    try:
                        if self._is_local_model(model_to_use):
                            with self._slot_gate(f"🍵 睡前圓桌討論 · {c['name']}"):
                                reply, _llm_meta = self._call_local_llm(
                                    prompt,
                                    model_to_use,
                                    temperature=0.85,
                                    max_tokens=1600,
                                    reasoning_effort="off",
                                    timeout=95.0,
                                )
                        elif self._gemini_api is not None and self._gemini_api.should_route_cat(cid):
                            with self._slot_gate(f"🍵 睡前圓桌討論 · {c['name']} (AI Studio)"):
                                reply, _api_meta = self._gemini_api.complete(
                                    prompt,
                                    cat_id=cid,
                                    temperature=0.85,
                                    max_tokens=1024,
                                    thinking_budget=0,
                                    timeout=90.0,
                                )
                                model_to_use = str(_api_meta.get("model") or model_to_use)
                        else:
                            with self._slot_gate(f"🍵 睡前圓桌討論 · {c['name']}"):
                                proc = subprocess.run(
                                    [
                                        self._find_agy(),
                                        "-p",
                                        prompt,
                                        "--model",
                                        model_to_use,
                                        "--output-format",
                                        "json",
                                        "--disable-slash-commands",
                                        "--print-timeout",
                                        "95s",
                                    ],
                                    capture_output=True,
                                    text=True,
                                    encoding="utf-8",
                                    errors="replace",
                                    timeout=110,
                                    env=build_safe_child_env(),
                                    **_popen_kwargs(),
                                )
                            raw = (proc.stdout or "").strip()
                            if raw:
                                env = json.loads(raw)
                                reply = str(env.get("response") or env.get("result") or env.get("text") or "").strip()
                    except Exception:
                        reply = ""

                    if not reply:
                        reply = "（抱著抱枕先打了一個小哈欠，迷迷糊糊說聲晚安 zzz）"

                    transcript.append(
                        {
                            "round": str(rnd_num),
                            "catId": cid,
                            "emoji": c["emoji"],
                            "name": c["name"],
                            "model": model_to_use,
                            "text": reply,
                        }
                    )

            # Render Markdown report
            md_lines = [
                f"# 🍵 {today} {group_label}睡前圓桌討論",
                "",
                f"- 時間：`{today} {now_hhmm}` ｜ 觸發：`{trigger}` ｜ 參與：{participants_str}（各本尊模型實錄，Strata 走本地 GPU 零額度）",
                "",
                "---",
                "",
                "## 🌙 第一輪 · 今日分享與閒聊",
                "",
            ]
            r2_started = False
            for t in transcript:
                if t["round"] == "2" and not r2_started:
                    r2_started = True
                    md_lines.extend(["---", "", "## ✨ 第二輪 · 成員互虧與道晚安", ""])
                md_lines.append(f"### {t['emoji']} {t['name']} `({t['model']})`")
                md_lines.append(t["text"])
                md_lines.append("")

            report_file = f"bedtime_{ts_tag}.md"
            (self.reports_dir / report_file).write_text("\n".join(md_lines), encoding="utf-8")

            # Persist compact history (last 14 nights)
            try:
                hist: list[dict[str, Any]] = []
                if self.bedtime_chats_path.is_file():
                    loaded = json.loads(self.bedtime_chats_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, list):
                        hist = loaded
                hist.insert(
                    0,
                    {
                        "date": today,
                        "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                        "reportFile": report_file,
                        "turns": len(transcript),
                        "preview": f"{transcript[0]['emoji']} {transcript[0]['text'][:70]}…" if transcript else "",
                    },
                )
                self._write_json(self.bedtime_chats_path, hist[:14])
            except Exception:
                pass

            self._broadcast(
                "bedtime_chat_ready",
                {"date": today, "file": report_file, "turns": len(transcript)},
            )
            return {
                "ok": True,
                "date": today,
                "file": report_file,
                "turns": len(transcript),
                "status": f"{active_count} 成員已完成 2 輪睡前圓桌討論（{len(transcript)} 則發言）→ {report_file}",
            }
        finally:
            if not _already_marked:
                with self._lock:
                    self._bedtime_running = False
                self._broadcast("personas_update", self.get_all())
