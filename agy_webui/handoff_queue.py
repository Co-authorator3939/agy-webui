"""4N Handoff Request Queue (Web MCP Delegation Board).

Zero-dependency stdlib manager for small, self-contained task tickets created by
AGY (e.g. 4N) for the user to hand off to a Web-side Gemini MCP agent via the
shared handoff directory (default: agy_webui/data/handoff_requests or AGY_HANDOFF_DIR).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from security_utils import atomic_write_text

VALID_STATUSES = ("pending", "dispatched", "done", "verified")
STATUS_LABELS = {
    "pending": "待派給 Web",
    "dispatched": "已叫 Web 處理",
    "done": "Web 已完工",
    "verified": "已驗收歸檔",
}
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9\u4e00-\u9fff._-]+$")


def _now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def resolve_handoff_root(fallback_data_dir: Path) -> Path:
    """Resolve the handoff requests directory without hardcoding any personal path."""
    env_dir = str(os.environ.get("AGY_HANDOFF_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return fallback_data_dir / "handoff_requests"


def _slugify(text: str, max_len: int = 32) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff_-]+", "_", (text or "").strip())
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return (cleaned[:max_len] or "task").strip("_") or "task"


def _extract_title_from_md(md_text: str, fallback: str) -> str:
    for line in (md_text or "").splitlines():
        s = line.strip()
        if s.startswith("#"):
            t = s.lstrip("#").strip()
            if t:
                return t[:120]
    return fallback


def _extract_summary_from_md(md_text: str) -> str:
    lines = []
    for line in (md_text or "").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("---") or s.startswith("<!--"):
            continue
        lines.append(s)
        if len(" ".join(lines)) >= 140:
            break
    joined = " ".join(lines)
    return joined[:160] + ("…" if len(joined) > 160 else "")


def _build_web_mcp_prompt(req_id: str, title: str, folder_name: str, has_context: bool) -> str:
    rel_base = f"handoff_requests/{folder_name}"
    ctx_note = f"與 `{rel_base}/context/` 內的參考檔" if has_context else ""
    return (
        f"請透過 MCP 讀取 `{rel_base}/PROMPT.md` {ctx_note}，"
        f"依照裡面的規格、紅線與驗收標準完成任務「{title}」。\n"
        f"完成後請將產出檔案放進 `{rel_base}/result/`，"
        f"並在 `{rel_base}/result/REPORT.md` 簡述修改重點與驗證結果，最後回報給我驗收！"
    )


class HandoffQueueManager:
    def __init__(self, fallback_data_dir: Path) -> None:
        self.fallback_data_dir = Path(fallback_data_dir)
        self._lock = threading.RLock()

    @property
    def root_dir(self) -> Path:
        return resolve_handoff_root(self.fallback_data_dir)

    def ensure_root(self) -> Path:
        root = self.root_dir
        root.mkdir(parents=True, exist_ok=True)
        return root

    def _safe_item_dir(self, req_id: str) -> Path:
        rid = str(req_id or "").strip()
        if not rid or not _SAFE_ID_RE.match(rid) or ".." in rid:
            raise ValueError("無效的工單 ID")
        root = self.ensure_root().resolve()
        raw_target = root / rid
        if raw_target.is_symlink():
            raise ValueError("禁止存取符號連結")
        target = raw_target.resolve()
        if not target.is_relative_to(root) or target.parent != root:
            raise ValueError("路徑超出委託資料夾範圍")
        return target

    def _read_item(self, item_dir: Path) -> dict[str, Any]:
        folder_name = item_dir.name
        meta_path = item_dir / "meta.json"
        prompt_path = item_dir / "PROMPT.md"
        meta: dict[str, Any] = {}
        if meta_path.is_file() and not meta_path.is_symlink():
            try:
                raw = json.loads(meta_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    meta = raw
            except Exception:
                meta = {}

        prompt_text = ""
        if prompt_path.is_file() and not prompt_path.is_symlink():
            try:
                prompt_text = prompt_path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                prompt_text = ""

        status = str(meta.get("status") or "pending").strip().lower()
        if status not in VALID_STATUSES:
            status = "pending"

        title = str(meta.get("title") or "").strip() or _extract_title_from_md(prompt_text, folder_name)
        summary = str(meta.get("summary") or "").strip() or _extract_summary_from_md(prompt_text)
        sender = str(meta.get("sender") or "Gemini 4 Neon").strip()
        target_files = meta.get("targetFiles") if isinstance(meta.get("targetFiles"), list) else []

        ctx_dir = item_dir / "context"
        res_dir = item_dir / "result"
        ctx_files = []
        if ctx_dir.is_dir():
            for p in sorted(ctx_dir.iterdir()):
                if p.is_file():
                    ctx_files.append({"name": p.name, "size": p.stat().st_size})
        res_files = []
        if res_dir.is_dir():
            for p in sorted(res_dir.iterdir()):
                if p.is_file():
                    res_files.append({"name": p.name, "size": p.stat().st_size})

        # Auto-hint if result files exist while still dispatched/pending
        has_result = len(res_files) > 0
        try:
            mtime = item_dir.stat().st_mtime
            if prompt_path.is_file():
                mtime = max(mtime, prompt_path.stat().st_mtime)
            if meta_path.is_file():
                mtime = max(mtime, meta_path.stat().st_mtime)
        except Exception:
            mtime = 0.0

        created_at = str(meta.get("createdAt") or "").strip()
        if not created_at and mtime:
            created_at = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M")

        return {
            "id": folder_name,
            "title": title,
            "summary": summary,
            "status": status,
            "statusLabel": STATUS_LABELS.get(status, status),
            "sender": sender,
            "targetFiles": [str(x) for x in target_files[:12]],
            "createdAt": created_at,
            "updatedAt": str(meta.get("updatedAt") or created_at),
            "prompt": prompt_text,
            "contextFiles": ctx_files,
            "resultFiles": res_files,
            "hasResult": has_result,
            "dirPath": str(item_dir),
            "webPrompt": _build_web_mcp_prompt(folder_name, title, folder_name, bool(ctx_files)),
            "_mtime": mtime,
        }

    def list_requests(self) -> dict[str, Any]:
        root = self.root_dir
        items: list[dict[str, Any]] = []
        if root.exists() and root.is_dir():
            root_resolved = root.resolve()
            for entry in root.iterdir():
                if entry.is_symlink() or not entry.is_dir():
                    continue
                try:
                    if not entry.resolve().is_relative_to(root_resolved):
                        continue
                except Exception:
                    continue
                if entry.name.startswith(".") or entry.name.startswith("_"):
                    continue
                if not ((entry / "PROMPT.md").is_file() or (entry / "meta.json").is_file()):
                    continue
                items.append(self._read_item(entry))

        order_rank = {"pending": 0, "done": 1, "dispatched": 2, "verified": 3}
        items.sort(key=lambda x: (order_rank.get(x["status"], 9), -float(x.get("_mtime") or 0)))
        for it in items:
            it.pop("_mtime", None)

        pending_count = sum(1 for x in items if x["status"] in ("pending", "done"))
        return {
            "ok": True,
            "rootDir": str(root),
            "exists": root.exists(),
            "pendingCount": pending_count,
            "counts": {
                s: sum(1 for x in items if x["status"] == s) for s in VALID_STATUSES
            },
            "items": items,
        }

    def create_request(self, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("title") or "").strip()
        prompt = str(payload.get("prompt") or "").strip()
        if not title:
            return {"ok": False, "error": "請填寫工單標題"}
        if not prompt:
            return {"ok": False, "error": "請填寫給 Web 端 Gemini 4 Neon的任務說明（PROMPT）"}

        root = self.ensure_root()
        existing_nums = []
        for p in root.iterdir():
            if p.is_dir():
                m = re.match(r"^REQ-(\d+)", p.name, re.IGNORECASE)
                if m:
                    existing_nums.append(int(m.group(1)))
        next_num = (max(existing_nums) + 1) if existing_nums else 1
        slug = _slugify(title, max_len=28)
        folder_name = f"REQ-{next_num:03d}_{slug}"
        item_dir = root / folder_name
        idx = 2
        while item_dir.exists():
            folder_name = f"REQ-{next_num:03d}_{slug}_{idx}"
            item_dir = root / folder_name
            idx += 1

        (item_dir / "context").mkdir(parents=True, exist_ok=True)
        (item_dir / "result").mkdir(parents=True, exist_ok=True)

        now_s = _now_iso()
        target_files = payload.get("targetFiles")
        if isinstance(target_files, str):
            target_files = [x.strip() for x in target_files.splitlines() if x.strip()]
        elif not isinstance(target_files, list):
            target_files = []

        meta = {
            "id": folder_name,
            "title": title,
            "summary": str(payload.get("summary") or "").strip(),
            "status": "pending",
            "sender": str(payload.get("sender") or "Gemini 4 Neon").strip(),
            "targetFiles": [str(x) for x in target_files[:12]],
            "createdAt": now_s,
            "updatedAt": now_s,
        }
        with self._lock:
            atomic_write_text(item_dir / "meta.json", json.dumps(meta, ensure_ascii=False, indent=2))
            md_content = prompt if prompt.lstrip().startswith("#") else f"# {title}\n\n{prompt}\n"
            atomic_write_text(item_dir / "PROMPT.md", md_content)

        return {"ok": True, "item": self._read_item(item_dir), "list": self.list_requests()}

    def update_status(self, req_id: str, status: str) -> dict[str, Any]:
        st = str(status or "").strip().lower()
        if st not in VALID_STATUSES:
            return {"ok": False, "error": f"不支援的狀態：{st}"}
        try:
            item_dir = self._safe_item_dir(req_id)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        root_resolved = self.ensure_root().resolve()
        if not item_dir.is_dir() or item_dir.is_symlink() or not item_dir.resolve().is_relative_to(root_resolved):
            return {"ok": False, "error": "找不到該筆工單"}

        with self._lock:
            meta_path = item_dir / "meta.json"
            if meta_path.is_symlink():
                return {"ok": False, "error": "拒絕寫入符號連結"}
            meta: dict[str, Any] = {}
            if meta_path.is_file():
                try:
                    raw = json.loads(meta_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        meta = raw
                except Exception:
                    meta = {}
            meta["id"] = item_dir.name
            meta["status"] = st
            meta["updatedAt"] = _now_iso()
            atomic_write_text(meta_path, json.dumps(meta, ensure_ascii=False, indent=2))
        return {"ok": True, "item": self._read_item(item_dir), "list": self.list_requests()}

    def delete_request(self, req_id: str) -> dict[str, Any]:
        try:
            item_dir = self._safe_item_dir(req_id)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        root_resolved = self.ensure_root().resolve()
        if not item_dir.is_dir() or item_dir.is_symlink() or not item_dir.resolve().is_relative_to(root_resolved):
            return {"ok": False, "error": "找不到該筆工單"}
        with self._lock:
            shutil.rmtree(item_dir)
        return {"ok": True, "list": self.list_requests()}

    def open_folder(self, req_id: str = "") -> dict[str, Any]:
        try:
            root_resolved = self.ensure_root().resolve()
            target = self._safe_item_dir(req_id) if req_id else root_resolved
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        if not target.is_dir() or target.is_symlink() or not target.resolve().is_relative_to(root_resolved):
            return {"ok": False, "error": "資料夾不存在或路徑無效"}
        try:
            if sys.platform == "win32":
                os.startfile(str(target))  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(target)])
            else:
                subprocess.Popen(["xdg-open", str(target)])
            return {"ok": True, "path": str(target)}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
