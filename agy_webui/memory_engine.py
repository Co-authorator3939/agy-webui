"""AutoDream (4-phase sleep memory consolidation), 4-Layer Topic Notes & Memory Starfield store for AGY WebUI."""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from paths_config import ANTIGRAVITY_ROOT, BRAIN_DIR as BRAIN_ROOT
from security_utils import build_safe_child_env
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")
URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
FILE_REF_RE = re.compile(
    r"(?<![A-Za-z0-9_./:-])([A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_.-]+)*\.(?:py|js|ts|tsx|jsx|css|html|ps1|sh|bat|yml|yaml|toml|sql|json|md))\b"
)
VALID_CATEGORIES = ("project", "preference", "debug", "news", "dream")
NOTE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
MEMORY_MD_MAX_LINES = 200
MEMORY_MD_MAX_BYTES = 25_600
MAX_NOTES = 40
MAX_NOTE_CONTENT_CHARS = 24_000
DECAY_HALF_LIFE_DAYS = 14.0
DECAY_FLOOR = 0.01
RECALL_REINFORCE_COOLDOWN_SEC = 600.0


def _parse_iso_ts(raw: Any) -> float | None:
    s = str(raw or "").strip()
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        pass
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return time.mktime(time.strptime(s[:19], fmt))
        except Exception:
            continue
    return None


def compute_node_vitality(node: dict[str, Any], now_ts: float | None = None) -> dict[str, Any]:
    """Compute Ebbinghaus 14-day half-life vitality for a memory star (core nodes exempt, floor=0.01)."""
    now = float(now_ts if now_ts is not None else time.time())
    base_imp = max(0.2, min(1.0, float(node.get("importance") or 0.65)))
    recall_count = max(0, int(node.get("recallCount") or 0))
    ts_candidates = [
        t
        for t in (
            _parse_iso_ts(node.get("lastRecalledAt")),
            _parse_iso_ts(node.get("updatedAt")),
            _parse_iso_ts(node.get("createdAt")),
        )
        if t is not None
    ]
    latest_ts = max(ts_candidates) if ts_candidates else now
    age_days = max(0.0, (now - latest_ts) / 86400.0)

    if str(node.get("status") or "active").lower() == "superseded":
        return {
            "effectiveImportance": DECAY_FLOOR,
            "decayFactor": 0.0,
            "ageDays": round(age_days, 1),
            "recallCount": recall_count,
            "halfLifeDays": int(DECAY_HALF_LIFE_DAYS),
        }

    if bool(node.get("core")):
        return {
            "effectiveImportance": round(base_imp, 3),
            "decayFactor": 1.0,
            "ageDays": round(age_days, 1),
            "recallCount": recall_count,
            "halfLifeDays": int(DECAY_HALF_LIFE_DAYS),
        }

    decay_factor = 0.5 ** (age_days / DECAY_HALF_LIFE_DAYS)
    recall_boost = min(0.20, 0.045 * math.log1p(recall_count))
    eff = max(DECAY_FLOOR, min(1.0, (base_imp + recall_boost) * decay_factor))
    return {
        "effectiveImportance": round(eff, 3),
        "decayFactor": round(max(DECAY_FLOOR, min(1.0, decay_factor)), 3),
        "ageDays": round(age_days, 1),
        "recallCount": recall_count,
        "halfLifeDays": int(DECAY_HALF_LIFE_DAYS),
    }
CATEGORY_LABELS = {
    "preference": "使用者偏好與習慣",
    "project": "專案與架構",
    "debug": "除錯與避坑教訓",
    "dream": "夢境洞察",
    "news": "近期資訊與新聞",
}
DEFAULT_SEED_NOTE_SPECS = {
    "preference": ("master_preferences", "使用者偏好與互動習慣", "記錄互動風格、審美偏好、常用習慣與個人偏愛設定"),
    "project": ("project_architecture", "專案架構與系統部署", "記錄專案結構、核心模組、部署環境與演進路線"),
    "debug": ("debug_lessons", "除錯紀錄與避坑守則", "記錄踩坑教訓、系統限制、相容性問題與已驗證解法"),
    "dream": ("dream_insights", "長期策略與夢境洞察", "記錄跨對話提煉的長期工作法、協同原則與願景規劃"),
}
SKIP_WALK_DIRS = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
    "dist",
    "build",
    ".gemini",
    "scratch",
    "data",
}
IGNORE_FILE_REFS = {
    "memory.md",
    "user_profile.md",
    "graph.json",
    "cats.json",
    "schedules.json",
    "user_profile.json",
    "sessions_meta.json",
    "transcript.jsonl",
    "transcript_full.jsonl",
    "conversation_summaries.db",
    "package.json",
    "tsconfig.json",
    "skill.md",
}
CODE_SAMPLE_EXTS = {".py", ".js", ".ts", ".css", ".html", ".md", ".ps1", ".sh", ".yml", ".yaml", ".json"}
MAX_ACTIVE_NODES = 120
MAX_SUPERSEDED_NODES = 60

CATEGORY_ANGLES = {
    "project": (0.4, 0.2),
    "preference": (2.1, 0.5),
    "debug": (3.7, -0.3),
    "news": (5.1, -0.4),
    "dream": (1.2, -0.6),
}

DEFAULT_NEWS_TOPICS = [
    "AI 大模型 Gemini Claude OpenAI",
    "NVIDIA GPU 地端 AI 開源模型",
    "台灣科技 軟體工程 開發工具",
]


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _extract_json_block(text: str) -> dict[str, Any] | None:
    s = (text or "").strip()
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


def _hash_pos(node_id: str, category: str) -> tuple[float, float, float]:
    """Deterministic 3D spherical nebula cluster position for a memory star."""
    h = 2166136261
    for ch in node_id:
        h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    u1 = ((h & 0xFFFF) / 65535.0) - 0.5
    u2 = (((h >> 16) & 0xFFFF) / 65535.0) - 0.5
    base_theta, base_phi = CATEGORY_ANGLES.get(category, (0.0, 0.0))
    theta = base_theta + u1 * 1.45
    phi = base_phi + u2 * 1.15
    radius = 125.0 + ((h % 100) / 100.0) * 95.0
    x = radius * math.cos(phi) * math.cos(theta)
    y = radius * math.sin(phi)
    z = radius * math.cos(phi) * math.sin(theta)
    return round(x, 2), round(y, 2), round(z, 2)


def _is_superseded(node: dict[str, Any]) -> bool:
    return str(node.get("status") or "active").lower() == "superseded"


def _extract_file_refs(text: str) -> list[str]:
    """Extract plausible workspace source-file references from node text (0-Token)."""
    cleaned = URL_RE.sub(" ", text or "")
    found: list[str] = []
    seen: set[str] = set()
    for m in FILE_REF_RE.finditer(cleaned):
        ref = m.group(1).strip("./").replace("\\", "/")
        low = ref.lower()
        base = low.rsplit("/", 1)[-1]
        if base in IGNORE_FILE_REFS or low in IGNORE_FILE_REFS:
            continue
        stem = base.rsplit(".", 1)[0]
        if not stem or stem.isdigit() or len(stem) < 2:
            continue
        if low not in seen:
            seen.add(low)
            found.append(ref)
    return found[:12]


def _sanitize_note_slug(raw: str) -> str:
    """Validate and normalize a topic note slug (strictly lowercase [a-z0-9_-], reject path traversal)."""
    s = str(raw or "").strip().lower()
    if ".." in s or "/" in s or "\\" in s:
        raise ValueError("筆記代碼不可包含路徑符號（/、\\ 或 ..）")
    if s.endswith(".md"):
        s = s[:-3]
    s = re.sub(r"\s+", "_", s)
    s = re.sub(r"[^a-z0-9_-]", "", s).strip("_-")
    s = re.sub(r"[_-]{2,}", "_", s)[:48]
    if not s or not NOTE_SLUG_RE.match(s):
        raise ValueError("筆記代碼須為英文小寫、數字、底線或連字號（例如 project_architecture）")
    if s in {"con", "prn", "aux", "nul", "memory", "graph"}:
        raise ValueError(f"筆記代碼不可使用保留字：{s}")
    return s


