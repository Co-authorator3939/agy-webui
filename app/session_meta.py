"""Local UI metadata overlay (rename / pin / soft-delete) shared across all providers.

Never modifies underlying AGY/Codex harness storage.
"""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

_LOCK = threading.Lock()


class SessionMetaStore:
    def __init__(self, data_dir: Path, imported=None) -> None:
        self.path = Path(data_dir) / "session_meta.json"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._data = self._load()
        # Persist this marker with the first normal edit so unpinning or clearing a
        # migrated title survives a restart. Never inherit access from an import.
        if imported and not self._data.get("imported014"):
            deleted = set(self._data["deleted"])
            for key, title in imported["titles"].items():
                if key not in deleted:
                    self._data["titles"].setdefault(key, title)
            self._data["pinned"] = list(dict.fromkeys(
                self._data["pinned"] + [k for k in imported["pinned"] if k not in deleted]))
            for key,title in imported.get("archived",{}).items():
                if (key not in deleted and key not in self._data["titles"] and key not in self._data["pinned"]
                        and key not in self._data["restored"] and key not in self._data["categories"]):
                    if key not in self._data["archived"]:
                        self._data["archived"].append(key)
                    if title:
                        self._data["titles"][key]=title
            for scope,keys in imported.get("order",{}).items():
                self._data["customOrder"].setdefault(scope,keys)
            self._data["imported014"] = True

    def _load(self) -> dict[str, Any]:
        default = {"titles": {}, "pinned": [], "deleted": [], "customOrder": {}, "archived": [], "categories": {}, "restored": []}
        if not self.path.is_file():
            return default
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return {
                    "titles": dict(raw.get("titles") or {}),
                    "imported014": raw.get("imported014") is True,
                    "agyFull": raw.get("agyFull") if isinstance(raw.get("agyFull"), dict) else {},
                    "codexFull": raw.get("codexFull") if isinstance(raw.get("codexFull"), dict) else {},
                    "pinned": list(dict.fromkeys(raw.get("pinned") or [])),
                    "restored": list(dict.fromkeys(raw.get("restored") or [])),
                    "archived": list(dict.fromkeys(raw.get("archived") or [])),
                    "categories": dict(raw.get("categories") or {}),
                    "deleted": list(dict.fromkeys(raw.get("deleted") or [])),
                    "customOrder": dict(raw.get("customOrder") or {}),
                }
        except Exception:
            pass
        return default

    def _save_locked(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.path)

    @staticmethod
    def _key(provider: str, sid: str) -> str:
        return f"{provider}:{sid}"

    def snapshot(self) -> dict[str, Any]:
        with _LOCK:
            return {
                "titles": dict(self._data["titles"]),
                "pinOrder": list(self._data["pinned"]),
                "pinned": set(self._data["pinned"]),
                "restored": set(self._data["restored"]),
                "archived": set(self._data["archived"]),
                "categories": dict(self._data["categories"]),
                "deleted": set(self._data["deleted"]),
                "customOrder": dict(self._data.get("customOrder") or {}),
            }

    def remembers_full(self, sid: str, cwd: str, provider="codex") -> bool:
        with _LOCK:
            return bool(sid and cwd and self._data.get(provider + "Full", {}).get(sid) == cwd
                        and self._key(provider, sid) not in self._data["deleted"])

    def remember_full(self, sid: str, cwd: str | None, provider="codex") -> None:
        field = provider + "Full"
        with _LOCK:
            old = self._data.get(field, {})
            if old.get(sid) == cwd:
                return
            updated = dict(old)
            if cwd:
                updated[sid] = cwd
            else:
                updated.pop(sid, None)
            self._data[field] = updated
            try:
                self._save_locked()
            except Exception:
                self._data[field] = old
                raise

    def order_pins(self,keys):
        if not isinstance(keys,list) or not all(isinstance(k,str) for k in keys):
            raise ValueError("請提供置頂對話順序")
        with _LOCK:
            old=self._data["pinned"]
            selected=set(keys).intersection(old)
            ordered=iter(dict.fromkeys(k for k in keys if k in selected))
            self._data["pinned"]=[next(ordered) if k in selected else k for k in old]
            self._save_locked()

    def set_order(self, scope: str, keys: list[str]) -> None:
        sc = str(scope or "").strip()[:260]
        if not sc:
            return
        clean = list(dict.fromkeys(str(k) for k in (keys or []) if k))[:400]
        with _LOCK:
            self._data.setdefault("customOrder", {})[sc] = clean
            self._save_locked()

    def set_title(self, provider: str, sid: str, title: str) -> None:
        k = self._key(provider, sid)
        clean = (title or "").strip()[:120]
        with _LOCK:
            if clean:
                self._data["titles"][k] = clean
            else:
                self._data["titles"].pop(k, None)
            self._save_locked()

    def set_pinned(self, provider: str, sid: str, pinned: bool) -> None:
        k = self._key(provider, sid)
        with _LOCK:
            arr = [x for x in self._data["pinned"] if x != k]
            if pinned:
                arr.insert(0, k)
            self._data["pinned"] = arr
            self._save_locked()

    def organize(self, provider, sid, body):
        key = self._key(provider,sid)
        category = body.get("category","")
        if not isinstance(category,str) or len(category)>40 or not isinstance(body.get("archived",False),bool):
            raise ValueError("分類限 40 字")
        with _LOCK:
            old = self._data
            cats = dict(old["categories"])
            restored = old["restored"][:]
            archived = old["archived"][:]
            if "archived" in body:
                archived = [k for k in archived if k != key]
                if body["archived"]:
                    archived.append(key)
                elif key not in restored:
                    restored.append(key)
            if "category" in body:
                cats.pop(key,None)
                if category.strip():
                    cats[key]=category.strip()
            self._data = dict(old,archived=archived,categories=cats,restored=restored)
            try:
                self._save_locked()
            except Exception:
                self._data = old
                raise

    def mark_deleted(self, provider: str, sid: str) -> None:
        k = self._key(provider, sid)
        with _LOCK:
            if provider in ("agy", "codex"):
                self._data.get(provider + "Full", {}).pop(sid, None)
            self._data["categories"].pop(k,None)
            self._data["restored"]=[x for x in self._data["restored"] if x!=k]
            self._data["archived"] = [x for x in self._data["archived"] if x != k]
            if k not in self._data["deleted"]:
                self._data["deleted"].append(k)
            self._data["pinned"] = [x for x in self._data["pinned"] if x != k]
            self._data["titles"].pop(k, None)
            self._save_locked()