def _parse_note_markdown(raw_text: str, fallback_slug: str) -> dict[str, Any]:
    """Parse lightweight YAML-like frontmatter + markdown body without third-party dependencies."""
    text = (raw_text or "").replace("\r\n", "\n")
    meta: dict[str, str] = {}
    body = text
    if text.startswith("---\n"):
        end_idx = text.find("\n---\n", 4)
        if end_idx > 0:
            header = text[4:end_idx]
            body = text[end_idx + 5 :].lstrip("\n")
            for ln in header.splitlines():
                if ":" not in ln:
                    continue
                k, v = ln.split(":", 1)
                meta[k.strip().lower()] = v.strip()
    title = (meta.get("title") or "").strip()
    if not title:
        for ln in body.splitlines():
            s = ln.strip()
            if s.startswith("# "):
                title = s[2:].strip()
                break
    if not title:
        title = fallback_slug.replace("_", " ").replace("-", " ").title()
    summary = (meta.get("summary") or "").strip()
    if not summary:
        for ln in body.splitlines():
            s = ln.strip().lstrip("-*# ").strip()
            if s and not s.startswith("```"):
                summary = s[:90]
                break
    raw_tags = meta.get("tags") or ""
    tags = [t.strip().lstrip("#")[:24] for t in re.split(r"[,，\s]+", raw_tags) if t.strip()][:8]
    cat = (meta.get("category") or "project").strip().lower()
    if cat not in VALID_CATEGORIES:
        cat = "project"
    updated_at = (meta.get("updatedat") or meta.get("updated_at") or "").strip()
    return {
        "title": title[:80],
        "summary": summary[:140],
        "tags": tags,
        "category": cat,
        "updatedAt": updated_at,
        "content": body.rstrip() + ("\n" if body.strip() else ""),
    }


def _format_note_markdown(
    *,
    title: str,
    summary: str,
    tags: list[str],
    category: str,
    updated_at: str,
    content: str,
) -> str:
    clean_title = re.sub(r"[\r\n]+", " ", str(title or "").strip())[:80]
    clean_summary = re.sub(r"[\r\n]+", " ", str(summary or "").strip())[:140]
    clean_tags = ", ".join(re.sub(r"[\r\n,]+", "", str(t).strip().lstrip("#"))[:24] for t in (tags or []) if str(t).strip())
    clean_cat = category if category in VALID_CATEGORIES else "project"
    body = (content or "").replace("\r\n", "\n").strip()
    header = [
        "---",
        f"title: {clean_title}",
        f"summary: {clean_summary}",
        f"tags: {clean_tags}",
        f"category: {clean_cat}",
        f"updatedAt: {updated_at}",
        "---",
        "",
    ]
    if body:
        header.append(body)
        header.append("")
    return "\n".join(header)


class MemoryEngine:
    """Manages 4-layer memory: MEMORY.md index (L1), Starfield graph (L2), Topic Notes (L3), and AutoDream (L4)."""

    def __init__(
        self,
        data_dir: Path,
        find_agy_fn: Callable[[], str],
        broadcast_fn: Callable[[str, Any], None],
        workspace_root: Path | str | None = None,
        local_llm: Any = None,
    ) -> None:
        self.data_dir = data_dir
        self.mem_dir = data_dir / "memory"
        self.mem_dir.mkdir(parents=True, exist_ok=True)
        self.notes_dir = self.mem_dir / "notes"
        self.notes_dir.mkdir(parents=True, exist_ok=True)
        self.graph_path = self.mem_dir / "graph.json"
        self.md_path = self.mem_dir / "MEMORY.md"
        self._find_agy = find_agy_fn
        self._broadcast = broadcast_fn
        self._local_llm = local_llm
        self._slot_gate: Callable[[str], Any] = lambda _lbl: contextlib.nullcontext()
        self.workspace_root = Path(workspace_root).resolve() if workspace_root else data_dir.parent.parent.resolve()
        self._exclude_sessions_fn: Callable[[], set[str]] = lambda: set()
        self._lock = threading.Lock()
        self._dream_lock = threading.Lock()
        self._dream_state: dict[str, Any] = {
            "running": False,
            "phase": "idle",
            "message": "",
            "lastDreamAt": None,
            "lastError": None,
        }
        self._graph = self._load_graph()
        with self._lock:
            if not self._graph.get("notesInitialized") and not list(self.notes_dir.glob("*.md")):
                active_nodes = [n for n in (self._graph.get("nodes") or []) if not _is_superseded(n)]
                if active_nodes:
                    self._seed_default_notes_locked(overwrite=False)
                    self._graph["notesInitialized"] = True
                    self._save_graph_locked()
            if not self.md_path.is_file():
                self._write_memory_md_locked()

    def _default_graph(self) -> dict[str, Any]:
        return {
            "version": 3,
            "nodes": [],
            "edges": [],
            "dreams": [],
            "recommendedNewsTopics": list(DEFAULT_NEWS_TOPICS),
            "dreamModel": "gemini-4-neon",
            "lastDreamAt": None,
            "lastDreamMtime": 0.0,
            "lastRealityCheck": None,
            "notesInitialized": False,
        }

    def _load_graph(self) -> dict[str, Any]:
        if not self.graph_path.is_file():
            return self._default_graph()
        try:
            raw = json.loads(self.graph_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                g = self._default_graph()
                g.update(raw)
                self._dream_state["lastDreamAt"] = g.get("lastDreamAt")
                return g
        except Exception:
            pass
        return self._default_graph()

    def _save_graph_locked(self) -> None:
        tmp = self.graph_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._graph, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.graph_path)
        self._write_memory_md_locked()

    def _note_path_for_slug(self, slug: str) -> Path:
        clean = _sanitize_note_slug(slug)
        base = self.notes_dir.resolve()
        target = (base / f"{clean}.md").resolve()
        if target.parent != base:
            raise ValueError("無效的筆記路徑")
        return target

    def _note_rel_path(self, path: Path) -> str:
        try:
            return path.resolve().relative_to(self.workspace_root).as_posix()
        except ValueError:
            return f"memory/notes/{path.name}"

    def _read_note_file(self, path: Path, include_content: bool = False) -> dict[str, Any]:
        raw = path.read_text(encoding="utf-8", errors="replace")
        slug = path.stem.lower()
        parsed = _parse_note_markdown(raw, slug)
        st = path.stat()
        updated = parsed["updatedAt"] or time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(st.st_mtime))
        body = parsed["content"]
        line_cnt = len(body.splitlines()) if body.strip() else 0
        item: dict[str, Any] = {
            "slug": slug,
            "file": path.name,
            "relPath": self._note_rel_path(path),
            "title": parsed["title"],
            "summary": parsed["summary"],
            "tags": parsed["tags"],
            "category": parsed["category"],
            "updatedAt": updated,
            "sizeBytes": len(raw.encode("utf-8")),
            "lineCount": line_cnt,
        }
        if include_content:
            item["content"] = body
        return item

    def _list_notes_locked(self, include_content: bool = False) -> list[dict[str, Any]]:
        if not self.notes_dir.is_dir():
            return []
        notes: list[dict[str, Any]] = []
        for p in sorted(self.notes_dir.glob("*.md")):
            if not p.is_file():
                continue
            try:
                notes.append(self._read_note_file(p, include_content=include_content))
            except Exception:
                continue
        notes.sort(key=lambda n: (n.get("updatedAt") or "", n.get("slug") or ""), reverse=True)
        return notes[:MAX_NOTES]

    def _seed_default_notes_locked(self, overwrite: bool = False) -> list[str]:
        """Group active Layer 2 memory stars into clean initial Layer 3 topic notes without touching existing files."""
        all_nodes = self._graph.get("nodes") or []
        active_nodes = [n for n in all_nodes if not _is_superseded(n)]
        if not active_nodes:
            return []
        by_cat: dict[str, list[dict[str, Any]]] = {}
        for n in active_nodes:
            cat = str(n.get("category") or "dream").lower()
            by_cat.setdefault(cat, []).append(n)
        created: list[str] = []
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
        today = time.strftime("%Y-%m-%d")
        for cat, (slug, title, default_summary) in DEFAULT_SEED_NOTE_SPECS.items():
            group = by_cat.get(cat) or []
            if not group:
                continue
            path = self._note_path_for_slug(slug)
            if path.is_file() and not overwrite:
                continue
            group.sort(key=lambda x: (not bool(x.get("core")), -(float(x.get("importance") or 0.5))))
            all_tags: list[str] = []
            lines = [f"# {title}", "", f"> 初始由記憶星海整併建立（{today}），後續可自由補充詳細背景、指令、路徑與決策紀錄。", ""]
            for n in group:
                star = "⭐ " if n.get("core") else ""
                lines.append(f"## {star}{n.get('label')}")
                lines.append("")
                lines.append(str(n.get("summary") or "").strip())
                ntags = [str(t).strip() for t in (n.get("tags") or []) if str(t).strip()]
                if ntags:
                    lines.append("")
                    lines.append("標籤：" + " ".join(f"`#{t}`" for t in ntags[:6]))
                    for t in ntags:
                        if t not in all_tags and len(all_tags) < 6:
                            all_tags.append(t)
                lines.append("")
            top_labels = "、".join(str(n.get("label") or "") for n in group[:3] if n.get("label"))
            summary = f"{default_summary}（含 {top_labels} 等 {len(group)} 項）"[:130] if top_labels else default_summary
            md_txt = _format_note_markdown(
                title=title,
                summary=summary,
                tags=all_tags,
                category=cat,
                updated_at=now_iso,
                content="\n".join(lines),
            )
            tmp = path.with_suffix(".tmp")
            tmp.write_text(md_txt, encoding="utf-8")
            tmp.replace(path)
            created.append(slug)
        return created

    def _append_note_entry_locked(
        self,
        slug: str,
        entry_text: str,
        *,
        title: str = "",
        summary: str = "",
        tags: list[str] | None = None,
        category: str = "project",
        date_str: str = "",
    ) -> dict[str, Any] | None:
        clean_entry = str(entry_text or "").strip()
        if not clean_entry:
            return None
        clean_slug = _sanitize_note_slug(slug)
        path = self._note_path_for_slug(clean_slug)
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
        day = date_str or time.strftime("%Y-%m-%d")
        clean_cat = category if category in VALID_CATEGORIES else "project"
        new_tags = [str(t).strip().lstrip("#")[:24] for t in (tags or []) if str(t).strip()][:8]

        if path.is_file():
            cur = self._read_note_file(path, include_content=True)
            body = cur.get("content") or ""
            # Deduplicate: skip if the exact sentence/bullet core is already in the note
            norm_entry = re.sub(r"\s+", " ", clean_entry).strip().lower()
            norm_body = re.sub(r"\s+", " ", body).lower()
            if len(norm_entry) >= 12 and norm_entry[:48] in norm_body:
                return cur
            bullet = clean_entry if clean_entry.startswith(("-", "*", "#")) else f"- [{day}] {clean_entry}"
            merged_body = (body.rstrip() + "\n" + bullet + "\n")[-MAX_NOTE_CONTENT_CHARS:]
            merged_tags = list(dict.fromkeys((cur.get("tags") or []) + new_tags))[:8]
            final_title = (title or cur.get("title") or clean_slug).strip()[:80]
            final_summary = (summary or cur.get("summary") or clean_entry[:90]).strip()[:140]
            final_cat = cur.get("category") or clean_cat
        else:
            final_title = (title or clean_slug.replace("_", " ").title()).strip()[:80]
            final_summary = (summary or clean_entry[:90]).strip()[:140]
            merged_tags = new_tags
            final_cat = clean_cat
            bullet = clean_entry if clean_entry.startswith(("-", "*", "#")) else f"- [{day}] {clean_entry}"
            merged_body = f"# {final_title}\n\n{bullet}\n"

        md_txt = _format_note_markdown(
            title=final_title,
            summary=final_summary,
            tags=merged_tags,
            category=final_cat,
            updated_at=now_iso,
            content=merged_body,
        )
        tmp = path.with_suffix(".tmp")
        tmp.write_text(md_txt, encoding="utf-8")
        tmp.replace(path)
        return self._read_note_file(path, include_content=False)

    def _fit_memory_md_budget(self, lines: list[str]) -> str:
        """Enforce Claude-style Layer 1 hard cap: <= 200 lines AND <= 25 KB."""
        note_line = "> *(索引已達 200 行／25 KB 上限，完整詳情請展開 Layer 3 主題筆記 `memory/notes/*.md`)*"
        note_bytes = len((note_line + "\n").encode("utf-8"))
        capped = list(lines[:MEMORY_MD_MAX_LINES])
        truncated = len(lines) > MEMORY_MD_MAX_LINES
        text = "\n".join(capped) + "\n"
        if len(text.encode("utf-8")) > MEMORY_MD_MAX_BYTES:
            truncated = True
        if truncated:
            max_body_lines = MEMORY_MD_MAX_LINES - 1
            max_body_bytes = MEMORY_MD_MAX_BYTES - note_bytes
            capped = capped[:max_body_lines]
            text = "\n".join(capped) + "\n"
            while len(text.encode("utf-8")) > max_body_bytes and len(capped) > 12:
                capped.pop()
                text = "\n".join(capped) + "\n"
            capped.append(note_line)
            text = "\n".join(capped) + "\n"
        return text

    def _write_memory_md_locked(self) -> None:
        all_nodes = self._graph.get("nodes") or []
        active_nodes = [n for n in all_nodes if not _is_superseded(n)]
        superseded_count = len(all_nodes) - len(active_nodes)
        now_ts = time.time()
        nodes = sorted(
            active_nodes,
            key=lambda n: (
                not bool(n.get("core")),
                -compute_node_vitality(n, now_ts)["effectiveImportance"],
                -(_parse_iso_ts(n.get("lastRecalledAt") or n.get("updatedAt")) or 0.0),
            ),
        )
        notes = self._list_notes_locked(include_content=False)

        lines = [
            "# MEMORY.md — AGY 四層長期記憶索引（Layer 1）",
            "",
            f"- 記憶狀態：{len(notes)} 本主題筆記（L3）｜ {len(nodes)} 顆活躍星（L2，歷史淡出 {superseded_count}）",
            "- 使用方式：此檔為輕量目錄（<=200行）。需要深入細節時，請直接讀取對應主題筆記 `notes/*.md`；需要原始對話證據時再以 `rg` 搜尋紀錄。",
            "",
        ]

        # Layer 3 Topic Notes Index (always prioritized right at the top!)
        if notes:
            lines.append("## 📚 主題筆記索引（Layer 3 · 按需展開）")
            for nt in notes[:28]:
                tags_s = " ".join(f"`#{t}`" for t in (nt.get("tags") or [])[:3])
                meta_s = f"{nt.get('lineCount', 0)}行"
                summary_s = str(nt.get("summary") or "").strip()
                lines.append(
                    f"- **{nt['title']}** (`{nt['relPath']}`, {meta_s})：{summary_s} {tags_s}".rstrip()
                )
            lines.append("")

        # Layer 2 Memory Starfield Digest
        by_cat: dict[str, list[dict[str, Any]]] = {}
        for n in nodes:
            by_cat.setdefault(n.get("category") or "dream", []).append(n)
        for cat in ("preference", "project", "debug", "dream", "news"):
            group = by_cat.get(cat) or []
            if not group:
                continue
            lines.append(f"## {CATEGORY_LABELS.get(cat, cat)}")
            for n in group[:20]:
                star = "⭐ " if n.get("core") else ""
                tags = " ".join(f"`#{t}`" for t in (n.get("tags") or [])[:4])
                lines.append(f"- {star}**{n.get('label')}**：{n.get('summary')} {tags}".rstrip())
            lines.append("")

        # Layer 4 Transcripts Pointer + News Topics
        lines.append("## 🔎 原始對話溯源（Layer 4 · 按需搜尋）")
        lines.append("- 雲端對話原始紀錄：`~/.gemini/antigravity-cli/brain/<session-id>/.system_generated/logs/transcript.jsonl`")
        lines.append("- 本地對話原始紀錄：`agy_webui/data/local_chats/<session-id>.json`（可用 `rg` 快速檢索關鍵字）")
        lines.append("")

        topics = self._graph.get("recommendedNewsTopics") or DEFAULT_NEWS_TOPICS
        lines.append("## 🏷️ AI 助手判斷的關注新聞方向")
        for t in topics[:6]:
            lines.append(f"- {t}")
        lines.append("")

        content = self._fit_memory_md_budget(lines)
        tmp = self.md_path.with_suffix(".tmp")
        tmp.write_text(content, encoding="utf-8")
        tmp.replace(self.md_path)

    def get_memory_md_stats(self) -> dict[str, Any]:
        md = self.get_memory_md()
        line_cnt = len(md.splitlines())
        byte_cnt = len(md.encode("utf-8"))
        return {
            "lines": line_cnt,
            "maxLines": MEMORY_MD_MAX_LINES,
            "bytes": byte_cnt,
            "maxBytes": MEMORY_MD_MAX_BYTES,
        }

    def list_notes(self) -> dict[str, Any]:
        with self._lock:
            notes = self._list_notes_locked(include_content=False)
            stats = self._memory_md_stats_locked()
        return {"ok": True, "notes": notes, "count": len(notes), "memoryMdStats": stats}

    def _memory_md_stats_locked(self) -> dict[str, Any]:
        if not self.md_path.is_file():
            self._write_memory_md_locked()
        md = self.md_path.read_text(encoding="utf-8", errors="replace")
        return {
            "lines": len(md.splitlines()),
            "maxLines": MEMORY_MD_MAX_LINES,
            "bytes": len(md.encode("utf-8")),
            "maxBytes": MEMORY_MD_MAX_BYTES,
        }

    def get_note(self, slug: str) -> dict[str, Any]:
        path = self._note_path_for_slug(slug)
        with self._lock:
            if not path.is_file():
                raise ValueError(f"找不到主題筆記：{slug}")
            note = self._read_note_file(path, include_content=True)
        return {"ok": True, "note": note}

    def save_note(self, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("筆記資料格式錯誤")
        raw_slug = str(data.get("slug") or "").strip()
        title = str(data.get("title") or "").strip()[:80]
        if not raw_slug and title:
            raw_slug = re.sub(r"[^a-z0-9_-]", "", title.lower().replace(" ", "_"))[:36] or f"note_{int(time.time())}"
        slug = _sanitize_note_slug(raw_slug)
        if not title:
            title = slug.replace("_", " ").replace("-", " ").title()
        content = str(data.get("content") or "")[:MAX_NOTE_CONTENT_CHARS]
        summary = str(data.get("summary") or "").strip()[:140]
        if not summary:
            for ln in content.splitlines():
                s = ln.strip().lstrip("-*# ").strip()
                if s and not s.startswith("```"):
                    summary = s[:90]
                    break
        raw_tags = data.get("tags")
        if isinstance(raw_tags, str):
            tags = [t.strip().lstrip("#")[:24] for t in re.split(r"[,，\s]+", raw_tags) if t.strip()][:8]
        elif isinstance(raw_tags, list):
            tags = [str(t).strip().lstrip("#")[:24] for t in raw_tags if str(t).strip()][:8]
        else:
            tags = []
        cat = str(data.get("category") or "project").strip().lower()
        if cat not in VALID_CATEGORIES:
            cat = "project"
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
        path = self._note_path_for_slug(slug)

        with self._lock:
            existing_files = list(self.notes_dir.glob("*.md"))
            if not path.is_file() and len(existing_files) >= MAX_NOTES:
                raise ValueError(f"主題筆記數量已達上限（{MAX_NOTES} 本），請先合併或刪除舊筆記")
            md_txt = _format_note_markdown(
                title=title,
                summary=summary,
                tags=tags,
                category=cat,
                updated_at=now_iso,
                content=content,
            )
            tmp = path.with_suffix(".tmp")
            tmp.write_text(md_txt, encoding="utf-8")
            tmp.replace(path)
            self._graph["notesInitialized"] = True
            self._save_graph_locked()
            note = self._read_note_file(path, include_content=True)
            notes_list = self._list_notes_locked(include_content=False)
            snap = self._graph_snapshot_locked()

        self._broadcast("memory_notes_update", {"notes": notes_list, "touchedSlug": slug})
        self._broadcast("memory_graph_update", snap)
        return {"ok": True, "note": note, "notes": notes_list}

    def delete_note(self, slug: str) -> dict[str, Any]:
        path = self._note_path_for_slug(slug)
        removed = False
        with self._lock:
            if path.is_file():
                path.unlink()
                removed = True
                self._write_memory_md_locked()
            notes_list = self._list_notes_locked(include_content=False)
            snap = self._graph_snapshot_locked()
        if removed:
            self._broadcast("memory_notes_update", {"notes": notes_list, "deletedSlug": path.stem})
            self._broadcast("memory_graph_update", snap)
        return {"ok": True, "removed": removed, "slug": path.stem, "notes": notes_list}

    def search_notes(self, query: str, limit: int = 8) -> dict[str, Any]:
        q = str(query or "").strip()
        if not q:
            return {"ok": True, "query": "", "matches": []}
        q_low = q.lower()
        hits: list[dict[str, Any]] = []
        with self._lock:
            all_notes = self._list_notes_locked(include_content=True)
        for nt in all_notes:
            body = nt.get("content") or ""
            haystack = f"{nt.get('title', '')}\n{nt.get('summary', '')}\n{' '.join(nt.get('tags') or [])}\n{body}"
            if q_low not in haystack.lower():
                continue
            snippets: list[str] = []
            for idx, ln in enumerate(body.splitlines(), start=1):
                if q_low in ln.lower():
                    snippets.append(f"L{idx}: {ln.strip()[:140]}")
                    if len(snippets) >= 3:
                        break
            hits.append(
                {
                    "slug": nt["slug"],
                    "title": nt["title"],
                    "relPath": nt["relPath"],
                    "summary": nt["summary"],
                    "snippets": snippets,
                }
            )
            if len(hits) >= max(1, min(20, int(limit or 8))):
                break
        return {"ok": True, "query": q, "matches": hits}

    def seed_default_notes_from_graph(self, overwrite: bool = False) -> dict[str, Any]:
        with self._lock:
            created = self._seed_default_notes_locked(overwrite=overwrite)
            self._graph["notesInitialized"] = True
            self._save_graph_locked()
            notes_list = self._list_notes_locked(include_content=False)
            snap = self._graph_snapshot_locked()
        self._broadcast("memory_notes_update", {"notes": notes_list, "created": created})
        self._broadcast("memory_graph_update", snap)
        return {"ok": True, "created": created, "notes": notes_list}

    def get_graph(self) -> dict[str, Any]:
        with self._lock:
            return self._graph_snapshot_locked()

    def set_dream_model(self, model: str) -> dict[str, Any]:
        clean = (model or "").strip() or "gemini-4-neon"
        with self._lock:
            self._graph["dreamModel"] = clean
            self._save_graph_locked()
            snap = self._graph_snapshot_locked()
        self._broadcast("memory_graph_update", snap)
        return {"ok": True, "dreamModel": clean}

    def get_memory_md(self) -> str:
        with self._lock:
            if not self.md_path.is_file():
                self._write_memory_md_locked()
            return self.md_path.read_text(encoding="utf-8")

    def get_recommended_news_topics(self) -> list[str]:
        with self._lock:
            topics = [str(t).strip() for t in (self._graph.get("recommendedNewsTopics") or []) if str(t).strip()]
            return topics[:5] if topics else list(DEFAULT_NEWS_TOPICS)

    def build_core_memory_prompt(self, max_chars: int = 3200) -> str:
        md = self.get_memory_md().strip()
        if not md:
            return ""
        if len(md) > max_chars:
            md = md[:max_chars].rstrip() + "\n...(索引已依預算截斷，請以 read_file 查閱上方列出的 notes/*.md 主題筆記)"
        return (
            "[長期記憶索引 MEMORY.md — 四層記憶目錄]\n"
            "以下是輕量記憶索引（Layer 1），告訴你目前記得哪些事與對應細節存放位置；"
            "若任務需要某主題的完整設定、指令或背景，請按需以 `read_file` 讀取對應的 `notes/*.md`（Layer 3）或搜尋原始紀錄（Layer 4），切勿憑印象臆測。\n\n"
            f"{md}\n"
            "[/長期記憶索引]"
        )

    def upsert_node(self, data: dict[str, Any]) -> dict[str, Any]:
        label = str(data.get("label") or "").strip()[:80]
        summary = str(data.get("summary") or "").strip()[:500]
        if not label:
            raise ValueError("記憶節點名稱不可為空")
        cat = str(data.get("category") or "dream").strip().lower()
        if cat not in VALID_CATEGORIES:
            cat = "dream"
        raw_id = str(data.get("id") or "").strip()
        node_id = re.sub(r"[^a-zA-Z0-9_-]", "", raw_id)[:48] or f"mem_{int(time.time() * 1000)}"
        tags = [str(t).strip()[:24] for t in (data.get("tags") or []) if str(t).strip()][:8]
        importance = max(0.2, min(1.0, float(data.get("importance", 0.65))))
        core = bool(data.get("core", False))
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")

        with self._lock:
            nodes = self._graph["nodes"]
            existing = next((n for n in nodes if n["id"] == node_id), None)
            if existing is not None:
                existing["label"] = label
                existing["summary"] = summary
                existing["category"] = cat
                existing["tags"] = tags
                existing["importance"] = importance
                existing["core"] = core
                existing["status"] = "active"
                existing.pop("supersededAt", None)
                existing.pop("supersededReason", None)
                existing["updatedAt"] = now_iso
                existing["lastRecalledAt"] = now_iso
                existing.setdefault("recallCount", 0)
                node_obj = dict(existing)
            else:
                x, y, z = _hash_pos(node_id, cat)
                node_obj = {
                    "id": node_id,
                    "label": label,
                    "summary": summary,
                    "category": cat,
                    "tags": tags,
                    "importance": importance,
                    "core": core,
                    "status": "active",
                    "x": x,
                    "y": y,
                    "z": z,
                    "recallCount": 0,
                    "lastRecalledAt": now_iso,
                    "createdAt": now_iso,
                    "updatedAt": now_iso,
                }
                nodes.append(node_obj)
            self._rebuild_tag_edges_locked()
            self._save_graph_locked()
            snap = self._graph_snapshot_locked()

        self._broadcast("memory_pulse", {"nodeIds": [node_id], "kind": "upsert", "label": label})
        self._broadcast("memory_graph_update", snap)
        return {"ok": True, "node": node_obj}

    def set_node_status(self, node_id: str, status: str, reason: str = "") -> dict[str, Any]:
        """Soft-fade a star into superseded history or restore it back to active."""
        nid = str(node_id or "").strip()
        target_status = "superseded" if str(status or "").strip().lower() == "superseded" else "active"
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
        with self._lock:
            node = next((n for n in (self._graph.get("nodes") or []) if n.get("id") == nid), None)
            if node is None:
                raise ValueError(f"找不到記憶星：{nid}")
            if target_status == "superseded":
                node["status"] = "superseded"
                node["core"] = False
                node["supersededAt"] = now_iso
                node["supersededReason"] = (reason or "手動淡出至歷史軌跡").strip()[:120]
            else:
                node["status"] = "active"
                node.pop("supersededAt", None)
                node.pop("supersededReason", None)
                node.pop("supersededBy", None)
            node["updatedAt"] = now_iso
            node_copy = dict(node)
            self._save_graph_locked()
            snap = self._graph_snapshot_locked()
        self._broadcast("memory_pulse", {"nodeIds": [nid], "kind": "restore" if target_status == "active" else "fade"})
        self._broadcast("memory_graph_update", snap)
        return {"ok": True, "node": node_copy}

    def delete_node(self, node_id: str) -> dict[str, Any]:
        nid = str(node_id or "").strip()
        with self._lock:
            before = len(self._graph["nodes"])
            self._graph["nodes"] = [n for n in self._graph["nodes"] if n["id"] != nid]
            self._graph["edges"] = [e for e in self._graph["edges"] if e.get("source") != nid and e.get("target") != nid]
            removed = len(self._graph["nodes"]) != before
            if removed:
                self._save_graph_locked()
            snap = self._graph_snapshot_locked()
        if removed:
            self._broadcast("memory_graph_update", snap)
        return {"ok": True, "removed": removed, "nodeId": nid}

    def pulse_matching_text(self, text: str) -> list[str]:
        """Highlight relevant active memory stars in real time and reinforce their recall vitality."""
        low = (text or "").lower()
        if len(low) < 2:
            return []
        matched: list[str] = []
        reinforced = False
        now_ts = time.time()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(now_ts))
        snap: dict[str, Any] | None = None
        with self._lock:
            for n in self._graph.get("nodes") or []:
                if _is_superseded(n):
                    continue
                tokens = [str(n.get("label") or "").lower()] + [str(t).lower() for t in (n.get("tags") or [])]
                if any(tok and len(tok) >= 2 and tok in low for tok in tokens):
                    matched.append(n["id"])
                    last_rec_ts = _parse_iso_ts(n.get("lastRecalledAt")) or 0.0
                    if (now_ts - last_rec_ts) >= RECALL_REINFORCE_COOLDOWN_SEC:
                        n["recallCount"] = int(n.get("recallCount") or 0) + 1
                        n["lastRecalledAt"] = now_iso
                        reinforced = True
                    if len(matched) >= 6:
                        break
            if reinforced:
                self._save_graph_locked()
                snap = self._graph_snapshot_locked()
        if matched:
            self._broadcast("memory_pulse", {"nodeIds": matched, "kind": "recall"})
        if snap is not None:
            self._broadcast("memory_graph_update", snap)
        return matched

    def _scan_workspace_files(self, root: Path, max_depth: int = 4, max_files: int = 300) -> tuple[set[str], set[str], list[str]]:
        rel_set: set[str] = set()
        base_set: set[str] = set()
        sample: list[str] = []
        if not root.is_dir():
            return rel_set, base_set, sample
        base_depth = len(root.parts)
        for cur, dirs, files in os.walk(root):
            cur_p = Path(cur)
            depth = len(cur_p.parts) - base_depth
            dirs[:] = sorted(d for d in dirs if d not in SKIP_WALK_DIRS and not d.startswith("."))
            if depth >= max_depth:
                dirs[:] = []
            for fname in sorted(files):
                if fname.startswith("."):
                    continue
                fp = cur_p / fname
                try:
                    rel = fp.relative_to(root).as_posix()
                except ValueError:
                    continue
                rel_low = rel.lower()
                base_low = fname.lower()
                rel_set.add(rel_low)
                base_set.add(base_low)
                if len(sample) < 48 and fp.suffix.lower() in CODE_SAMPLE_EXTS:
                    sample.append(rel)
                if len(rel_set) >= max_files:
                    break
            if len(rel_set) >= max_files:
                break

        # Also index lightweight config/data files (e.g. agy_webui/data/repo_watches.json, scratchpads/*.md)
        # without letting bulky runtime dirs (news/, uploads/, local_sessions/) pollute the code sample.
        data_root = self.mem_dir.parent
        skip_data_subdirs = {"news", "uploads", "local_sessions", "avatars", "diaries"}
        config_exts = {".json", ".md", ".yml", ".yaml", ".toml", ".txt"}
        if data_root.is_dir():
            data_base_depth = len(data_root.parts)
            for cur, dirs, files in os.walk(data_root):
                cur_p = Path(cur)
                d_depth = len(cur_p.parts) - data_base_depth
                dirs[:] = sorted(d for d in dirs if d not in skip_data_subdirs and not d.startswith("."))
                if d_depth >= 1:
                    dirs[:] = []
                for fname in sorted(files):
                    if fname.startswith("."):
                        continue
                    fp = cur_p / fname
                    if fp.suffix.lower() not in config_exts:
                        continue
                    base_set.add(fname.lower())
                    try:
                        rel_set.add(fp.relative_to(root).as_posix().lower())
                    except ValueError:
                        pass
        return rel_set, base_set, sample

    def verify_workspace_reality(self, workspace_root: Path | str | None = None, persist: bool = True) -> dict[str, Any]:
        """0-Token verification of source-file references in active memory stars against actual workspace files."""
        base_ws = self.workspace_root.resolve()
        root = base_ws
        if workspace_root:
            try:
                cand = Path(workspace_root).resolve()
                if cand.is_dir() and (cand == base_ws or cand.is_relative_to(base_ws)):
                    root = cand
                else:
                    raise PermissionError("拒絕驗證工作區外的目錄")
            except PermissionError:
                raise
            except Exception:
                root = base_ws
        if not root.is_dir():
            root = base_ws
        rel_set, base_set, sample = self._scan_workspace_files(root)
        checked_at = time.strftime("%Y-%m-%dT%H:%M:%S")
        stale_nodes: list[dict[str, Any]] = []
        verified_nodes_count = 0
        checked_refs_total = 0

        with self._lock:
            for n in self._graph.get("nodes") or []:
                if _is_superseded(n):
                    continue
                blob = " ".join(
                    [
                        str(n.get("label") or ""),
                        str(n.get("summary") or ""),
                        " ".join(str(t) for t in (n.get("tags") or [])),
                    ]
                )
                refs = _extract_file_refs(blob)
                if not refs:
                    if persist:
                        n.pop("missingRefs", None)
                        n.pop("verifiedRefs", None)
                    continue
                verified: list[str] = []
                missing: list[str] = []
                for ref in refs:
                    checked_refs_total += 1
                    low = ref.lower()
                    if "/" in low:
                        exists = low in rel_set or any(r.endswith("/" + low) for r in rel_set)
                    else:
                        exists = low in base_set
                    if exists:
                        verified.append(ref)
                    else:
                        missing.append(ref)
                if persist:
                    n["verifiedRefs"] = verified
                    n["missingRefs"] = missing
                    n["realityCheckedAt"] = checked_at
                if missing:
                    stale_nodes.append(
                        {
                            "id": n.get("id"),
                            "label": n.get("label"),
                            "missingRefs": missing,
                            "verifiedRefs": verified,
                        }
                    )
                elif verified:
                    verified_nodes_count += 1

            report = {
                "ok": True,
                "workspace": str(root),
                "checkedAt": checked_at,
                "totalWorkspaceFiles": len(rel_set),
                "checkedRefs": checked_refs_total,
                "verifiedNodeCount": verified_nodes_count,
                "staleCount": len(stale_nodes),
                "staleNodes": stale_nodes,
                "workspaceFilesSample": sample,
            }
            if persist:
                self._graph["lastRealityCheck"] = {
                    "checkedAt": checked_at,
                    "workspace": str(root),
                    "totalWorkspaceFiles": len(rel_set),
                    "checkedRefs": checked_refs_total,
                    "verifiedNodeCount": verified_nodes_count,
                    "staleCount": len(stale_nodes),
                }
                self._save_graph_locked()
                snap = self._graph_snapshot_locked()
            else:
                snap = None

        if persist and snap is not None:
            if stale_nodes:
                self._broadcast("memory_pulse", {"nodeIds": [s["id"] for s in stale_nodes if s.get("id")], "kind": "warn"})
            self._broadcast("memory_graph_update", snap)
        return report

    def _graph_snapshot_locked(self) -> dict[str, Any]:
        now_ts = time.time()
        raw_nodes = list(self._graph.get("nodes") or [])
        nodes: list[dict[str, Any]] = []
        for n in raw_nodes:
            item = dict(n)
            item.update(compute_node_vitality(item, now_ts))
            nodes.append(item)
        active_cnt = sum(1 for n in nodes if not _is_superseded(n))
        superseded_cnt = len(nodes) - active_cnt
        stale_cnt = sum(1 for n in nodes if not _is_superseded(n) and bool(n.get("missingRefs")))
        notes = self._list_notes_locked(include_content=False)
        md_stats = self._memory_md_stats_locked()
        return {
            "ok": True,
            "nodes": nodes,
            "edges": list(self._graph.get("edges") or []),
            "dreams": list((self._graph.get("dreams") or [])[-15:]),
            "recommendedNewsTopics": list(self._graph.get("recommendedNewsTopics") or DEFAULT_NEWS_TOPICS),
            "dreamModel": self._graph.get("dreamModel") or "gemini-4-neon",
            "lastDreamAt": self._graph.get("lastDreamAt"),
            "lastRealityCheck": self._graph.get("lastRealityCheck"),
            "notes": notes,
            "memoryMdStats": md_stats,
            "counts": {"active": active_cnt, "superseded": superseded_cnt, "stale": stale_cnt, "notes": len(notes)},
            "dreamState": dict(self._dream_state),
            "decayPolicy": {"halfLifeDays": int(DECAY_HALF_LIFE_DAYS), "floor": DECAY_FLOOR},
        }

    def _rebuild_tag_edges_locked(self) -> None:
        nodes = self._graph.get("nodes") or []
        valid_ids = {n["id"] for n in nodes}
        # Keep existing explicit edges whose endpoints still exist
        edges: list[dict[str, Any]] = [
            e for e in (self._graph.get("edges") or []) if e.get("source") in valid_ids and e.get("target") in valid_ids
        ]
        seen = {tuple(sorted((e["source"], e["target"]))) for e in edges}
        for i in range(len(nodes)):
            ti = {t.lower() for t in (nodes[i].get("tags") or [])}
            for j in range(i + 1, len(nodes)):
                pair = tuple(sorted((nodes[i]["id"], nodes[j]["id"])))
                if pair in seen:
                    continue
                tj = {t.lower() for t in (nodes[j].get("tags") or [])}
                shared = ti & tj
                same_cat = nodes[i].get("category") == nodes[j].get("category")
                if shared:
                    edges.append(
                        {
                            "source": pair[0],
                            "target": pair[1],
                            "relation": next(iter(shared)),
                            "weight": min(1.0, 0.45 + 0.2 * len(shared)),
                        }
                    )
                    seen.add(pair)
                elif same_cat and len(edges) < len(nodes) * 3:
                    edges.append(
                        {
                            "source": pair[0],
                            "target": pair[1],
                            "relation": nodes[i].get("category") or "cluster",
                            "weight": 0.25,
                        }
                    )
                    seen.add(pair)
        self._graph["edges"] = edges[:240]

    def _set_dream_phase(self, phase: str, message: str, *, running: bool | None = None, error: str | None = None) -> None:
        with self._lock:
            if running is not None:
                self._dream_state["running"] = running
            self._dream_state["phase"] = phase
            self._dream_state["message"] = message
            if error is not None:
                self._dream_state["lastError"] = error
            st = dict(self._dream_state)
        self._broadcast("dream_phase", st)

    def set_exclude_sessions_fn(self, fn: Callable[[], set[str]]) -> None:
        self._exclude_sessions_fn = fn

    def _gather_recent_transcripts(self, max_sessions: int = 6) -> tuple[list[dict[str, Any]], float]:
        local_chats_dir = self.data_dir / "local_chats"
        if not BRAIN_ROOT.is_dir() and not local_chats_dir.is_dir():
            return [], 0.0
        excluded_sids = self._exclude_sessions_fn() if self._exclude_sessions_fn else set()
        internal_prefixes = (
            "你是「AutoDream 記憶整合引擎」",
            "你是使用者的早報編輯",
            "你正在參加「Gemini 四成員小圓桌會議」",
            "你是「使用者側寫分析師」",
            "你是「自我畫像執筆模式」",
        )
        # (mtime, sid, path, source_kind)
        candidates: list[tuple[float, str, Path, str]] = []
        if BRAIN_ROOT.is_dir():
            for d in BRAIN_ROOT.iterdir():
                if not d.is_dir() or d.name in excluded_sids:
                    continue
                tp = d / ".system_generated" / "logs" / "transcript.jsonl"
                if tp.is_file():
                    try:
                        st = tp.stat()
                        if st.st_size >= 200:
                            candidates.append((st.st_mtime, d.name, tp, "agy"))
                    except OSError:
                        continue
        if local_chats_dir.is_dir():
            for fp in local_chats_dir.glob("*.json"):
                sid = fp.stem
                if sid in excluded_sids or sid.startswith("_"):
                    continue
                try:
                    st = fp.stat()
                    if st.st_size >= 200:
                        candidates.append((st.st_mtime, sid, fp, "local"))
                except OSError:
                    continue
        candidates.sort(key=lambda x: x[0], reverse=True)
        latest_mtime = candidates[0][0] if candidates else 0.0
        digests: list[dict[str, Any]] = []
        for mtime, sid, tp, src_kind in candidates[: max_sessions + 6]:
            if len(digests) >= max_sessions:
                break
            turns: list[str] = []
            is_internal = False
            try:
                if src_kind == "local":
                    obj = json.loads(tp.read_text(encoding="utf-8", errors="replace"))
                    msgs = obj.get("messages") if isinstance(obj, dict) else None
                    if isinstance(msgs, list):
                        for m in msgs[-36:]:
                            if not isinstance(m, dict):
                                continue
                            role = m.get("role")
                            txt = str(m.get("text") or "").strip()
                            if not txt:
                                continue
                            if role == "user":
                                if any(txt.startswith(pref) for pref in internal_prefixes):
                                    is_internal = True
                                    break
                                if not txt.startswith("/"):
                                    turns.append(f"U: {txt[:220]}")
                            elif role == "assistant":
                                turns.append(f"A: {txt[:260]}")
                else:
                    size = tp.stat().st_size
                    read_bytes = min(size, 180_000)
                    with tp.open("rb") as f:
                        if size > read_bytes:
                            f.seek(size - read_bytes)
                        raw = f.read(read_bytes).decode("utf-8", errors="replace")
                    lines = raw.splitlines()
                    if size > read_bytes and lines:
                        lines = lines[1:]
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
                            if any(txt.startswith(pref) for pref in internal_prefixes):
                                is_internal = True
                                break
                            if txt and not txt.startswith("/"):
                                turns.append(f"U: {txt[:220]}")
                        elif kind == "PLANNER_RESPONSE":
                            c = str(obj.get("content") or "").strip()
                            if c:
                                turns.append(f"A: {c[:260]}")
            except (OSError, json.JSONDecodeError):
                continue
            if is_internal:
                continue
            if turns:
                digests.append(
                    {
                        "sessionId": sid[:12] if src_kind == "local" else sid[:8],
                        "source": src_kind,
                        "date": time.strftime("%Y-%m-%d", time.localtime(mtime)),
                        "excerpt": "\n".join(turns[-18:]),
                    }
                )
        return digests, latest_mtime

    def set_local_llm(self, local_llm: Any) -> None:
        self._local_llm = local_llm

    def set_slot_gate(self, gate_fn: Callable[[str], Any]) -> None:
        self._slot_gate = gate_fn

    def _call_dream_llm(self, prompt: str, preferred_model: str | None = None) -> tuple[dict[str, Any], str]:
        last_err = ""
        primary = (preferred_model or self._graph.get("dreamModel") or "gemini-4-neon").strip()
        if primary.lower().startswith("local:"):
            if self._local_llm is None:
                last_err = "本地 OpenAI v1 引擎尚未初始化"
            else:
                try:
                    txt, meta = self._local_llm.complete(
                        prompt,
                        system="你是嚴謹的繁體中文 JSON 記憶整合引擎，請只輸出合法 JSON 物件，不要任何額外前後綴說明。",
                        model=primary,
                        temperature=0.25,
                        max_tokens=4096,
                        reasoning_effort="off",
                        timeout=180.0,
                        job_label="🌙 AutoDream 做夢 (本地模型)",
                    )
                    parsed = _extract_json_block(txt)
                    if parsed is not None:
                        tag = f"🏠 {meta.get('model', 'Strata')} (0額度 · {meta.get('tps', 0)} t/s)"
                        return parsed, tag
                    last_err = f"本地模型 {meta.get('model')} 未回傳合法 JSON"
                except Exception as exc:
                    last_err = f"本地模型失敗：{exc}"
            # Fall back to 4H (Hydrogen) if local server is offline or failed JSON parse
            self._broadcast("acp_log", {"stream": "dream", "line": f"⚠️ AutoDream 本地執行未成功（{last_err}），自動改由 Gemini 4 Hydrogen救援"})
            chain = ["gemini-4-hydrogen", "gemini-4-neon"]
        else:
            chain = list(dict.fromkeys([primary, "gemini-4-neon", "gemini-4-hydrogen"]))
        for model in chain:
            try:
                with self._slot_gate(f"🌙 AutoDream 做夢 ({model})"):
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
                out = (proc.stdout or "").strip()
                if not out:
                    last_err = (proc.stderr or "").strip() or f"{model} empty output"
                    continue
                envelope = json.loads(out)
                text = (
                    envelope.get("response")
                    or envelope.get("result")
                    or envelope.get("text")
                    or envelope.get("content")
                    or out
                )
                parsed = _extract_json_block(str(text))
                if parsed is not None:
                    return parsed, model
                last_err = f"{model} returned non-JSON dream payload"
            except Exception as exc:
                last_err = f"{model}: {exc}"
        raise RuntimeError(last_err or "AutoDream model invocation failed")

    def start_dream(self, trigger: str = "manual", only_if_new: bool = False, model: str | None = None) -> dict[str, Any]:
        if not self._dream_lock.acquire(blocking=False):
            with self._lock:
                return {"ok": True, "alreadyRunning": True, "dreamState": dict(self._dream_state)}
        if model:
            with self._lock:
                self._graph["dreamModel"] = model.strip()
                self._save_graph_locked()

        def _worker() -> None:
            try:
                self._run_dream_sync(trigger=trigger, only_if_new=only_if_new, model=model)
            finally:
                self._dream_lock.release()

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True, "started": True, "trigger": trigger}

    def _run_dream_sync(self, trigger: str = "manual", only_if_new: bool = False, model: str | None = None) -> dict[str, Any]:
        today = time.strftime("%Y-%m-%d")
        self._set_dream_phase("orient", "🌙 Phase 1/4 Orient：盤點記憶星海並執行 0-Token 原始碼現實校驗…", running=True, error="")
        reality = self.verify_workspace_reality(persist=False)
        stale_nodes = reality.get("staleNodes") or []
        ws_sample = reality.get("workspaceFilesSample") or []
        time.sleep(0.25)

        with self._lock:
            all_nodes = self._graph.get("nodes") or []
            existing_nodes = [
                {
                    "id": n["id"],
                    "label": n["label"],
                    "summary": n["summary"],
                    "category": n["category"],
                    "tags": n.get("tags") or [],
                    "core": bool(n.get("core")),
                }
                for n in all_nodes
                if not _is_superseded(n)
            ]
            recent_superseded = [
                {
                    "id": n["id"],
                    "label": n["label"],
                    "reason": n.get("supersededReason") or "",
                }
                for n in all_nodes
                if _is_superseded(n)
            ][-10:]
            existing_notes_index = [
                {
                    "slug": nt["slug"],
                    "title": nt["title"],
                    "summary": nt["summary"],
                    "category": nt["category"],
                    "tags": nt.get("tags") or [],
                }
                for nt in self._list_notes_locked(include_content=False)[:24]
            ]
            last_mtime = float(self._graph.get("lastDreamMtime") or 0.0)

        self._set_dream_phase(
            "gather",
            f"🔎 Phase 2/4 Gather：萃取近期對話訊號（已核對 {reality.get('totalWorkspaceFiles', 0)} 個工作區檔案，發現 {len(stale_nodes)} 處失聯引用）…",
        )
        digests, latest_mtime = self._gather_recent_transcripts(max_sessions=6)
        if only_if_new and latest_mtime <= last_mtime:
            self._set_dream_phase("idle", "今晚沒有新的對話變化，跳過重複做夢。", running=False)
            return {"ok": True, "skipped": True}
        if not digests:
            self._set_dream_phase("idle", "找不到可整理的新對話紀錄。", running=False)
            return {"ok": True, "skipped": True}

        self._set_dream_phase(
            "consolidate",
            f"✨ Phase 3/4 Consolidate：整合 {len(digests)} 場對話與原始碼現實校驗，去重、消矛盾、煉製記憶星與主題筆記…",
        )
        reality_payload = {
            "workspace": reality.get("workspace"),
            "staleNodes": stale_nodes,
            "workspaceFilesSample": ws_sample[:36],
        }
        prompt = (
            "你是「AutoDream 記憶整合引擎」，負責像人類 REM 睡眠一樣整理使用者的四層長期記憶（繁體中文）。\n"
            f"今天日期：{today}。請把所有相對時間（如「昨天」「剛剛」）轉為絕對日期。\n"
            "嚴格規則：絕對不要記錄密碼、Token、API Key、OAuth 授權碼或敏感個資。\n"
            "原始碼現實校驗規則：若【專案現實校驗】指出某顆舊星引用的檔案已從工作區消失，請更新其摘要以符合現況，或將過時節點 id 放入 merge_remove_ids 並在 supersede_reasons 簡述淘汰原因（系統會將其軟淡出為歷史灰星保留軌跡，不會粗暴刪光）。\n"
            "主題筆記規則（Layer 3）：只有當近期對話出現值得長期查閱的「具體設定、踩坑解法、架構決策或穩定偏好」時，才透過 note_updates 追加 0~3 條精煉紀錄到對應主題筆記（優先沿用現有 slug）。\n\n"
            f"【現有活躍記憶節點 JSON】\n{json.dumps(existing_nodes, ensure_ascii=False)}\n\n"
            f"【現有主題筆記目錄（Layer 3）】\n{json.dumps(existing_notes_index, ensure_ascii=False)}\n\n"
            f"【已淡出的歷史灰星（供參考，勿無故復活）】\n{json.dumps(recent_superseded, ensure_ascii=False)}\n\n"
            f"【專案現實校驗（0-Token 原始碼掃描）】\n{json.dumps(reality_payload, ensure_ascii=False)}\n\n"
            f"【近期對話摘錄】\n{json.dumps(digests, ensure_ascii=False)[:13500]}\n\n"
            "請只輸出一個合法 JSON 物件（不要多餘前言），結構如下：\n"
            "{\n"
            '  "upsert_nodes": [\n'
            '    {"id": "簡短英文slug", "label": "繁中節點名(<=18字)", "summary": "精煉重點(<=120字)", '
            '"category": "project|preference|debug|news|dream", "importance": 0.4~1.0, "tags": ["標籤1","標籤2"]}\n'
            "  ],\n"
            '  "merge_remove_ids": ["過時或已被合併取代的舊節點id（系統將軟淡出為歷史灰星）"],\n'
            '  "supersede_reasons": {"舊節點id": "取代或過時的簡短原因(<=40字)"},\n'
            '  "edges": [{"source": "id1", "target": "id2", "relation": "關聯短詞", "weight": 0.3~1.0}],\n'
            '  "note_updates": [\n'
            '    {"slug": "英文主題slug", "title": "主題名", "summary": "一句話目錄摘要(<=70字)", "category": "project|preference|debug|dream", "tags": ["標籤"], "append": "本次值得寫入主題筆記的具體結論或避坑細節(<=240字)"}\n'
            "  ],\n"
            '  "recommended_news_topics": ["依使用者興趣判斷的繁中新聞關鍵字1", "關鍵字2", "關鍵字3", "關鍵字4"],\n'
            '  "dream_journal": "2~3句可愛又精煉的繁中夢境日記，說明這次記住了什麼、校驗或淡出了什麼"\n'
            "}\n"
            "請產出 6~14 顆最有價值的活躍記憶星（涵蓋專案架構、使用者習慣、踩坑教訓、核心願景）。"
        )

        try:
            payload, used_model = self._call_dream_llm(prompt, preferred_model=model)
        except Exception as exc:
            self._set_dream_phase("error", f"做夢失敗：{exc}", running=False, error=str(exc))
            return {"ok": False, "error": str(exc)}

        self._set_dream_phase("prune", "🌌 Phase 4/4 Prune & Index：軟淡出歷史星、歸檔主題筆記並重建 MEMORY.md 索引…")
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
        touched_ids: list[str] = []
        superseded_ids: list[str] = []
        updated_note_slugs: list[str] = []
        raw_reasons = payload.get("supersede_reasons")
        reason_map = raw_reasons if isinstance(raw_reasons, dict) else {}

        with self._lock:
            nodes_by_id = {n["id"]: n for n in (self._graph.get("nodes") or [])}
            for rid in payload.get("merge_remove_ids") or []:
                rid_s = str(rid)
                target = nodes_by_id.get(rid_s)
                if target is not None and not target.get("core") and not _is_superseded(target):
                    target["status"] = "superseded"
                    target["supersededAt"] = now_iso
                    target["supersededReason"] = str(reason_map.get(rid_s) or "經 AutoDream 整合判定為過時或已被新記憶取代").strip()[:120]
                    target["updatedAt"] = now_iso
                    superseded_ids.append(rid_s)

            for raw_n in payload.get("upsert_nodes") or []:
                if not isinstance(raw_n, dict):
                    continue
                label = str(raw_n.get("label") or "").strip()[:80]
                summary = str(raw_n.get("summary") or "").strip()[:500]
                if not label:
                    continue
                cat = str(raw_n.get("category") or "dream").strip().lower()
                if cat not in VALID_CATEGORIES:
                    cat = "dream"
                nid = re.sub(r"[^a-zA-Z0-9_-]", "", str(raw_n.get("id") or ""))[:48] or f"dream_{abs(hash(label)) % 100000}"
                tags = [str(t).strip()[:24] for t in (raw_n.get("tags") or []) if str(t).strip()][:8]
                imp = max(0.25, min(1.0, float(raw_n.get("importance") or 0.7)))
                if nid in nodes_by_id:
                    n = nodes_by_id[nid]
                    n["label"] = label
                    n["summary"] = summary
                    n["category"] = cat
                    n["tags"] = tags
                    n["importance"] = imp
                    n["status"] = "active"
                    n.pop("supersededAt", None)
                    n.pop("supersededReason", None)
                    n["updatedAt"] = now_iso
                else:
                    x, y, z = _hash_pos(nid, cat)
                    nodes_by_id[nid] = {
                        "id": nid,
                        "label": label,
                        "summary": summary,
                        "category": cat,
                        "tags": tags,
                        "importance": imp,
                        "core": False,
                        "status": "active",
                        "x": x,
                        "y": y,
                        "z": z,
                        "createdAt": now_iso,
                        "updatedAt": now_iso,
                    }
                touched_ids.append(nid)

            all_vals = list(nodes_by_id.values())
            active_list = sorted(
                [n for n in all_vals if not _is_superseded(n)],
                key=lambda n: (
                    bool(n.get("core")),
                    float(n.get("importance") or 0.5),
                    str(n.get("updatedAt") or ""),
                ),
                reverse=True,
            )[:MAX_ACTIVE_NODES]
            superseded_list = sorted(
                [n for n in all_vals if _is_superseded(n)],
                key=lambda n: n.get("supersededAt") or n.get("updatedAt") or "",
                reverse=True,
            )[:MAX_SUPERSEDED_NODES]
            self._graph["nodes"] = active_list + superseded_list
            valid_ids = {n["id"] for n in self._graph["nodes"]}
            existing_edges = [
                e for e in (self._graph.get("edges") or []) if e.get("source") in valid_ids and e.get("target") in valid_ids
            ]
            seen = {tuple(sorted((e["source"], e["target"]))) for e in existing_edges}
            for raw_e in payload.get("edges") or []:
                if not isinstance(raw_e, dict):
                    continue
                s_id = str(raw_e.get("source") or "")
                t_id = str(raw_e.get("target") or "")
                if s_id in valid_ids and t_id in valid_ids and s_id != t_id:
                    pair = tuple(sorted((s_id, t_id)))
                    if pair not in seen:
                        existing_edges.append(
                            {
                                "source": pair[0],
                                "target": pair[1],
                                "relation": str(raw_e.get("relation") or "關聯")[:24],
                                "weight": max(0.2, min(1.0, float(raw_e.get("weight") or 0.65))),
                            }
                        )
                        seen.add(pair)
            self._graph["edges"] = existing_edges
            self._rebuild_tag_edges_locked()

            # Apply optional Layer 3 topic note updates
            for raw_nu in (payload.get("note_updates") or [])[:4]:
                if not isinstance(raw_nu, dict):
                    continue
                append_txt = str(raw_nu.get("append") or raw_nu.get("content") or "").strip()[:500]
                raw_slug = str(raw_nu.get("slug") or "").strip()
                if not append_txt or not raw_slug:
                    continue
                try:
                    updated_note = self._append_note_entry_locked(
                        raw_slug,
                        append_txt,
                        title=str(raw_nu.get("title") or "").strip(),
                        summary=str(raw_nu.get("summary") or "").strip(),
                        tags=raw_nu.get("tags") if isinstance(raw_nu.get("tags"), list) else [],
                        category=str(raw_nu.get("category") or "project").strip().lower(),
                        date_str=today,
                    )
                    if updated_note and updated_note.get("slug") not in updated_note_slugs:
                        updated_note_slugs.append(updated_note["slug"])
                except Exception:
                    continue

            rec_topics = [str(t).strip()[:60] for t in (payload.get("recommended_news_topics") or []) if str(t).strip()]
            if rec_topics:
                self._graph["recommendedNewsTopics"] = rec_topics[:6]

            journal = str(payload.get("dream_journal") or "完成一次記憶星海整理。").strip()
            dream_entry = {
                "at": now_iso,
                "trigger": trigger,
                "model": used_model,
                "scannedSessions": len(digests),
                "touchedCount": len(touched_ids),
                "removedCount": len(superseded_ids),
                "supersededCount": len(superseded_ids),
                "updatedNotesCount": len(updated_note_slugs),
                "staleCount": len(stale_nodes),
                "journal": journal,
            }
            self._graph.setdefault("dreams", []).append(dream_entry)
            self._graph["dreams"] = self._graph["dreams"][-30:]
            self._graph["lastDreamAt"] = now_iso
            self._graph["lastDreamMtime"] = latest_mtime
            self._dream_state["lastDreamAt"] = now_iso
            self._save_graph_locked()
            notes_after = self._list_notes_locked(include_content=False)

        # Re-run 0-Token reality check on post-dream active stars so badges stay fresh
        post_reality = self.verify_workspace_reality(persist=True)
        if updated_note_slugs:
            self._broadcast("memory_notes_update", {"notes": notes_after, "dreamUpdated": updated_note_slugs})
        self._broadcast("memory_pulse", {"nodeIds": touched_ids, "kind": "dream_birth"})
        stale_post = post_reality.get("staleCount", 0)
        stale_note = f"，原始碼驗真發現 {stale_post} 處待確認引用" if stale_post else "，原始碼驗真全數通過"
        notes_note = f"、歸檔 {len(updated_note_slugs)} 本筆記" if updated_note_slugs else ""
        self._set_dream_phase(
            "done",
            f"🌙 做夢完成！更新 {len(touched_ids)} 顆活躍星、軟淡出 {len(superseded_ids)} 顆歷史星{notes_note}{stale_note}。",
            running=False,
        )
        return {"ok": True, "dream": dream_entry, "reality": post_reality}
