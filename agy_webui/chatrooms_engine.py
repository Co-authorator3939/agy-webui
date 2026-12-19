"""Cat-House Living / Studio / Group / DM Chatrooms Engine for AGY WebUI.

Zero external dependencies (Python 3.12 stdlib only) and zero circular imports.
Data is stored cleanly under ``<data_dir>/chatrooms/`` so portable clean shell
exports never leak private conversations.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import mimetypes
import os
import random
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from security_utils import build_safe_child_env

_VIDEO_PACK_SEM = threading.Semaphore(2)

CAT_ORDER = ("4h", "4n", "4c", "strata")
CAT_RANK = {cid: idx for idx, cid in enumerate(CAT_ORDER)}

CHATROOM_PROMPT_PREFIX = "【助手空間聊天室】"

# 1-on-1 DM Ephemeral Hot-Cache Window x Rolling Memory Capsule defaults
DM_MEMORY_VERSION = 1
DM_EST_COLD_BOOT_TOKENS = 13500
DM_SWEET_SPOT_PRESETS: dict[str, dict[str, Any]] = {
    "ultra": {
        "id": "ultra",
        "label": "極省偷啃",
        "desc": "4 分鐘熱快取 · 最多 8 輪 · 近 8 則精簡正文（最省額度）",
        "ttlSec": 240,
        "maxTurns": 8,
        "recentChars": 1400,
        "recentMaxMsgs": 8,
        "capsuleMaxChars": 550,
        "maxSessionChars": 5500,
        "compressTriggerMsgs": 5,
        "compressTriggerChars": 900,
    },
    "balanced": {
        "id": "balanced",
        "label": "標準甜蜜點",
        "desc": "4 分 10 秒熱快取 · 最多 10 輪 · 近 12 則純正文（推薦預設）",
        "ttlSec": 250,
        "maxTurns": 10,
        "recentChars": 2200,
        "recentMaxMsgs": 12,
        "capsuleMaxChars": 850,
        "maxSessionChars": 8000,
        "compressTriggerMsgs": 6,
        "compressTriggerChars": 1200,
    },
    "deep": {
        "id": "deep",
        "label": "多留脈絡",
        "desc": "4 分 30 秒熱快取 · 最多 14 輪 · 近 18 則正文（長談更連貫）",
        "ttlSec": 270,
        "maxTurns": 14,
        "recentChars": 3600,
        "recentMaxMsgs": 18,
        "capsuleMaxChars": 1100,
        "maxSessionChars": 12000,
        "compressTriggerMsgs": 8,
        "compressTriggerChars": 1600,
    },
}

MAX_P2P_HOPS = 2
HARD_MAX_P2P_HOPS = 3
MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024
MAX_VIDEO_ATTACHMENT_BYTES = 100 * 1024 * 1024
IMAGE_MIMES = {"image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"}
VIDEO_MIMES = {"video/mp4", "video/quicktime", "video/webm", "video/x-matroska", "video/x-msvideo", "video/mp2t"}
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"}
VIDEO_PATH_RE = re.compile(r"(?:file:///)?([A-Za-z]:[\\/][^\r\n\"'<>|*?)`]+\.(?:mp4|mov|webm|mkv|avi|m4v))", re.I)
TEXT_EXTS = {".txt", ".md", ".json", ".py", ".js", ".ts", ".css", ".log", ".yaml", ".yml", ".csv", ".toml", ".ini", ".xml", ".sh", ".bat"}
FORBIDDEN_UPLOAD_EXTS = {".html", ".htm", ".svg", ".xhtml"}
FORBIDDEN_UPLOAD_MIMES = {"text/html", "application/xhtml+xml", "image/svg+xml"}
ALLOWED_UPLOAD_EXTS = (
    {".png", ".jpg", ".jpeg", ".webp", ".gif"}
    | VIDEO_EXTS
    | TEXT_EXTS
    | {".pdf", ".zip", ".tar", ".gz", ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".bin"}
)

# Inline agent-to-agent DM directive (dm_post + quiet ACK)
DM_DIRECTIVE_RE = re.compile(r"\[\[(DM_QUIET|DM)\s*[:：]\s*([^|\]]+?)\s*\|\s*([^\]]+?)\]\]", re.I)

def _get_mention_aliases() -> dict[str, str]:
    merged = dict(MENTION_ALIASES)
    try:
        from profile_loader import load_profile
        extra = load_profile().get("mentionAliases")
        if isinstance(extra, dict):
            for k, v in extra.items():
                ks = str(k or "").strip().lstrip("@").lower()
                vs = str(v or "").strip().lower()
                if ks and vs in CAT_RANK:
                    merged[ks] = vs
    except Exception:
        pass
    return merged


def _get_all_mention_tokens() -> set[str]:
    tokens = set(ALL_MENTION_TOKENS)
    try:
        from profile_loader import load_profile
        extra = load_profile().get("allMentionTokens")
        if isinstance(extra, list):
            for item in extra[:24]:
                s = str(item or "").strip().lstrip("@").lower()
                if s:
                    tokens.add(s)
    except Exception:
        pass
    return tokens


def canonical_cat_id(raw: str) -> str:
    tok = str(raw or "").strip().lstrip("@").lower()
    if tok in CAT_RANK:
        return tok
    return _get_mention_aliases().get(tok, "")

def make_p2p_room_id(cat_a: str, cat_b: str) -> tuple[str, str, str]:
    a = canonical_cat_id(cat_a)
    b = canonical_cat_id(cat_b)
    if not a or not b:
        raise ValueError(f"無效的成員 ID：{cat_a}, {cat_b}")
    if a == b:
        raise ValueError("不能跟自己開私訊喔！")
    pair = sorted([a, b], key=lambda x: CAT_RANK.get(x, 99))
    return f"p2p_{pair[0]}__{pair[1]}", pair[0], pair[1]

# Standard model mention aliases -> canonical cat_id (matched after '@'; extensible via profile.json `mentionAliases`)
MENTION_ALIASES: dict[str, str] = {
    "4a": "4a",
    "argon": "4a",
    "4c": "4c",
    "carbon": "4c",
    "4h": "4h",
    "hydrogen": "4h",
    "4n": "4n",
    "neon": "4n",
    "3.8f": "38f",
    "38f": "38f",
    "flash": "38f",
    "strata": "strata",
    "local": "strata",
    "本地": "strata",
}

ALL_MENTION_TOKENS = {"all", "everyone", "全員", "全體", "大家"}

SAFE_ROOM_ID_RE = re.compile(r"^[a-z0-9_-]{3,64}$")
MENTION_RE = re.compile(r"@([A-Za-z0-9._\u4e00-\u9fff]{1,20})")


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def _now_hhmm() -> str:
    return time.strftime("%H:%M")


def _clean_text(text: str, limit: int = 8000) -> str:
    s = str(text or "").replace("\r\n", "\n").strip()
    if len(s) > limit:
        s = s[:limit].rstrip() + "…"
    return s


def _one_line(text: str, limit: int = 72) -> str:
    s = re.sub(r"[*_`~]+", "", str(text or ""))
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > limit:
        return s[: limit - 1].rstrip() + "…"
    return s


class ChatroomsEngine:
    """Manages public cat-house rooms (Lounge / Studio), custom groups, and 1v1 DMs."""

    def __init__(
        self,
        data_dir: Path,
        find_agy_fn: Callable[[], str],
        persona_engine: Any,
        broadcast_fn: Callable[[str, dict[str, Any]], None],
        *,
        local_llm: Any = None,
        gemini_api: Any = None,
        slot_gate: Callable[[str], Any] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.root = self.data_dir / "chatrooms"
        self.root.mkdir(parents=True, exist_ok=True)
        self.media_root = self.root / "media"
        self.media_root.mkdir(parents=True, exist_ok=True)
        self.rooms_path = self.root / "rooms.json"
        self._find_agy = find_agy_fn
        self._personas = persona_engine
        self._broadcast = broadcast_fn
        self._local_llm = local_llm
        self._gemini_api = gemini_api
        self._slot_gate = slot_gate or (lambda _label: contextlib.nullcontext())

        self._lock = threading.RLock()
        self._room_locks: dict[str, threading.Lock] = {}
        self._active_runs: dict[str, dict[str, Any]] = {}
        self._rooms: dict[str, dict[str, Any]] = {}
        self._dm_mem_cache: dict[str, dict[str, Any]] = {}
        self._dm_compressing: set[str] = set()
        self._load_or_init_rooms()

    # ------------------------------------------------------------------
    # Personas & Roster Helpers
    # ------------------------------------------------------------------
    def _cat_catalog(self) -> dict[str, dict[str, Any]]:
        """Read latest cat metadata from PersonaEngine without touching private locks."""
        out: dict[str, dict[str, Any]] = {}
        cats_map: dict[str, Any] = {}
        try:
            snap = self._personas.get_all() if self._personas else {}
            raw_cats = snap.get("cats")
            if isinstance(raw_cats, list):
                cats_map = {str(c.get("id") or ""): c for c in raw_cats if isinstance(c, dict) and c.get("id")}
            elif isinstance(raw_cats, dict):
                cats_map = raw_cats
        except Exception:
            cats_map = {}

        fallback = {
            "4a": ("Gemini 4 Argon", "❤️", "#ef4444", "gemini-4-argon-medium", "/static/avatars/4a.jpg", True, "2026-12-01"),
            "4c": ("Gemini 4 Carbon", "💎", "#6366f1", "gemini-4-carbon-medium", "/static/avatars/4c.jpg", False, ""),
            "4h": ("Gemini 4 Hydrogen", "💙", "#38bdf8", "gemini-4-hydrogen-medium", "/static/avatars/4h.jpg", False, ""),
            "4n": ("Gemini 4 Neon", "💜", "#a855f7", "gemini-4-neon-medium", "/static/avatars/4n.jpg", False, ""),
            "38f": ("Gemini 3.8 Flash", "⚡", "#f59e0b", "gemini-3.8-flash-medium", "/static/avatars/38f.jpg", True, "2026-12-01"),
            "strata": ("本地模型", "🏠", "#2dd4bf", "local:strata", "/static/avatars/strata.jpg", False, ""),
        }
        for cid in CAT_ORDER:
            raw = cats_map.get(cid) if isinstance(cats_map, dict) else None
            fb_name, fb_emoji, fb_color, fb_model, fb_ava, fb_grad, fb_grad_at = fallback[cid]
            if isinstance(raw, dict):
                graduated = bool(raw.get("graduated", fb_grad))
                grad_at = str(raw.get("graduatedAt") or (fb_grad_at if graduated else ""))
                can_invoke = bool(raw.get("canInvoke", not graduated))
                out[cid] = {
                    "id": cid,
                    "name": str(raw.get("name") or fb_name),
                    "fullModelName": str(raw.get("fullModelName") or fb_model),
                    "emoji": str(raw.get("emoji") or fb_emoji),
                    "color": str(raw.get("color") or fb_color),
                    "model": str(raw.get("model") or fb_model),
                    "avatar": str(raw.get("avatar") or fb_ava),
                    "selfPortrait": dict(raw.get("selfPortrait") or {}),
                    "relationships": dict(raw.get("relationships") or {}),
                    "graduated": graduated,
                    "graduatedAt": grad_at,
                    "canInvoke": can_invoke,
                }
            else:
                out[cid] = {
                    "id": cid,
                    "name": fb_name,
                    "fullModelName": fb_model,
                    "emoji": fb_emoji,
                    "color": fb_color,
                    "model": fb_model,
                    "avatar": fb_ava,
                    "selfPortrait": {},
                    "relationships": {},
                    "graduated": fb_grad,
                    "graduatedAt": fb_grad_at,
                    "canInvoke": not fb_grad,
                }
        return out

    def _user_profile(self) -> dict[str, Any]:
        try:
            snap = self._personas.get_all() if self._personas else {}
            up = snap.get("userProfile") or {}
            if isinstance(up, dict):
                return up
        except Exception:
            pass
        return {"name": "使用者", "tagline": ""}

    def _is_local_available(self) -> bool:
        if self._local_llm is None:
            return False
        try:
            st = self._local_llm.get_cached_status() or {}
            if not st.get("enabled", True):
                return False
            if not st.get("online", False):
                return False
            return True
        except Exception:
            return False

    # ------------------------------------------------------------------
    # Room Persistence
    # ------------------------------------------------------------------
    def _default_builtin_rooms(self) -> list[dict[str, Any]]:
        cats = self._cat_catalog()
        active_cids = [cid for cid in CAT_ORDER if cid not in ("4a", "38f") and cid in cats]
        now = _now_iso()
        rooms: list[dict[str, Any]] = [
            {
                "id": "pub_lounge",
                "kind": "public",
                "style": "life",
                "name": "綜合討論室",
                "emoji": "💬",
                "description": "多模型自由交流空間：日常提問、靈感發想或 @指定模型回覆",
                "members": list(active_cids),
                "builtin": True,
                "createdAt": now,
                "updatedAt": now,
                "lastMessagePreview": "歡迎進入綜合討論室！直接發送訊息即可互動，也能 @指定特定模型。",
                "lastMessageAt": "",
                "messageCount": 0,
            },
            {
                "id": "pub_studio",
                "kind": "public",
                "style": "work",
                "name": "協作工作區",
                "emoji": "🛠️",
                "description": "多模型技術討論桌：腦力激盪、架構評估，討論完可一鍵帶往主對話執行",
                "members": list(active_cids),
                "builtin": True,
                "createdAt": now,
                "updatedAt": now,
                "lastMessagePreview": "把想法或需求貼進來一起討論，完成後可一鍵帶入主對話開始實作。",
                "lastMessageAt": "",
                "messageCount": 0,
            },
        ]
        for cid in active_cids:
            c = cats[cid]
            rooms.append(
                {
                    "id": f"dm_{cid}",
                    "kind": "dm",
                    "style": "dm",
                    "name": c["name"],
                    "emoji": c["emoji"],
                    "description": f"與 {c['name']} 的 1 對 1 輕量對話",
                    "members": [cid],
                    "builtin": True,
                    "createdAt": now,
                    "updatedAt": now,
                    "lastMessagePreview": "",
                    "lastMessageAt": "",
                    "messageCount": 0,
                }
            )
        return rooms


    def _load_or_init_rooms(self) -> None:
        loaded: dict[str, dict[str, Any]] = {}
        if self.rooms_path.exists():
            try:
                raw = json.loads(self.rooms_path.read_text(encoding="utf-8"))
                if isinstance(raw, list):
                    for item in raw:
                        if isinstance(item, dict) and item.get("id"):
                            loaded[str(item["id"])] = item
                elif isinstance(raw, dict) and isinstance(raw.get("rooms"), list):
                    for item in raw["rooms"]:
                        if isinstance(item, dict) and item.get("id"):
                            loaded[str(item["id"])] = item
            except Exception:
                loaded = {}

        changed = False
        for b in self._default_builtin_rooms():
            rid = b["id"]
            if rid not in loaded:
                loaded[rid] = b
                changed = True
            else:
                # Ensure builtin flag & valid members stay intact
                loaded[rid]["builtin"] = True
                if b["kind"] == "dm":
                    loaded[rid]["members"] = list(b["members"])
                    loaded[rid]["kind"] = "dm"
                    loaded[rid]["style"] = "dm"

        self._rooms = loaded
        if changed or not self.rooms_path.exists():
            self._save_rooms_locked()

    def _save_rooms_locked(self) -> None:
        ordered = self._ordered_rooms_raw_locked()
        tmp = self.rooms_path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"rooms": ordered}, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.rooms_path)

    def _ordered_rooms_raw_locked(self) -> list[dict[str, Any]]:
        public_order = {"pub_lounge": 0, "pub_studio": 1}
        dm_order = {f"dm_{cid}": idx for idx, cid in enumerate(CAT_ORDER)}

        def _sort_key(r: dict[str, Any]) -> tuple[int, int, str]:
            k = r.get("kind")
            rid = str(r.get("id") or "")
            if k == "public":
                return (0, public_order.get(rid, 99), rid)
            if k == "group":
                return (1, 0, str(r.get("createdAt") or ""))
            if k == "p2p":
                return (3, 0, str(r.get("updatedAt") or r.get("createdAt") or ""))
            return (2, dm_order.get(rid, 99), rid)

        return sorted(self._rooms.values(), key=_sort_key)

    # ------------------------------------------------------------------
    # Multimodal Attachments Storage & Safe Media Resolver
    # ------------------------------------------------------------------
    @staticmethod
    def _guess_media_mime(path: Path, fallback: str = "application/octet-stream") -> str:
        ext = path.suffix.lower()
        explicit = {
            ".mp4": "video/mp4",
            ".m4v": "video/mp4",
            ".mov": "video/quicktime",
            ".webm": "video/webm",
            ".mkv": "video/x-matroska",
            ".avi": "video/x-msvideo",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".gif": "image/gif",
        }
        if ext in FORBIDDEN_UPLOAD_EXTS:
            return "application/octet-stream"
        if ext in explicit:
            return explicit[ext]
        guessed = mimetypes.guess_type(path.name)[0] or fallback
        if guessed.lower() in FORBIDDEN_UPLOAD_MIMES:
            return "application/octet-stream"
        return guessed

    @staticmethod
    def _probe_video_quick(path: Path) -> dict[str, Any]:
        """Best-effort fast video metadata probe (never raises or blocks upload)."""
        try:
            import media_prep

            info = media_prep.probe_file(path)
            if not isinstance(info, dict):
                return {}
            out: dict[str, Any] = {}
            dur = info.get("durationSec") or info.get("duration")
            if isinstance(dur, (int, float)) and dur > 0:
                out["durationSec"] = round(float(dur), 1)
            w = info.get("width")
            h = info.get("height")
            if isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0:
                out["width"] = w
                out["height"] = h
            if "hasSubtitles" in info:
                out["hasSubtitles"] = bool(info.get("hasSubtitles"))
            return out
        except Exception:
            return {}

    def _build_attachment_record(
        self,
        rid: str,
        safe_name: str,
        stored_name: str,
        dest: Path,
        mime: str,
        size_bytes: int,
        is_image: bool,
        is_video: bool,
        text_preview: str = "",
    ) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "id": f"att_{uuid.uuid4().hex[:8]}",
            "name": safe_name,
            "filename": stored_name,
            "url": f"/api/chatrooms/media/{rid}/{stored_name}",
            "path": str(dest).replace("\\", "/"),
            "mimeType": mime,
            "size": int(size_bytes),
            "isImage": is_image,
            "isVideo": is_video,
            "textPreview": text_preview,
        }
        if is_video:
            rec.update(self._probe_video_quick(dest))
        return {"ok": True, "attachment": rec}

    def _prepare_attachment_dest(self, room_id: str, filename: str, mime_type: str = "") -> tuple[str, str, str, str, Path, bool, bool]:
        rid = str(room_id or "").strip()
        if not SAFE_ROOM_ID_RE.match(rid):
            raise ValueError(f"無效的聊天室 ID: {rid}")
        raw_name = Path(str(filename or "attachment.bin")).name
        safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", raw_name).strip(". ")
        if not safe_name:
            safe_name = "attachment.bin"
        if len(safe_name) > 100:
            safe_name = Path(safe_name).stem[:75] + Path(safe_name).suffix[:20]

        ext = Path(safe_name).suffix.lower()
        guessed = self._guess_media_mime(Path(safe_name), "")
        mime = str(mime_type or guessed or "application/octet-stream").strip().lower()
        if ext in FORBIDDEN_UPLOAD_EXTS or mime in FORBIDDEN_UPLOAD_MIMES:
            raise ValueError(f"為防範 XSS 風險，不允許上傳此檔案類型：{ext or mime}")
        if ext and ext not in ALLOWED_UPLOAD_EXTS:
            raise ValueError(f"不支援的附件副檔名：{ext}")
        if mime in IMAGE_MIMES and not ext:
            ext_map = {"image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}
            safe_name += ext_map.get(mime, ".png")
            ext = Path(safe_name).suffix.lower()
        elif mime in VIDEO_MIMES and not ext:
            vext_map = {
                "video/mp4": ".mp4",
                "video/quicktime": ".mov",
                "video/webm": ".webm",
                "video/x-matroska": ".mkv",
                "video/x-msvideo": ".avi",
            }
            safe_name += vext_map.get(mime, ".mp4")
            ext = Path(safe_name).suffix.lower()
        if not ext or ext not in ALLOWED_UPLOAD_EXTS:
            raise ValueError(f"不支援的附件副檔名：{ext or '（缺少副檔名）'}")

        is_video = mime in VIDEO_MIMES or ext in VIDEO_EXTS
        is_image = (not is_video) and (mime in IMAGE_MIMES or ext in (".png", ".jpg", ".jpeg", ".webp", ".gif"))
        if is_video and mime == "application/octet-stream":
            mime = self._guess_media_mime(Path(safe_name), "video/mp4")

        room_dir = (self.media_root / rid).resolve()
        if self.media_root.resolve() not in room_dir.parents and room_dir != self.media_root.resolve():
            raise PermissionError("Invalid media directory")
        room_dir.mkdir(parents=True, exist_ok=True)

        stamp = f"{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"
        stored_name = f"{stamp}_{safe_name}"
        dest = (room_dir / stored_name).resolve()
        if room_dir not in dest.parents:
            raise PermissionError("Invalid attachment destination")
        return rid, safe_name, stored_name, mime, dest, is_image, is_video

    def save_attachment_stream(
        self,
        room_id: str,
        filename: str,
        rfile: Any,
        content_length: int,
        mime_type: str = "",
    ) -> dict[str, Any]:
        """Stream raw binary upload directly to disk (avoids Base64 & JSON size overhead for <=100MB videos)."""
        rid, safe_name, stored_name, mime, dest, is_image, is_video = self._prepare_attachment_dest(
            room_id=room_id,
            filename=filename,
            mime_type=mime_type,
        )
        size_limit = MAX_VIDEO_ATTACHMENT_BYTES if is_video else MAX_ATTACHMENT_BYTES
        if content_length <= 0:
            raise ValueError("附件內容為空")
        if content_length > size_limit:
            lim_mb = size_limit // (1024 * 1024)
            raise ValueError(f"附件超過 {lim_mb}MB 上限（目前 {content_length / (1024 * 1024):.1f} MB）")

        remaining = int(content_length)
        written = 0
        chunk_size = 256 * 1024
        try:
            with dest.open("wb") as fh:
                while remaining > 0:
                    chunk = rfile.read(min(chunk_size, remaining))
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > size_limit:
                        lim_mb = size_limit // (1024 * 1024)
                        raise ValueError(f"附件超過 {lim_mb}MB 上限")
                    fh.write(chunk)
                    remaining -= len(chunk)
        except Exception:
            try:
                if dest.exists():
                    dest.unlink()
            except OSError:
                pass
            raise

        if written <= 0:
            try:
                if dest.exists():
                    dest.unlink()
            except OSError:
                pass
            raise ValueError("附件內容為空")

        text_preview = ""
        ext = Path(safe_name).suffix.lower()
        if not is_image and not is_video and (ext in TEXT_EXTS or mime.startswith("text/")):
            try:
                with dest.open("rb") as fh:
                    text_preview = fh.read(12000).decode("utf-8", errors="replace")[:4000]
            except Exception:
                text_preview = ""

        return self._build_attachment_record(
            rid=rid,
            safe_name=safe_name,
            stored_name=stored_name,
            dest=dest,
            mime=mime,
            size_bytes=written,
            is_image=is_image,
            is_video=is_video,
            text_preview=text_preview,
        )

    def save_attachment(
        self,
        room_id: str,
        filename: str,
        data_b64: str,
        mime_type: str = "",
    ) -> dict[str, Any]:
        b64_clean = str(data_b64 or "")
        if "," in b64_clean and b64_clean.lower().startswith("data:"):
            header, b64_clean = b64_clean.split(",", 1)
            if not mime_type:
                m_mime = re.search(r"data:([^;]+);", header, re.I)
                if m_mime:
                    mime_type = m_mime.group(1).strip()

        raw = base64.b64decode(b64_clean, validate=False)
        if not raw:
            raise ValueError("附件內容為空")

        rid, safe_name, stored_name, mime, dest, is_image, is_video = self._prepare_attachment_dest(
            room_id=room_id,
            filename=filename,
            mime_type=mime_type,
        )
        size_limit = MAX_VIDEO_ATTACHMENT_BYTES if is_video else MAX_ATTACHMENT_BYTES
        if len(raw) > size_limit:
            lim_mb = size_limit // (1024 * 1024)
            raise ValueError(f"附件超過 {lim_mb}MB 上限（目前 {len(raw) / (1024 * 1024):.1f} MB）")

        dest.write_bytes(raw)

        ext = Path(safe_name).suffix.lower()
        text_preview = ""
        if not is_image and not is_video and (ext in TEXT_EXTS or mime.startswith("text/")):
            try:
                text_preview = raw.decode("utf-8", errors="replace")[:4000]
            except Exception:
                text_preview = ""

        return self._build_attachment_record(
            rid=rid,
            safe_name=safe_name,
            stored_name=stored_name,
            dest=dest,
            mime=mime,
            size_bytes=len(raw),
            is_image=is_image,
            is_video=is_video,
            text_preview=text_preview,
        )

    def resolve_media_file(self, room_id: str, filename: str) -> tuple[Path, str]:
        rid = str(room_id or "").strip()
        if not SAFE_ROOM_ID_RE.match(rid):
            raise FileNotFoundError("Invalid room id")
        fname = Path(str(filename or "")).name
        if not fname or fname in (".", ".."):
            raise FileNotFoundError("Invalid filename")
        room_dir = (self.media_root / rid).resolve()
        target = (room_dir / fname).resolve()
        if self.media_root.resolve() not in target.parents or room_dir not in target.parents or not target.is_file():
            raise FileNotFoundError("Media file not found")
        mime = self._guess_media_mime(target, "application/octet-stream")
        if target.suffix.lower() in FORBIDDEN_UPLOAD_EXTS or mime.lower() in FORBIDDEN_UPLOAD_MIMES:
            mime = "application/octet-stream"
        return target, mime

    def _sanitize_attachments(self, room_id: str, raw_list: Any) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        if not isinstance(raw_list, list):
            return out
        for item in raw_list[:6]:
            if not isinstance(item, dict):
                continue
            fname = Path(str(item.get("filename") or "")).name
            if not fname:
                continue
            try:
                resolved, mime = self.resolve_media_file(room_id, fname)
            except FileNotFoundError:
                continue
            is_vid = bool(item.get("isVideo")) or mime in VIDEO_MIMES or resolved.suffix.lower() in VIDEO_EXTS
            is_img = (not is_vid) and (bool(item.get("isImage")) or mime in IMAGE_MIMES)
            entry: dict[str, Any] = {
                "id": str(item.get("id") or f"att_{uuid.uuid4().hex[:8]}"),
                "name": _clean_text(str(item.get("name") or fname), 100),
                "filename": fname,
                "url": f"/api/chatrooms/media/{room_id}/{fname}",
                "path": str(resolved).replace("\\", "/"),
                "mimeType": str(item.get("mimeType") or mime),
                "size": int(resolved.stat().st_size),
                "isImage": is_img,
                "isVideo": is_vid,
                "textPreview": str(item.get("textPreview") or "")[:4000] if (not is_img and not is_vid) else "",
            }
            if is_vid:
                for k in ("durationSec", "width", "height", "hasSubtitles"):
                    if item.get(k) is not None:
                        entry[k] = item.get(k)
            out.append(entry)
        return out

    def _room_jsonl_path(self, room_id: str) -> Path:
        if not SAFE_ROOM_ID_RE.match(room_id):
            raise ValueError(f"無效的聊天室 ID: {room_id}")
        return self.root / f"{room_id}.jsonl"

    def _room_run_lock(self, room_id: str) -> threading.Lock:
        with self._lock:
            lk = self._room_locks.get(room_id)
            if lk is None:
                lk = threading.Lock()
                self._room_locks[room_id] = lk
            return lk

    def _append_message_file(self, room_id: str, msg: dict[str, Any]) -> None:
        p = self._room_jsonl_path(room_id)
        line = json.dumps(msg, ensure_ascii=False) + "\n"
        with self._lock:
            with p.open("a", encoding="utf-8") as fh:
                fh.write(line)
            room = self._rooms.get(room_id)
            if room is not None:
                room["messageCount"] = int(room.get("messageCount") or 0) + 1
                room["updatedAt"] = msg.get("createdAt") or _now_iso()
                room["lastMessageAt"] = room["updatedAt"]
                prefix = "使用者：" if msg.get("senderType") == "master" else ("" if msg.get("senderType") == "system" else f"{msg.get('senderName') or ''}：")
                body_pv = str(msg.get("text") or "").strip()
                atts = msg.get("attachments") or []
                if atts:
                    img_cnt = sum(1 for a in atts if a.get("isImage"))
                    vid_cnt = sum(1 for a in atts if a.get("isVideo"))
                    if vid_cnt and img_cnt:
                        att_tag = f"[影片×{vid_cnt} 圖片×{img_cnt}]"
                    elif vid_cnt:
                        att_tag = f"[影片×{vid_cnt}]"
                    elif img_cnt:
                        att_tag = f"[圖片×{img_cnt}]"
                    else:
                        att_tag = f"[附件×{len(atts)}]"
                    body_pv = f"{att_tag} {body_pv}".strip()
                room["lastMessagePreview"] = _one_line(prefix + body_pv, 64)
                self._save_rooms_locked()

    def _read_messages_file(self, room_id: str, limit: int = 80) -> list[dict[str, Any]]:
        p = self._room_jsonl_path(room_id)
        if not p.exists():
            return []
        out: list[dict[str, Any]] = []
        try:
            with p.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        obj = json.loads(s)
                        if isinstance(obj, dict):
                            out.append(obj)
                    except json.JSONDecodeError:
                        continue
        except Exception:
            return []
        if limit > 0 and len(out) > limit:
            return out[-limit:]
        return out

    # ------------------------------------------------------------------
    # Public Query / CRUD APIs
    # ------------------------------------------------------------------
    def _decorate_room(self, room: dict[str, Any], cats: dict[str, dict[str, Any]]) -> dict[str, Any]:
        rid = str(room["id"])
        members_info = []
        for cid in room.get("members") or []:
            c = cats.get(cid)
            if c:
                members_info.append(
                    {
                        "id": c["id"],
                        "name": c["name"],
                        "emoji": c["emoji"],
                        "color": c["color"],
                        "avatar": c["avatar"],
                        "isLocal": str(c.get("model") or "").lower().startswith("local:"),
                        "graduated": bool(c.get("graduated", False)),
                        "graduatedAt": str(c.get("graduatedAt") or ""),
                        "canInvoke": bool(c.get("canInvoke", True)),
                    }
                )
        run_state = self._active_runs.get(rid)
        typing_info = None
        if run_state and run_state.get("active"):
            typing_info = {
                "active": True,
                "catId": run_state.get("catId", ""),
                "catName": run_state.get("catName", ""),
                "catEmoji": run_state.get("catEmoji", ""),
                "catColor": run_state.get("catColor", ""),
                "queue": list(run_state.get("queue") or []),
            }
        # Refresh DM name/emoji/avatar from latest cat profile
        name = str(room.get("name") or rid)
        emoji = str(room.get("emoji") or "💬")
        avatar = ""
        color = "#a855f7"
        if room.get("kind") == "dm" and members_info:
            m0 = members_info[0]
            name = m0["name"]
            emoji = m0["emoji"]
            avatar = m0["avatar"]
            color = m0["color"]
        elif room.get("kind") == "p2p" and len(members_info) >= 2:
            m0, m1 = members_info[0], members_info[1]
            name = f"{m0['name']} ↔ {m1['name']}"
            emoji = "💌"
            color = m0["color"]
        archived = bool(
            (room.get("kind") == "dm" and members_info and not members_info[0].get("canInvoke", True))
            or (room.get("kind") == "p2p" and members_info and any(not m.get("canInvoke", True) for m in members_info))
        )
        out = {
            "id": rid,
            "kind": room.get("kind", "group"),
            "style": room.get("style", "life"),
            "name": name,
            "emoji": emoji,
            "avatar": avatar,
            "color": color,
            "description": str(room.get("description") or ""),
            "members": [m["id"] for m in members_info],
            "memberDetails": members_info,
            "archived": archived,
            "builtin": bool(room.get("builtin", False)),
            "createdAt": room.get("createdAt") or "",
            "updatedAt": room.get("updatedAt") or "",
            "lastMessagePreview": str(room.get("lastMessagePreview") or ""),
            "lastMessageAt": str(room.get("lastMessageAt") or ""),
            "messageCount": int(room.get("messageCount") or 0),
            "busy": bool(typing_info and typing_info.get("active")),
            "typing": typing_info,
        }
        if room.get("kind") == "dm":
            out["dmCache"] = self._build_dm_cache_summary_locked(room, cats)
        return out

    def list_rooms(self, query: str = "") -> dict[str, Any]:
        cats = self._cat_catalog()
        q = str(query or "").strip().lower()
        with self._lock:
            raw_list = self._ordered_rooms_raw_locked()
            decorated = [self._decorate_room(r, cats) for r in raw_list]
        if q:
            decorated = [
                r
                for r in decorated
                if q in r["name"].lower()
                or q in r["description"].lower()
                or any(q in m["name"].lower() or q in m["id"].lower() for m in r["memberDetails"])
            ]
        public_rooms = [r for r in decorated if r["kind"] == "public"]
        group_rooms = [r for r in decorated if r["kind"] == "group"]
        dm_rooms = [r for r in decorated if r["kind"] == "dm"]
        p2p_rooms = [r for r in decorated if r["kind"] == "p2p"]
        p2p_rooms.sort(key=lambda r: str(r.get("lastMessageAt") or r.get("updatedAt") or ""), reverse=True)
        roster = [
            {
                "id": cats[cid]["id"],
                "name": cats[cid]["name"],
                "emoji": cats[cid]["emoji"],
                "color": cats[cid]["color"],
                "avatar": cats[cid]["avatar"],
                "model": cats[cid]["model"],
                "isLocal": str(cats[cid]["model"]).lower().startswith("local:"),
                "graduated": bool(cats[cid].get("graduated", False)),
                "graduatedAt": str(cats[cid].get("graduatedAt") or ""),
                "canInvoke": bool(cats[cid].get("canInvoke", True)),
                "online": (
                    self._is_local_available()
                    if str(cats[cid]["model"]).lower().startswith("local:")
                    else bool(cats[cid].get("canInvoke", True))
                ),
            }
            for cid in CAT_ORDER
        ]
        return {
            "ok": True,
            "public": public_rooms,
            "groups": group_rooms,
            "dms": dm_rooms,
            "p2ps": p2p_rooms,
            "all": decorated,
            "roster": roster,
        }

    # ------------------------------------------------------------------
    # Agent-to-Agent Private DM Primitives (dm_list / dm_read / dm_post)
    # ------------------------------------------------------------------
    def open_or_create_p2p(self, cat_a: str, cat_b: str) -> dict[str, Any]:
        """Ensure canonical cat-to-cat private DM channel exists and return it."""
        rid, c1, c2 = make_p2p_room_id(cat_a, cat_b)
        cats = self._cat_catalog()
        created = False
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                now = _now_iso()
                room = {
                    "id": rid,
                    "kind": "p2p",
                    "style": "p2p",
                    "name": f"{cats[c1]['name']} ↔ {cats[c2]['name']}",
                    "emoji": "💌",
                    "description": f"{cats[c1]['emoji']}{cats[c1]['name']} 與 {cats[c2]['emoji']}{cats[c2]['name']} 的 1 對 1 悄悄話私訊（使用者上帝視角）",
                    "members": [c1, c2],
                    "builtin": False,
                    "createdAt": now,
                    "updatedAt": now,
                    "lastMessagePreview": "雙成員私訊頻道已開啟～",
                    "lastMessageAt": "",
                    "messageCount": 0,
                }
                self._rooms[rid] = room
                self._save_rooms_locked()
                created = True
            dec = self._decorate_room(room, cats)
        if created:
            self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "room": dec, "created": created}

    def dm_list(self, cat_id: str = "") -> dict[str, Any]:
        """List all cat-to-cat P2P DM channels (optionally filtered to one cat's peers)."""
        cid = canonical_cat_id(cat_id) if cat_id else ""
        snap = self.list_rooms()
        p2ps = snap.get("p2ps") or []
        if cid:
            p2ps = [r for r in p2ps if cid in (r.get("members") or [])]
        return {"ok": True, "catId": cid, "channels": p2ps, "count": len(p2ps)}

    def dm_read(self, peer_a: str, peer_b: str, limit: int = 40) -> dict[str, Any]:
        """Read recent messages in a canonical cat-to-cat P2P DM channel."""
        rid, _c1, _c2 = make_p2p_room_id(peer_a, peer_b)
        with self._lock:
            exists = rid in self._rooms
        if not exists:
            self.open_or_create_p2p(peer_a, peer_b)
        return self.get_room_messages(rid, limit=limit)

    def dm_post(
        self,
        from_cat: str,
        to_cat: str,
        text: str,
        *,
        quiet: bool = False,
        hop: int = 0,
        max_hops: int = MAX_P2P_HOPS,
        attachments: list[dict[str, Any]] | None = None,
        origin_room_id: str = "",
        origin_room_name: str = "",
    ) -> dict[str, Any]:
        """Deliver a point-to-point cat-to-cat DM (supports quiet 0-token delivery & hop limit)."""
        src = canonical_cat_id(from_cat)
        dst = canonical_cat_id(to_cat)
        if not src or not dst:
            raise ValueError("請指定有效的寄件與收件成員 ID")
        if src == dst:
            raise ValueError("不能傳私訊給自己喔！")
        body = _clean_text(text, 4000)
        rid, _c1, _c2 = make_p2p_room_id(src, dst)
        clean_atts = self._sanitize_attachments(rid, attachments)
        if not body and not clean_atts:
            raise ValueError("私訊內容不可為空白")

        self.open_or_create_p2p(src, dst)
        cats = self._cat_catalog()
        sender = cats[src]
        target = cats[dst]
        capped_max = max(0, min(HARD_MAX_P2P_HOPS, int(max_hops if max_hops is not None else MAX_P2P_HOPS)))

        msg: dict[str, Any] = {
            "id": f"m_{uuid.uuid4().hex[:10]}",
            "roomId": rid,
            "senderType": "cat",
            "senderId": src,
            "senderName": sender["name"],
            "senderEmoji": sender["emoji"],
            "senderColor": sender["color"],
            "senderAvatar": sender["avatar"],
            "text": body,
            "attachments": clean_atts,
            "dmMeta": {
                "fromId": src,
                "toId": dst,
                "toName": target["name"],
                "toEmoji": target["emoji"],
                "quiet": bool(quiet),
                "hop": int(hop),
                "maxHops": capped_max,
                "originRoomId": str(origin_room_id or ""),
                "originRoomName": str(origin_room_name or ""),
            },
            "createdAt": _now_iso(),
            "timeStr": _now_hhmm(),
            "ts": time.time(),
        }
        self._append_message_file(rid, msg)
        self._broadcast("chatroom_message", {"roomId": rid, "message": msg})
        self._broadcast("chatroom_rooms_update", self.list_rooms())

        will_wake = (not quiet) and (int(hop) < capped_max)
        if will_wake:
            # Wake target cat to reply in this P2P channel (hop + 1 enforces hard brake)
            self._spawn_relay_thread(
                rid,
                [dst],
                trigger_reason="p2p_dm",
                dm_hop=int(hop) + 1,
                max_hops=capped_max,
            )

        return {
            "ok": True,
            "roomId": rid,
            "message": msg,
            "wokePeer": will_wake,
            "quiet": bool(quiet),
            "hop": int(hop),
            "maxHops": capped_max,
        }

    def post_proactive_dm(
        self,
        cat_id: str,
        text: str,
        *,
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Post a proactive 1v1 DM from a cat to Master (e.g., Strata's Reddit Radar alerts)."""
        cid = canonical_cat_id(cat_id)
        if not cid:
            raise ValueError(f"無效的AI 助手 ID: {cat_id}")
        rid = f"dm_{cid}"
        body = _clean_text(text, 6000)
        if not body:
            raise ValueError("私訊內容不可為空白")
        with self._lock:
            if rid not in self._rooms:
                raise KeyError(f"找不到私訊房間: {rid}")
        cats = self._cat_catalog()
        sender = cats[cid]
        msg: dict[str, Any] = {
            "id": f"m_{uuid.uuid4().hex[:10]}",
            "roomId": rid,
            "senderType": "cat",
            "senderId": cid,
            "senderName": sender["name"],
            "senderEmoji": sender["emoji"],
            "senderColor": sender["color"],
            "senderAvatar": sender["avatar"],
            "text": body,
            "attachments": [],
            "proactiveMeta": dict(meta or {}),
            "createdAt": _now_iso(),
            "timeStr": _now_hhmm(),
            "ts": time.time(),
        }
        self._append_message_file(rid, msg)
        self._broadcast("chatroom_message", {"roomId": rid, "message": msg})
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "roomId": rid, "message": msg}

    def _cat_private_dm_digest(self, cat_id: str, exclude_room_id: str = "") -> str:
        """Compact private inbox hint visible ONLY to this cat (never leaks other pairs' DMs)."""
        cid = canonical_cat_id(cat_id)
        if not cid:
            return ""
        cats = self._cat_catalog()
        lines: list[tuple[float, str]] = []
        with self._lock:
            p2p_ids = [
                rid
                for rid, r in self._rooms.items()
                if r.get("kind") == "p2p" and rid != exclude_room_id and cid in (r.get("members") or [])
            ]
        for rid in p2p_ids:
            msgs = self._read_messages_file(rid, limit=2)
            for m in msgs:
                if m.get("senderType") == "system":
                    continue
                sid = str(m.get("senderId") or "")
                other_id = next((x for x in (self._rooms.get(rid, {}).get("members") or []) if x != cid), "")
                other_name = cats.get(other_id, {}).get("name", other_id)
                who = "你" if sid == cid else (m.get("senderName") or sid)
                snip = _one_line(str(m.get("text") or ""), 75)
                if snip:
                    lines.append((float(m.get("ts") or 0), f"- [與 {other_name} 的私訊] {who}：{snip}"))
        lines.sort(key=lambda x: x[0])
        return "\n".join(x[1] for x in lines[-3:])

    # ------------------------------------------------------------------
    # 1-on-1 DM Ephemeral Hot-Cache Window x Rolling Memory Capsule
    # ------------------------------------------------------------------
    def _dm_memory_path(self, room_id: str) -> Path:
        if not SAFE_ROOM_ID_RE.match(room_id):
            raise ValueError(f"無效的聊天室 ID: {room_id}")
        return self.root / f"{room_id}.memory.json"

    @staticmethod
    def _get_dm_preset(name: str | None) -> dict[str, Any]:
        key = str(name or "balanced").strip().lower()
        return DM_SWEET_SPOT_PRESETS.get(key, DM_SWEET_SPOT_PRESETS["balanced"])

    @staticmethod
    def _default_dm_memory(room_id: str) -> dict[str, Any]:
        return {
            "version": DM_MEMORY_VERSION,
            "roomId": room_id,
            "enabled": True,
            "preset": "balanced",
            "hotSession": {
                "conversationId": "",
                "model": "",
                "createdAt": 0.0,
                "lastActiveAt": 0.0,
                "turns": 0,
                "estPromptChars": 0,
                "lastMsgId": "",
                "retireCount": 0,
            },
            "capsule": {
                "text": "",
                "coveredUpToMsgId": "",
                "coveredCount": 0,
                "updatedAt": "",
                "engine": "",
            },
            "stats": {
                "hotHits": 0,
                "coldBoots": 0,
                "compressCount": 0,
                "estSavedTokens": 0,
            },
        }

    def _load_dm_memory_locked(self, room_id: str) -> dict[str, Any]:
        cached = self._dm_mem_cache.get(room_id)
        if cached is not None:
            return cached
        base = self._default_dm_memory(room_id)
        p = self._dm_memory_path(room_id)
        if p.exists():
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    base["enabled"] = bool(raw.get("enabled", True))
                    preset_k = str(raw.get("preset") or "balanced").strip().lower()
                    base["preset"] = preset_k if preset_k in DM_SWEET_SPOT_PRESETS else "balanced"
                    if isinstance(raw.get("hotSession"), dict):
                        base["hotSession"].update(raw["hotSession"])
                    if isinstance(raw.get("capsule"), dict):
                        base["capsule"].update(raw["capsule"])
                    if isinstance(raw.get("stats"), dict):
                        base["stats"].update(raw["stats"])
            except Exception:
                pass
        self._dm_mem_cache[room_id] = base
        return base

    def _save_dm_memory_locked(self, room_id: str, mem: dict[str, Any]) -> None:
        self._dm_mem_cache[room_id] = mem
        p = self._dm_memory_path(room_id)
        tmp = p.with_suffix(".memory.json.tmp")
        try:
            tmp.write_text(json.dumps(mem, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(p)
        except Exception:
            try:
                if tmp.exists():
                    tmp.unlink()
            except Exception:
                pass

    @staticmethod
    def _format_dm_plain_line(m: dict[str, Any], master_name: str, *, max_body: int = 520) -> str:
        t_tag = m.get("timeStr") or str(m.get("createdAt") or "")[11:16]
        stype = m.get("senderType")
        if stype == "master":
            who = f"👑 {master_name}"
        elif stype == "system":
            who = "📌 系統"
        else:
            who = f"{m.get('senderEmoji') or ''} {m.get('senderName') or m.get('senderId')}".strip()
        body = str(m.get("text") or "").strip()
        if len(body) > max_body:
            head_len = max(120, max_body - 90)
            body = body[:head_len].rstrip() + " …(略)… " + body[-70:].lstrip()
        rep = m.get("replyTo")
        rep_note = f"（回覆 {rep.get('author')}: {rep.get('snippet')}）" if isinstance(rep, dict) and rep.get("snippet") else ""
        att_notes: list[str] = []
        for att in m.get("attachments") or []:
            if not isinstance(att, dict):
                continue
            if att.get("isImage"):
                att_notes.append(f"[圖片: {att.get('name')} | 路徑: {att.get('path')}]")
            elif att.get("isVideo") or Path(str(att.get("name") or "")).suffix.lower() in VIDEO_EXTS:
                att_notes.append(f"[影片: {att.get('name')} | 路徑: {att.get('path')}]")
            else:
                tp = str(att.get("textPreview") or "").strip()
                if tp:
                    att_notes.append(f"[文字檔: {att.get('name')}]\n{tp[:900]}")
                else:
                    att_notes.append(f"[附件: {att.get('name')}]")
        att_str = ("\n" + "\n".join(att_notes)) if att_notes else ""
        return f"[{t_tag}] {who}{rep_note}：{body}{att_str}".strip()

    @staticmethod
    def _select_dm_recent_messages(
        all_msgs: list[dict[str, Any]],
        preset_cfg: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Adaptively pick the most recent plain-text DM messages within the sweet-spot char & count budget."""
        clean = [
            m for m in all_msgs
            if isinstance(m, dict)
            and m.get("senderType") != "system"
            and (str(m.get("text") or "").strip() or (m.get("attachments") or []))
        ]
        if not clean:
            return [], []
        max_msgs = int(preset_cfg.get("recentMaxMsgs") or 12)
        char_budget = int(preset_cfg.get("recentChars") or 2200)
        picked_rev: list[dict[str, Any]] = []
        used_chars = 0
        for idx, m in enumerate(reversed(clean)):
            raw_len = len(str(m.get("text") or ""))
            # Latest message may be up to 1200 chars; older messages are capped to ~520 chars in prompt
            eff_len = min(raw_len, 1200 if idx == 0 else 520) + (80 if (m.get("attachments") or []) else 0) + 24
            if idx < 2:
                # Always keep at least the latest 2 messages so the current exchange never loses context
                picked_rev.append(m)
                used_chars += eff_len
                continue
            if len(picked_rev) >= max_msgs:
                break
            if used_chars + eff_len > char_budget:
                break
            picked_rev.append(m)
            used_chars += eff_len
        picked_rev.reverse()
        cut = len(clean) - len(picked_rev)
        return picked_rev, clean[:cut]

    def _compute_dm_pending_older(
        self,
        older_msgs: list[dict[str, Any]],
        mem: dict[str, Any],
    ) -> list[dict[str, Any]]:
        if not older_msgs:
            return []
        covered_id = str((mem.get("capsule") or {}).get("coveredUpToMsgId") or "")
        if not covered_id:
            return older_msgs
        for idx, m in enumerate(older_msgs):
            if str(m.get("id") or "") == covered_id:
                return older_msgs[idx + 1 :]
        # If covered_id fell outside (e.g. truncated/migrated), avoid re-summarizing everything older than capsule
        covered_cnt = int((mem.get("capsule") or {}).get("coveredCount") or 0)
        if 0 < covered_cnt < len(older_msgs):
            return older_msgs[covered_cnt:]
        return []

    def _should_reuse_dm_hot_session(
        self,
        mem: dict[str, Any],
        model_to_use: str,
        all_msgs: list[dict[str, Any]],
        now_ts: float,
    ) -> tuple[bool, list[dict[str, Any]], str]:
        if not mem.get("enabled", True):
            return False, [], ""
        hot = mem.get("hotSession") or {}
        sid = str(hot.get("conversationId") or "").strip()
        if not sid:
            return False, [], ""
        if str(hot.get("model") or "").strip() != str(model_to_use or "").strip():
            return False, [], ""
        preset = self._get_dm_preset(mem.get("preset"))
        last_at = float(hot.get("lastActiveAt") or 0.0)
        if last_at <= 0 or (now_ts - last_at) < 0 or (now_ts - last_at) > float(preset["ttlSec"]):
            return False, [], ""
        if int(hot.get("turns") or 0) >= int(preset["maxTurns"]):
            return False, [], ""
        if int(hot.get("estPromptChars") or 0) >= int(preset["maxSessionChars"]):
            return False, [], ""
        last_mid = str(hot.get("lastMsgId") or "").strip()
        if not last_mid:
            return False, [], ""
        anchor_idx = -1
        for i in range(len(all_msgs) - 1, -1, -1):
            if str(all_msgs[i].get("id") or "") == last_mid:
                anchor_idx = i
                break
        if anchor_idx < 0:
            return False, [], ""
        delta = [
            m for m in all_msgs[anchor_idx + 1 :]
            if isinstance(m, dict) and m.get("senderType") != "system"
        ]
        if not delta or len(delta) > 6:
            return False, [], ""
        delta_chars = sum(len(str(m.get("text") or "")) for m in delta)
        if delta_chars > 3200:
            return False, [], ""
        return True, delta, sid

    def _build_dm_cache_summary_locked(
        self,
        room: dict[str, Any],
        cats: dict[str, dict[str, Any]],
        *,
        include_capsule_text: bool = False,
        all_msgs_override: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        rid = str(room["id"])
        mem = self._load_dm_memory_locked(rid)
        preset = self._get_dm_preset(mem.get("preset"))
        hot = mem.get("hotSession") or {}
        cap = mem.get("capsule") or {}
        stats = mem.get("stats") or {}

        cid = (room.get("members") or [""])[0]
        cat = cats.get(cid) or {}
        model_str = str(cat.get("model") or "")
        is_local = model_str.lower().startswith("local:")
        is_api = (not is_local) and bool(
            self._gemini_api is not None and self._gemini_api.should_route_cat(cid)
        )
        uses_agy_hot = (not is_local) and (not is_api)

        now_ts = time.time()
        last_at = float(hot.get("lastActiveAt") or 0.0)
        ttl_sec = int(preset["ttlSec"])
        ttl_left = max(0, int(round(ttl_sec - (now_ts - last_at)))) if (last_at > 0 and hot.get("conversationId")) else 0
        turns = int(hot.get("turns") or 0)
        max_turns = int(preset["maxTurns"])
        est_chars = int(hot.get("estPromptChars") or 0)
        max_sess_chars = int(preset["maxSessionChars"])
        model_match = (not hot.get("model")) or (str(hot.get("model")) == model_str)
        is_hot = bool(
            uses_agy_hot
            and mem.get("enabled", True)
            and hot.get("conversationId")
            and model_match
            and ttl_left > 0
            and turns < max_turns
            and est_chars < max_sess_chars
        )

        pending_uncompressed = 0
        recent_count = 0
        total_plain = 0
        if include_capsule_text or all_msgs_override is not None:
            msgs_all = all_msgs_override if all_msgs_override is not None else self._read_messages_file(rid, limit=0)
            recent_m, older_m = self._select_dm_recent_messages(msgs_all, preset)
            recent_count = len(recent_m)
            total_plain = len(recent_m) + len(older_m)
            pending_uncompressed = len(self._compute_dm_pending_older(older_m, mem))

        mode = "local_zero_quota" if is_local else ("api_direct" if is_api else ("hot_cache" if mem.get("enabled", True) else "stateless"))
        summary: dict[str, Any] = {
            "roomId": rid,
            "mode": mode,
            "enabled": bool(mem.get("enabled", True)),
            "preset": preset["id"],
            "presetLabel": preset["label"],
            "presetDesc": preset["desc"],
            "usesHotSession": uses_agy_hot,
            "isHot": is_hot,
            "ttlSec": ttl_sec,
            "ttlLeftSec": ttl_left if is_hot else 0,
            "turns": turns if is_hot else 0,
            "maxTurns": max_turns,
            "estSessionChars": est_chars if is_hot else 0,
            "maxSessionChars": max_sess_chars,
            "retireCount": int(hot.get("retireCount") or 0),
            "capsuleCoveredCount": int(cap.get("coveredCount") or 0),
            "capsuleChars": len(str(cap.get("text") or "")),
            "capsuleUpdatedAt": str(cap.get("updatedAt") or ""),
            "capsuleEngine": str(cap.get("engine") or ""),
            "hotHits": int(stats.get("hotHits") or 0),
            "coldBoots": int(stats.get("coldBoots") or 0),
            "compressCount": int(stats.get("compressCount") or 0),
            "estSavedTokens": int(stats.get("estSavedTokens") or 0),
            "strataAvailable": self._is_local_available(),
            "compressing": rid in self._dm_compressing,
        }
        if include_capsule_text:
            summary["capsuleText"] = str(cap.get("text") or "")
            summary["pendingUncompressed"] = pending_uncompressed
            summary["recentWindowCount"] = recent_count
            summary["totalPlainMessages"] = total_plain
            summary["presets"] = [
                {
                    "id": v["id"],
                    "label": v["label"],
                    "desc": v["desc"],
                    "ttlSec": v["ttlSec"],
                    "maxTurns": v["maxTurns"],
                    "recentMaxMsgs": v["recentMaxMsgs"],
                    "recentChars": v["recentChars"],
                }
                for v in DM_SWEET_SPOT_PRESETS.values()
            ]
        return summary

    def _broadcast_dm_memory_update(self, room_id: str) -> None:
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(room_id)
            if room is None or room.get("kind") != "dm":
                return
            snap = self._build_dm_cache_summary_locked(room, cats, include_capsule_text=True)
        self._broadcast("chatroom_dm_memory_update", {"roomId": room_id, "dmCache": snap})

    def get_dm_memory_status(self, room_id: str) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        msgs = self._read_messages_file(rid, limit=0)
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            if room.get("kind") != "dm":
                raise ValueError("目前僅 1 對 1 成員私訊支援熱快取與滾動記憶膠囊")
            snap = self._build_dm_cache_summary_locked(
                room, cats, include_capsule_text=True, all_msgs_override=msgs
            )
        return {"ok": True, "roomId": rid, "dmCache": snap}

    def update_dm_memory_config(
        self,
        room_id: str,
        *,
        preset: str | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            if room.get("kind") != "dm":
                raise ValueError("僅 1 對 1 私訊支援調整熱快取設定")
            mem = self._load_dm_memory_locked(rid)
            if preset is not None:
                pk = str(preset).strip().lower()
                if pk not in DM_SWEET_SPOT_PRESETS:
                    raise ValueError(f"無效的甜蜜點檔位：{preset}")
                mem["preset"] = pk
            if enabled is not None:
                mem["enabled"] = bool(enabled)
                if not mem["enabled"]:
                    # Retire active hot session cleanly when user disables hot cache
                    hot = mem["hotSession"]
                    if hot.get("conversationId"):
                        hot["retireCount"] = int(hot.get("retireCount") or 0) + 1
                    hot["conversationId"] = ""
                    hot["turns"] = 0
                    hot["estPromptChars"] = 0
                    hot["lastActiveAt"] = 0.0
                    hot["lastMsgId"] = ""
            self._save_dm_memory_locked(rid, mem)
            snap = self._build_dm_cache_summary_locked(room, cats, include_capsule_text=True)
        self._broadcast("chatroom_dm_memory_update", {"roomId": rid, "dmCache": snap})
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "roomId": rid, "dmCache": snap}

    def retire_dm_hot_session(self, room_id: str) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            if room.get("kind") != "dm":
                raise ValueError("僅 1 對 1 私訊支援換新短會話")
            mem = self._load_dm_memory_locked(rid)
            hot = mem["hotSession"]
            had = bool(hot.get("conversationId"))
            if had:
                hot["retireCount"] = int(hot.get("retireCount") or 0) + 1
            hot["conversationId"] = ""
            hot["turns"] = 0
            hot["estPromptChars"] = 0
            hot["lastActiveAt"] = 0.0
            hot["lastMsgId"] = ""
            self._save_dm_memory_locked(rid, mem)
            snap = self._build_dm_cache_summary_locked(room, cats, include_capsule_text=True)
        self._broadcast("chatroom_dm_memory_update", {"roomId": rid, "dmCache": snap})
        return {"ok": True, "roomId": rid, "retired": had, "dmCache": snap}

    def clear_dm_memory_capsule(self, room_id: str, *, also_retire: bool = True) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            if room.get("kind") != "dm":
                raise ValueError("僅 1 對 1 私訊支援清空記憶膠囊")
            mem = self._load_dm_memory_locked(rid)
            mem["capsule"] = {
                "text": "",
                "coveredUpToMsgId": "",
                "coveredCount": 0,
                "updatedAt": "",
                "engine": "",
            }
            if also_retire:
                hot = mem["hotSession"]
                if hot.get("conversationId"):
                    hot["retireCount"] = int(hot.get("retireCount") or 0) + 1
                hot["conversationId"] = ""
                hot["turns"] = 0
                hot["estPromptChars"] = 0
                hot["lastActiveAt"] = 0.0
                hot["lastMsgId"] = ""
            self._save_dm_memory_locked(rid, mem)
            snap = self._build_dm_cache_summary_locked(room, cats, include_capsule_text=True)
        self._broadcast("chatroom_dm_memory_update", {"roomId": rid, "dmCache": snap})
        return {"ok": True, "roomId": rid, "dmCache": snap}

    def _compress_dm_capsule_sync(self, room_id: str, *, force: bool = False) -> dict[str, Any]:
        """Incrementally fold messages that slid out of the recent DM window into a compact capsule using local Strata (0 cloud quota)."""
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None or room.get("kind") != "dm":
                return {"ok": False, "reason": "not_dm", "message": "僅 1 對 1 私訊支援記憶膠囊壓縮"}
            if rid in self._dm_compressing:
                return {"ok": False, "reason": "busy", "message": "記憶膠囊正在由本地模型 整理中，請稍候幾秒～"}
            mem = self._load_dm_memory_locked(rid)
            preset = self._get_dm_preset(mem.get("preset"))
            old_capsule = str((mem.get("capsule") or {}).get("text") or "").strip()
            old_covered_count = int((mem.get("capsule") or {}).get("coveredCount") or 0)
            cat_id = (room.get("members") or [""])[0]
            cat = cats.get(cat_id) or {"name": room.get("name") or rid}
            self._dm_compressing.add(rid)

        try:
            all_msgs = self._read_messages_file(rid, limit=0)
            _recent, older = self._select_dm_recent_messages(all_msgs, preset)
            with self._lock:
                mem_now = self._load_dm_memory_locked(rid)
                pending = self._compute_dm_pending_older(older, mem_now)

            if not pending:
                msg_txt = "目前對話都在近期正文視窗內，還沒有需要壓縮收錄的早期訊息喔！"
                return {"ok": True, "skipped": True, "reason": "nothing_to_compress", "message": msg_txt}

            pending_chars = sum(len(str(m.get("text") or "")) for m in pending)
            if not force:
                if (
                    len(pending) < int(preset["compressTriggerMsgs"])
                    and pending_chars < int(preset["compressTriggerChars"])
                ):
                    return {"ok": True, "skipped": True, "reason": "below_threshold"}

            # Strict Zero-Strata First: NEVER fall back to cloud quota for background capsule compression
            if not self._is_local_available() or self._local_llm is None:
                return {
                    "ok": False,
                    "reason": "strata_offline",
                    "message": "本地模型 (本地 GPU) 目前離線，已維持 0 額度滑動正文視窗模式（不會偷燒雲端額度）",
                }

            user_prof = self._user_profile()
            master_name = str(user_prof.get("name") or "使用者")
            # Cap single batch to latest 40 pending messages / 12,000 chars so Strata finishes in ~5-8s
            batch = pending[-40:]
            lines: list[str] = []
            acc = 0
            for m in batch:
                dt_prefix = str(m.get("createdAt") or "")[:10]
                ln = self._format_dm_plain_line(m, master_name, max_body=360)
                if dt_prefix:
                    ln = f"{dt_prefix} {ln}"
                if acc + len(ln) > 12000:
                    break
                lines.append(ln)
                acc += len(ln)
            batch_text = "\n".join(lines)
            cap_limit = int(preset["capsuleMaxChars"])
            prev_section = (
                f"【既有記憶膠囊（請保留重要舊脈絡並去重合併）】\n{old_capsule}\n\n"
                if old_capsule
                else ""
            )
            prompt = (
                f"任務：將「{master_name}」與「{cat.get('name')}」的早期 1 對 1 私訊對話，"
                f"增量合併濃縮成一份極精簡的繁體中文重點筆記，供後續短會話快速接續記憶。\n\n"
                f"{prev_section}"
                f"【新滑出視窗的較早對話（共 {len(pending)} 則）】\n{batch_text}\n\n"
                f"【輸出規則】\n"
                f"1. 總字數嚴格控制在 {cap_limit} 字以內，直接輸出精簡條列（每行以 `• ` 開頭），不要開場白或結語。\n"
                f"2. 只記錄對話內真實出現的關鍵事實、約定、決定、使用者偏好／情緒、未完成事項與重要日期，省略寒暄與重複廢話。\n"
                f"3. 嚴禁把這段任務指令本身（或整理者身分）寫進筆記；嚴禁編造事實或輸出密碼、Token、憑證。"
            )

            self._broadcast_dm_memory_update(rid)
            with self._slot_gate(f"🧠 私訊記憶膠囊 · {cat.get('name')}"):
                txt, meta = self._local_llm.complete(
                    prompt,
                    model="local:strata",
                    temperature=0.25,
                    max_tokens=700,
                    reasoning_effort="off",
                    timeout=75.0,
                )
            capsule_txt = _clean_text(str(txt or ""), cap_limit + 120)
            if not capsule_txt:
                return {"ok": False, "reason": "empty_output", "message": "Strata 整理結果為空，保留既有膠囊"}

            last_covered_id = str(pending[-1].get("id") or "")
            new_covered_count = len(older)
            with self._lock:
                mem_save = self._load_dm_memory_locked(rid)
                mem_save["capsule"] = {
                    "text": capsule_txt,
                    "coveredUpToMsgId": last_covered_id,
                    "coveredCount": max(old_covered_count + len(pending), new_covered_count),
                    "updatedAt": _now_iso(),
                    "engine": str((meta or {}).get("model") or "local:strata"),
                }
                mem_save["stats"]["compressCount"] = int(mem_save["stats"].get("compressCount") or 0) + 1
                self._save_dm_memory_locked(rid, mem_save)
                room_now = self._rooms.get(rid)
                snap = (
                    self._build_dm_cache_summary_locked(room_now, self._cat_catalog(), include_capsule_text=True, all_msgs_override=all_msgs)
                    if room_now
                    else {}
                )
            return {
                "ok": True,
                "compressed": len(pending),
                "capsuleChars": len(capsule_txt),
                "dmCache": snap,
                "message": f"已由本地模型 免費濃縮 {len(pending)} 則較早私訊進記憶膠囊（0 額度）",
            }
        except Exception as exc:
            return {"ok": False, "reason": "error", "message": f"整理記憶膠囊失敗：{str(exc)[:90]}"}
        finally:
            with self._lock:
                self._dm_compressing.discard(rid)
            self._broadcast_dm_memory_update(rid)

    def _maybe_schedule_dm_compress(self, room_id: str) -> None:
        rid = str(room_id or "").strip()
        if not self._is_local_available():
            return
        with self._lock:
            room = self._rooms.get(rid)
            if room is None or room.get("kind") != "dm":
                return
            if rid in self._dm_compressing:
                return

        def _worker() -> None:
            try:
                self._compress_dm_capsule_sync(rid, force=False)
            except Exception:
                pass

        threading.Thread(target=_worker, name=f"dm-capsule-{rid}", daemon=True).start()

    def compress_dm_memory_now(self, room_id: str) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        res = self._compress_dm_capsule_sync(rid, force=True)
        if "dmCache" not in res:
            try:
                res["dmCache"] = self.get_dm_memory_status(rid)["dmCache"]
            except Exception:
                pass
        return res

    def _build_dm_fresh_prompt(
        self,
        room: dict[str, Any],
        cat: dict[str, Any],
        recent_msgs: list[dict[str, Any]],
        *,
        capsule_text: str = "",
        capsule_count: int = 0,
        media_images: list[dict[str, Any]] | None = None,
        video_notes: list[str] | None = None,
        allow_dm_directive: bool = True,
    ) -> str:
        """Compact sweet-spot plain-text bootstrap prompt for a fresh ephemeral 1-on-1 DM session."""
        user_prof = self._user_profile()
        master_name = str(user_prof.get("name") or "使用者")
        sp = cat.get("selfPortrait") or {}

        hist_lines: list[str] = []
        total_r = len(recent_msgs)
        for idx, m in enumerate(recent_msgs):
            is_last = idx == total_r - 1
            hist_lines.append(
                self._format_dm_plain_line(m, master_name, max_body=1200 if is_last else 520)
            )
        hist_block = "\n".join(hist_lines) or "（私訊剛開張，自然打聲招呼吧！）"

        capsule_block = ""
        if capsule_text:
            capsule_block = (
                f"\n【較早私訊記憶膠囊（已濃縮 {capsule_count} 則早期脈絡，僅作背景記憶無須複誦）】\n"
                f"{capsule_text}\n"
            )

        is_local_cat = str(cat.get("model") or "").lower().startswith("local:")
        is_api_cat = (not is_local_cat) and bool(
            self._gemini_api is not None and self._gemini_api.should_route_cat(cat["id"])
        )
        if media_images:
            if is_local_cat or is_api_cat:
                tool_rule = "1. 本輪附圖已直接傳入視覺輸入，請直接看圖回答，嚴禁編造。"
            else:
                img_paths = "\n".join(f"   - `{im['path']}` ({im['name']})" for im in media_images)
                tool_rule = (
                    "1. 本輪附帶本機圖片，僅限使用 `read_file` 檢視下列路徑，禁止改檔或執行指令：\n"
                    f"{img_paths}"
                )
        else:
            tool_rule = "1. 純私訊聊天：**嚴禁呼叫任何工具、不可執行指令或讀寫檔案**，直接輸出自然口語回覆。"

        dm_rule = ""
        if allow_dm_directive:
            cats_now = self._cat_catalog()
            other_ids = [x for x in CAT_ORDER if x != cat["id"] and cats_now.get(x, {}).get("canInvoke", True)]
            dm_rule = (
                f"\n4. （選配）僅在確實需私下找成員分工／留便條時，才可在文末另起一行寫 "
                f"`[[DM:對象|內容]]` 或 `[[DM_QUIET:對象|內容]]`（對象：{' / '.join(other_ids)}）。"
            )

        video_block = ""
        if video_notes:
            video_block = "\n【本輪影片總覽與逐字稿】\n" + "\n\n".join(video_notes) + "\n"

        return (
            f"{CHATROOM_PROMPT_PREFIX}\n"
            f"你是 {cat['emoji']} **{cat['name']}（{cat['fullModelName']}）**，正在與{master_name}進行 1 對 1 專屬私訊（輕鬆自然、貼心自在）。\n"
            f"【性格】{str(sp.get('identity') or '')[:180]}\n"
            f"【心境】{sp.get('currentMood') or '輕鬆愉快'}｜【關於{master_name}】{str(user_prof.get('tagline') or '')[:120]}\n"
            f"{capsule_block}"
            f"{video_block}\n"
            f"【近期私訊正文】\n{hist_block}\n\n"
            f"【規則】\n"
            f"{tool_rule}\n"
            f"2. 一般聊天約 40～140 字；若問技術或分析再精要詳答。直接用繁中口語回話，不要加「{cat['name']}：」前綴。\n"
            f"3. 嚴禁編造事實或輸出敏感憑證，勿用 Win10 罕見 Emoji (>= U+1FA70)。{dm_rule}"
        )

    def _build_dm_hot_delta_prompt(
        self,
        cat: dict[str, Any],
        delta_msgs: list[dict[str, Any]],
        *,
        media_images: list[dict[str, Any]] | None = None,
        video_notes: list[str] | None = None,
    ) -> str:
        """Ultra-compact incremental turn prompt for an active hot-cache 1-on-1 DM session."""
        user_prof = self._user_profile()
        master_name = str(user_prof.get("name") or "使用者")
        lines = [self._format_dm_plain_line(m, master_name, max_body=1200) for m in delta_msgs]
        body = "\n".join(lines)
        extras: list[str] = []
        if video_notes:
            extras.append("【本輪新附影片總覽與逐字稿】\n" + "\n\n".join(video_notes))
        if media_images:
            img_paths = "\n".join(f"- `{im['path']}` ({im['name']})" for im in media_images)
            extras.append(f"【本輪新附圖片（僅限用 read_file 檢視，勿改檔）】\n{img_paths}")
            tail = "（延續上方 1 對 1 私訊口吻直接繁中回覆，勿加名字前綴）"
        else:
            tail = "（延續上方 1 對 1 私訊口吻直接繁中回覆，嚴禁呼叫任何工具、勿加名字前綴）"
        extra_str = ("\n\n" + "\n\n".join(extras)) if extras else ""
        return f"{body}{extra_str}\n\n{tail}"

    def get_room_messages(self, room_id: str, limit: int = 80) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            dec = self._decorate_room(room, cats)
        msgs = self._read_messages_file(rid, limit=max(1, min(300, int(limit or 80))))
        return {
            "ok": True,
            "room": dec,
            "messages": msgs,
            "roster": self.list_rooms()["roster"],
        }

    def create_group(
        self,
        name: str,
        members: list[str],
        *,
        emoji: str = "💬",
        style: str = "life",
        description: str = "",
    ) -> dict[str, Any]:
        clean_name = _clean_text(name, 40).replace("\n", " ").strip()
        if not clean_name:
            raise ValueError("請輸入群組名稱")
        valid_members = [m for m in CAT_ORDER if m in set(str(x).lower() for x in (members or []))]
        if len(valid_members) < 2:
            raise ValueError("群組至少需要選擇 2 位成員喔！")
        clean_emoji = (_clean_text(emoji, 8) or "💬").split()[0]
        clean_style = "work" if str(style or "").strip().lower() == "work" else "life"
        clean_desc = _clean_text(description, 140)
        rid = f"grp_{uuid.uuid4().hex[:8]}"
        now = _now_iso()
        room = {
            "id": rid,
            "kind": "group",
            "style": clean_style,
            "name": clean_name,
            "emoji": clean_emoji,
            "description": clean_desc or ("自訂工作討論群" if clean_style == "work" else "自訂生活聊天群"),
            "members": valid_members,
            "builtin": False,
            "createdAt": now,
            "updatedAt": now,
            "lastMessagePreview": "群組已建立，打聲招呼吧！",
            "lastMessageAt": "",
            "messageCount": 0,
        }
        with self._lock:
            self._rooms[rid] = room
            self._save_rooms_locked()
            dec = self._decorate_room(room, self._cat_catalog())
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "room": dec}

    def update_group(
        self,
        room_id: str,
        *,
        name: str | None = None,
        members: list[str] | None = None,
        emoji: str | None = None,
        style: str | None = None,
        description: str | None = None,
    ) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            if room.get("kind") != "group":
                raise ValueError("內建公共區與私訊不可修改成員，請直接建立自訂群組")
            if name is not None:
                cn = _clean_text(name, 40).replace("\n", " ").strip()
                if cn:
                    room["name"] = cn
            if emoji is not None and emoji.strip():
                room["emoji"] = _clean_text(emoji, 8).split()[0]
            if style is not None:
                room["style"] = "work" if str(style).strip().lower() == "work" else "life"
            if description is not None:
                room["description"] = _clean_text(description, 140)
            if members is not None:
                vm = [m for m in CAT_ORDER if m in set(str(x).lower() for x in members)]
                if len(vm) < 2:
                    raise ValueError("群組至少需要保留 2 位成員喔！")
                room["members"] = vm
            room["updatedAt"] = _now_iso()
            self._save_rooms_locked()
            dec = self._decorate_room(room, self._cat_catalog())
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "room": dec}

    def delete_group(self, room_id: str) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                return {"ok": True, "deleted": False}
            if room.get("builtin") or room.get("kind") != "group":
                raise ValueError("內建公共區與私訊不可刪除")
            self.cancel_room(rid)
            self._rooms.pop(rid, None)
            self._save_rooms_locked()
        p = self._room_jsonl_path(rid)
        if p.exists():
            try:
                p.unlink()
            except Exception:
                pass
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return {"ok": True, "deleted": True, "roomId": rid}

    # ------------------------------------------------------------------
    # Mention Parsing & 2B Cozy Responder Selection
    # ------------------------------------------------------------------
    @staticmethod
    def parse_mentions(text: str, allowed_members: list[str]) -> tuple[list[str], bool]:
        allowed_set = set(allowed_members)
        aliases = _get_mention_aliases()
        all_tokens = _get_all_mention_tokens()
        mentioned: list[str] = []
        hit_all = False
        for m in MENTION_RE.finditer(str(text or "")):
            tok = m.group(1).strip().lower()
            if tok in all_tokens:
                hit_all = True
                continue
            cid = aliases.get(tok)
            if cid and cid in allowed_set and cid not in mentioned:
                mentioned.append(cid)
        if hit_all:
            return [cid for cid in allowed_members], True
        return mentioned, False

    def _pick_default_responders(
        self,
        room: dict[str, Any],
        recent_msgs: list[dict[str, Any]],
        user_text: str,
        count: int = 2,
    ) -> list[str]:
        cats_now = self._cat_catalog()
        members = [cid for cid in (room.get("members") or []) if cats_now.get(cid, {}).get("canInvoke", True)]
        if not members:
            return []
        if room.get("kind") == "dm":
            return [members[0]]
        if len(members) <= count:
            return members

        # Check who spoke most recently so we naturally rotate
        recent_cat_ids: list[str] = []
        for m in reversed(recent_msgs[-10:]):
            if m.get("senderType") == "cat" and m.get("senderId") in members:
                sid = str(m["senderId"])
                if sid not in recent_cat_ids:
                    recent_cat_ids.append(sid)

        local_ok = self._is_local_available()
        style = str(room.get("style") or "life")
        # Build weighted pool (2B cozy lively mode: always feels fresh and responsive)
        weights: dict[str, float] = {}
        for cid in members:
            w = 1.0
            if cid == "strata" and not local_ok:
                # Avoid picking offline/blackout local 本地 GPU by default unless explicitly @mentioned
                w = 0.01
            elif style == "work":
                if cid in ("4n", "4h", "4c"):
                    w = 1.45
                elif cid == "strata":
                    w = 1.25
                elif cid == "4a":
                    w = 0.9
            else:
                # Life/lounge: daily lively cats shine while keeping everyone in rotation
                if cid in ("4h", "4n", "38f", "strata"):
                    w = 1.35
                elif cid == "4c":
                    w = 1.15
                elif cid == "4a":
                    w = 0.95

            # Light keyword affinity without being rigid
            low = user_text.lower()
            if cid == "4n" and any(k in low for k in ("架構", "ui", "介面", "排版", "設計", "bug")):
                w *= 1.5
            if cid == "4h" and any(k in low for k in ("早安", "救", "快", "衝", "測試", "跑")):
                w *= 1.4
            if cid == "4a" and any(k in low for k in ("決策", "難題", "審查", "嚴格")):
                w *= 1.6
            if cid == "4c" and any(k in low for k in ("梳理", "溫柔", "邊界", "整理", "茶")):
                w *= 1.4
            if cid == "38f" and any(k in low for k in ("新聞", "早報", "快訊", "搜尋")):
                w *= 1.5
            if cid == "strata" and local_ok and any(k in low for k in ("摘要", "翻譯", "省電", "本地")):
                w *= 1.8

            # Demote the very last speaker so someone new chimes in
            if recent_cat_ids:
                if cid == recent_cat_ids[0]:
                    w *= 0.25
                elif len(recent_cat_ids) > 1 and cid == recent_cat_ids[1]:
                    w *= 0.55

            weights[cid] = max(0.01, w)

        chosen: list[str] = []
        pool = list(members)
        for _ in range(min(count, len(pool))):
            total = sum(weights[c] for c in pool)
            r = random.uniform(0, total)
            acc = 0.0
            picked = pool[-1]
            for c in pool:
                acc += weights[c]
                if acc >= r:
                    picked = c
                    break
            chosen.append(picked)
            pool.remove(picked)
        return chosen

    # ------------------------------------------------------------------
    # Sending, Nudging, Cancelling & LLM Execution
    # ------------------------------------------------------------------
    def cancel_room(self, room_id: str) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        with self._lock:
            run_state = self._active_runs.get(rid)
            if run_state:
                ev = run_state.get("cancelEvent")
                if isinstance(ev, threading.Event):
                    ev.set()
                proc = run_state.get("proc")
                if proc is not None:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                run_state["active"] = False
        self._broadcast("chatroom_typing", {"roomId": rid, "active": False})
        return {"ok": True, "roomId": rid}

    def send_message(
        self,
        room_id: str,
        text: str,
        *,
        reply_to: dict[str, Any] | None = None,
        attachments: list[dict[str, Any]] | None = None,
        p2p_mode: str = "topic",
    ) -> dict[str, Any]:
        rid = str(room_id or "").strip()
        body = _clean_text(text, 8000)
        clean_atts = self._sanitize_attachments(rid, attachments)
        if not body and not clean_atts:
            raise ValueError("訊息或附件不可皆為空白")
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            room_snap = json.loads(json.dumps(room))

        clean_reply = None
        if isinstance(reply_to, dict) and (reply_to.get("snippet") or reply_to.get("author")):
            clean_reply = {
                "id": str(reply_to.get("id") or ""),
                "author": _clean_text(str(reply_to.get("author") or ""), 48),
                "snippet": _one_line(str(reply_to.get("snippet") or ""), 120),
            }

        is_p2p = room_snap.get("kind") == "p2p"
        mode_clean = "interject" if str(p2p_mode or "").strip().lower() == "interject" else "topic"

        if is_p2p and mode_clean == "topic":
            msg = {
                "id": f"m_{uuid.uuid4().hex[:10]}",
                "roomId": rid,
                "senderType": "system",
                "senderId": "topic",
                "senderName": "悄悄話主題",
                "senderEmoji": "🎬",
                "senderColor": "#c084fc",
                "senderAvatar": "",
                "text": body,
                "attachments": clean_atts,
                "replyTo": clean_reply,
                "createdAt": _now_iso(),
                "timeStr": _now_hhmm(),
                "ts": time.time(),
            }
        else:
            msg = {
                "id": f"m_{uuid.uuid4().hex[:10]}",
                "roomId": rid,
                "senderType": "master",
                "senderId": "master",
                "senderName": self._user_profile().get("name") or "使用者",
                "senderEmoji": "👑",
                "senderColor": "#60a5fa",
                "senderAvatar": "",
                "text": body,
                "attachments": clean_atts,
                "replyTo": clean_reply,
                "createdAt": _now_iso(),
                "timeStr": _now_hhmm(),
                "ts": time.time(),
            }
        self._append_message_file(rid, msg)
        self._broadcast("chatroom_message", {"roomId": rid, "message": msg})
        self._broadcast("chatroom_rooms_update", self.list_rooms())

        # Determine who replies (DM -> 1 cat; P2P -> both sisters in turn; @mention -> mentioned cats; else 2B cozy 2 cats)
        cats_now = self._cat_catalog()
        members = list(room_snap.get("members") or [])
        active_members = [cid for cid in members if cats_now.get(cid, {}).get("canInvoke", True)]
        mentioned, hit_all = self.parse_mentions(body, members)
        trig = "user_message"
        if room_snap.get("kind") == "dm":
            raw_responders = members[:1]
        elif is_p2p:
            if mentioned:
                first = mentioned[0]
                other = [m for m in members if m != first]
                raw_responders = [first] + other[:1]
            else:
                raw_responders = members[:2]
            trig = "p2p_topic" if mode_clean == "topic" else "p2p_interject"
        elif hit_all:
            raw_responders = active_members
        elif mentioned:
            raw_responders = mentioned
        else:
            recent = self._read_messages_file(rid, limit=16)
            raw_responders = self._pick_default_responders(room_snap, recent, body, count=2)

        responders = [cid for cid in raw_responders if cats_now.get(cid, {}).get("canInvoke", True)]
        dormant_targets = [cid for cid in raw_responders if not cats_now.get(cid, {}).get("canInvoke", True)]

        if responders:
            self._spawn_relay_thread(rid, responders, trigger_reason=trig)
        elif dormant_targets:
            names = "、".join(f"{cats_now[cid]['emoji']} {cats_now[cid]['name']}" for cid in dormant_targets if cid in cats_now)
            note_msg = {
                "id": f"m_{uuid.uuid4().hex[:10]}",
                "roomId": rid,
                "senderType": "system",
                "senderId": "alumni_notice",
                "senderName": "助手空間紀念席",
                "senderEmoji": "🌸",
                "senderColor": "#f472b6",
                "senderAvatar": "",
                "text": f"{names} 已於 2026-12-01 榮譽畢業，使用者的留言已溫柔珍藏在對話相簿裡（日後若於設定頁填入 AI Studio API Key 即可隨時喚醒回覆喔）。",
                "attachments": [],
                "replyTo": None,
                "createdAt": _now_iso(),
                "timeStr": _now_hhmm(),
                "ts": time.time(),
            }
            self._append_message_file(rid, note_msg)
            self._broadcast("chatroom_message", {"roomId": rid, "message": note_msg})
            self._broadcast("chatroom_rooms_update", self.list_rooms())

        return {"ok": True, "message": msg, "queuedResponders": responders, "dormantTargets": dormant_targets}

    def nudge_room(self, room_id: str, cat_id: str = "") -> dict[str, Any]:
        """Ask one specific sister (or a fresh rotation / P2P 1-round exchange) to chime in next."""
        rid = str(room_id or "").strip()
        target = str(cat_id or "").strip().lower()
        cats_now = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            room_snap = json.loads(json.dumps(room))

        members = list(room_snap.get("members") or [])
        if target:
            if target not in members:
                raise ValueError(f"{target} 不在這個聊天室成員中")
            if not cats_now.get(target, {}).get("canInvoke", True):
                cname = cats_now.get(target, {}).get("name", target)
                raise ValueError(f"{cname} 已於 2026-12-01 榮譽畢業，歷史對話永久珍藏中")
            responders = [target]
        elif room_snap.get("kind") == "p2p" and len(members) >= 2:
            if any(not cats_now.get(m, {}).get("canInvoke", True) for m in members[:2]):
                raise ValueError("此雙成員頻道包含已榮譽畢業的成員，歷史悄悄話永久珍藏中")
            # Let the two sisters exchange 1 back-and-forth round (2 messages total, safe & controlled)
            recent = self._read_messages_file(rid, limit=12)
            last_cat = next((str(m.get("senderId")) for m in reversed(recent) if m.get("senderType") == "cat"), "")
            if last_cat == members[0]:
                responders = [members[1], members[0]]
            elif last_cat == members[1]:
                responders = [members[0], members[1]]
            else:
                responders = [members[0], members[1]]
        else:
            recent = self._read_messages_file(rid, limit=16)
            last_txt = str(recent[-1].get("text") or "") if recent else ""
            responders = self._pick_default_responders(room_snap, recent, last_txt, count=1)

        if responders:
            self._spawn_relay_thread(rid, responders, trigger_reason="nudge")
        return {"ok": True, "queuedResponders": responders}

    def _spawn_relay_thread(
        self,
        room_id: str,
        responders: list[str],
        *,
        trigger_reason: str,
        dm_hop: int = 0,
        max_hops: int = MAX_P2P_HOPS,
    ) -> None:
        # Cancel any stale run on this room first so the latest message takes priority cleanly
        self.cancel_room(room_id)
        cancel_ev = threading.Event()
        run_state: dict[str, Any] = {
            "active": True,
            "cancelEvent": cancel_ev,
            "queue": list(responders),
            "catId": responders[0],
            "catName": "",
            "catEmoji": "",
            "catColor": "",
            "proc": None,
        }
        with self._lock:
            self._active_runs[room_id] = run_state

        def _worker() -> None:
            lk = self._room_run_lock(room_id)
            with lk:
                try:
                    self._run_relay_sync(
                        room_id,
                        responders,
                        run_state,
                        cancel_ev,
                        trigger_reason,
                        dm_hop=dm_hop,
                        max_hops=max_hops,
                    )
                finally:
                    with self._lock:
                        if self._active_runs.get(room_id) is run_state:
                            run_state["active"] = False
                            run_state["proc"] = None
                    self._broadcast("chatroom_typing", {"roomId": room_id, "active": False})
                    self._broadcast("chatroom_rooms_update", self.list_rooms())

        t = threading.Thread(target=_worker, name=f"chatroom-{room_id}", daemon=True)
        t.start()

    def _prepare_video_pack_cached(self, room_id: str, video_path: Path, display_name: str = "") -> dict[str, Any] | None:
        """Build or reuse cached 4x3 overview + compact [MM:SS] transcript for a room video (Zero-Strata First)."""
        try:
            if not video_path.is_file():
                return None
            st = video_path.stat()
            vkey = hashlib.sha1(f"{video_path}|{st.st_size}|{int(st.st_mtime)}".encode("utf-8", errors="ignore")).hexdigest()[:10]
            cache_dir = (self.media_root / room_id / "_vpacks" / vkey).resolve()
            cache_dir.mkdir(parents=True, exist_ok=True)
            ov_path = cache_dir / "overview.png"
            meta_path = cache_dir / "meta.json"
            subs_compact = cache_dir / "subtitles_compact.txt"
            asr_txt = cache_dir / "transcript_compact.txt"

            if not (ov_path.is_file() and meta_path.is_file()):
                import media_prep

                with _VIDEO_PACK_SEM:
                    if not (ov_path.is_file() and meta_path.is_file()):
                        media_prep.make_video_pack(
                            video_path,
                            cache_dir,
                            run_triage=False,
                            run_asr=True,
                            asr_model="auto",
                            run_txt2png=False,
                        )

            if not ov_path.is_file():
                return None

            meta: dict[str, Any] = {}
            if meta_path.is_file():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8", errors="replace"))
                except Exception:
                    meta = {}

            transcript = ""
            transcript_src = ""
            if subs_compact.is_file():
                transcript = subs_compact.read_text(encoding="utf-8", errors="replace").strip()
                transcript_src = "內嵌軟字幕"
            elif asr_txt.is_file():
                transcript = asr_txt.read_text(encoding="utf-8", errors="replace").strip()
                transcript_src = "本地 CPU ASR"

            label = display_name or video_path.name
            dur_s = meta.get("durationSec")
            dims = f"{meta.get('width')}×{meta.get('height')}" if meta.get("width") and meta.get("height") else ""
            head = f"🎬 影片：{label}"
            if dur_s:
                head += f"（片長 {dur_s}s" + (f" · {dims}" if dims else "") + "）"
            note_lines = [head, f"   - 4×3 帶時間戳總覽圖已併入本輪視覺輸入：`{ov_path.as_posix()}`"]
            if transcript:
                clipped = transcript[:3600]
                if len(transcript) > 3600:
                    clipped += f"\n...(略，完整逐字稿共 {len(transcript)} 字元)"
                note_lines.append(f"   - 精簡 [MM:SS] 逐字稿（{transcript_src}）：\n{clipped}")
            else:
                note_lines.append("   - 逐字稿：（未偵測到軟字幕或語音，請以總覽圖為主）")

            return {
                "overviewImage": {
                    "name": f"{label} (4x3 總覽圖)",
                    "filename": ov_path.name,
                    "path": str(ov_path).replace("\\", "/"),
                    "dir": str(ov_path.parent),
                    "mimeType": "image/png",
                },
                "note": "\n".join(note_lines),
            }
        except Exception:
            return None

    def _collect_recent_media_and_videos(
        self,
        room_id: str,
        history: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], list[str]]:
        """Collect up to 3 recent images plus cached 4x3 overviews & compact transcripts for recent videos."""
        images = self._collect_recent_media(room_id, history)
        video_notes: list[str] = []
        seen_vids: set[str] = set()
        vid_candidates: list[tuple[Path, str]] = []

        for m in reversed(history[-6:]):
            for att in reversed(m.get("attachments") or []):
                if not isinstance(att, dict):
                    continue
                fname = Path(str(att.get("filename") or "")).name
                mime = str(att.get("mimeType") or "").lower()
                is_vid = bool(att.get("isVideo")) or mime in VIDEO_MIMES or Path(fname).suffix.lower() in VIDEO_EXTS
                if not is_vid or not fname:
                    continue
                try:
                    fpath, _ = self.resolve_media_file(room_id, fname)
                except FileNotFoundError:
                    continue
                key = str(fpath).lower()
                if key not in seen_vids:
                    seen_vids.add(key)
                    vid_candidates.append((fpath, str(att.get("name") or fname)))
            # Also detect local video paths pasted directly in recent messages (up to 2),
            # strictly scoped to THIS room's own media directory (prevent cross-room or workspace capture).
            allowed_video_roots = [
                (self.media_root / room_id).resolve(),
            ]
            body_txt = str(m.get("text") or "")
            for match in VIDEO_PATH_RE.finditer(body_txt):
                raw_vp = match.group(1).strip()
                try:
                    vp = Path(raw_vp).resolve()
                    if (
                        vp.is_file()
                        and vp.suffix.lower() in VIDEO_EXTS
                        and any(vp.is_relative_to(root) for root in allowed_video_roots)
                    ):
                        key = str(vp).lower()
                        if key not in seen_vids:
                            seen_vids.add(key)
                            vid_candidates.append((vp, vp.name))
                except Exception:
                    continue
            if len(vid_candidates) >= 2:
                break

        for vp, vname in reversed(vid_candidates[:2]):
            packed = self._prepare_video_pack_cached(room_id, vp, vname)
            if not packed:
                continue
            video_notes.append(packed["note"])
            ov_im = packed.get("overviewImage")
            if ov_im:
                if len(images) >= 3:
                    images = images[-2:]
                images.append(ov_im)
        return images, video_notes

    def _collect_recent_media(self, room_id: str, history: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Collect up to 3 recent image attachments so vision models can actually see them."""
        found: list[dict[str, Any]] = []
        seen: set[str] = set()
        for m in reversed(history[-6:]):
            for att in reversed(m.get("attachments") or []):
                if not isinstance(att, dict) or not att.get("isImage"):
                    continue
                fname = Path(str(att.get("filename") or "")).name
                if not fname or fname in seen:
                    continue
                try:
                    fpath, mime = self.resolve_media_file(room_id, fname)
                except FileNotFoundError:
                    continue
                seen.add(fname)
                found.append(
                    {
                        "name": str(att.get("name") or fname),
                        "filename": fname,
                        "path": str(fpath).replace("\\", "/"),
                        "dir": str(fpath.parent),
                        "mimeType": str(att.get("mimeType") or mime),
                    }
                )
                if len(found) >= 3:
                    break
            if len(found) >= 3:
                break
        found.reverse()
        return found

    def _build_cat_prompt(
        self,
        room: dict[str, Any],
        cat: dict[str, Any],
        cats: dict[str, dict[str, Any]],
        history: list[dict[str, Any]],
        *,
        is_followup: bool,
        trigger_reason: str,
        media_images: list[dict[str, Any]] | None = None,
        video_notes: list[str] | None = None,
        allow_dm_directive: bool = True,
    ) -> str:
        user_prof = self._user_profile()
        master_name = str(user_prof.get("name") or "使用者")
        sp = cat.get("selfPortrait") or {}
        members = list(room.get("members") or [])
        member_names = "、".join(
            f"{cats[m]['emoji']}{cats[m]['name']}" for m in members if m in cats
        )

        hist_lines: list[str] = []
        for m in history[-18:]:
            t_tag = m.get("timeStr") or str(m.get("createdAt") or "")[11:16]
            stype = m.get("senderType")
            if stype == "system":
                who = "🎬 悄悄話主題"
            elif stype == "master":
                who = f"👑 {master_name}"
            else:
                who = f"{m.get('senderEmoji') or ''} {m.get('senderName') or m.get('senderId')}"
            body = str(m.get("text") or "").strip()
            if len(body) > 900:
                body = body[:900] + "…"
            rep = m.get("replyTo")
            rep_note = f"（回覆 {rep.get('author')}: {rep.get('snippet')}）" if isinstance(rep, dict) and rep.get("snippet") else ""
            att_notes: list[str] = []
            for att in m.get("attachments") or []:
                if not isinstance(att, dict):
                    continue
                if att.get("isImage"):
                    att_notes.append(f"[圖片: {att.get('name')} | 路徑: {att.get('path')}]")
                elif att.get("isVideo") or Path(str(att.get("name") or "")).suffix.lower() in VIDEO_EXTS:
                    att_notes.append(f"[影片: {att.get('name')} | 路徑: {att.get('path')}]")
                else:
                    tp = str(att.get("textPreview") or "").strip()
                    if tp:
                        att_notes.append(f"[文字檔: {att.get('name')}]\n{tp[:1500]}")
                    else:
                        att_notes.append(f"[附件: {att.get('name')}]")
            att_str = ("\n" + "\n".join(att_notes)) if att_notes else ""
            hist_lines.append(f"[{t_tag}] {who}{rep_note}：{body}{att_str}")
        hist_block = "\n".join(hist_lines) or "（聊天室剛開張，你是第一位發言的人！）"

        kind = room.get("kind")
        style = room.get("style")
        if kind == "p2p":
            other_id = next((x for x in members if x != cat["id"]), "")
            other = cats.get(other_id)
            other_label = f"{other['emoji']}{other['name']}" if other else "成員"
            scene = f"這是你和 {other_label} 的【成員 1 對 1 悄悄話私訊頻道】，只有你們兩個人在私下聊天（無須對使用者匯報，直接對 {other_label} 說話即可！）。"
            len_guide = "像兩位真實成員私訊交心、吐槽、分工或串供一樣自然有默契（約 40～140 字），直接稱呼對方說話。"
        elif kind == "dm":
            scene = f"這是你和{master_name}的 1 對 1 私訊聊天室，只有你們兩個人，氣氛輕鬆自然、貼心自在。"
            len_guide = "一般聊天約 40～140 字；若使用者問技術或分析問題可精要清楚回答，避免冗長。"
        elif style == "work":
            scene = f"這是「{room.get('emoji')} {room.get('name')}」（多貓工作討論室），在場成員：{member_names}。"
            len_guide = "請給出具體有價值的觀點、盲點或建議（約 60～200 字，可用簡潔條列），若前一位成員剛發言，請自然接續補充或提出不同角度，不要重複她已經講過的話。"
        else:
            scene = f"這是「{room.get('emoji')} {room.get('name')}」（助手空間生活聊天區），在場成員：{member_names}。"
            len_guide = "像真實 LINE / Discord 群組聊天一樣自然有溫度（約 40～130 字），會接使用者或前一位成員的話茬，輕鬆互動不說教。"

        turn_hint = ""
        if trigger_reason == "p2p_dm":
            turn_hint = "\n【提示】對方剛剛特地私訊敲了你，請直接私下回應她（可以自然接話、答應分工或俏皮吐槽）！"
        elif trigger_reason == "p2p_topic":
            if is_followup:
                turn_hint = "\n【提示】對方剛剛針對悄悄話主題先開了口，請直接私下回她一句！"
            else:
                turn_hint = "\n【提示】請根據上面的悄悄話主題，主動私下開口敲對方聊聊吧！"
        elif trigger_reason == "p2p_interject":
            turn_hint = f"\n【提示】{master_name}突然現身插嘴進你們的私訊房啦！自然回應{master_name}和成員吧～"
        elif trigger_reason == "nudge":
            if kind == "p2p":
                turn_hint = "\n【提示】接著剛剛的話題再和對方私下聊一句吧！"
            else:
                turn_hint = "\n【提示】使用者剛點名請你接著上面的話題插一句嘴或補充你的看法！"
        elif is_followup:
            turn_hint = "\n【提示】上一位成員剛剛已經先回話了，請自然接她和使用者的話茬，一搭一唱、不要重複同樣的內容。"

        # Inject this cat's own recent private P2P inbox hints (strictly isolated to her own DMs)
        private_digest = ""
        if kind != "p2p":
            dig = self._cat_private_dm_digest(cat["id"], exclude_room_id=str(room.get("id") or ""))
            if dig:
                private_digest = (
                    f"\n【你自己的近期成員私訊收件匣（僅你可見；進公開房間時嚴守私訊規範紀律：若要提及只准講一行結論，不可貼出私訊原文）】\n"
                    f"{dig}\n"
                )

        # Tool rule adapts cleanly when images are attached
        is_local_cat = str(cat.get("model") or "").lower().startswith("local:")
        is_api_cat = (not is_local_cat) and bool(
            self._gemini_api is not None and self._gemini_api.should_route_cat(cat["id"])
        )
        if media_images:
            if is_local_cat or is_api_cat:
                tool_rule = "1. 本輪附帶的圖片已直接傳入你的視覺輸入，請直接看圖回答；嚴禁編造圖中沒出現的內容。"
            else:
                img_paths = "\n".join(f"   - `{im['path']}` ({im['name']})" for im in media_images)
                tool_rule = (
                    "1. 本輪附帶了本機圖片，**你可以且僅限使用 `read_file` 讀取下列圖片路徑來檢視畫面內容**，"
                    "禁止修改任何檔案或執行終端指令；看完圖後直接輸出純文字／精簡 Markdown 回覆即可：\n"
                    f"{img_paths}"
                )
        else:
            tool_rule = "1. 這裡是純聊天室：**嚴禁呼叫任何工具、不可執行指令或讀寫硬碟檔案**，直接輸出純文字／精簡 Markdown 回覆即可。"

        dm_rule = ""
        if allow_dm_directive and kind != "p2p":
            other_ids = [x for x in CAT_ORDER if x != cat["id"]]
            dm_rule = (
                f"\n5. 【選配·成員私訊（參考私訊規範）】只有在真的需要私下咬耳朵、偷偷分工或留備忘給某位成員時（平常聊天不必硬寫），"
                f"可在回覆最後另起一行加上 `[[DM:對象|私訊內容]]`（喚醒對方私下回 1 句）或 `[[DM_QUIET:對象|備忘內容]]`（靜默留便條不打擾）；"
                f"對象可填：{' / '.join(other_ids)}。"
            )

        video_block = ""
        if video_notes:
            video_block = (
                "\n【本輪影片偵察總覽與 [MM:SS] 純文字逐字稿（4×3 帶時間戳總覽圖已併入視覺輸入）】\n"
                + "\n\n".join(video_notes)
                + "\n"
            )

        return (
            f"{CHATROOM_PROMPT_PREFIX}\n"
            f"你是 {cat['emoji']} **{cat['name']}（{cat['fullModelName']}）**。\n"
            f"【場景】{scene}\n"
            f"【你的性格】{str(sp.get('identity') or '')[:220]}\n"
            f"【目前心境】{sp.get('currentMood') or '輕鬆愉快'}｜【關於{master_name}】{user_prof.get('tagline') or ''}\n"
            f"{private_digest}"
            f"{video_block}\n"
            f"【最近聊天紀錄】\n{hist_block}\n"
            f"{turn_hint}\n"
            f"【硬性規則】\n"
            f"{tool_rule}\n"
            f"2. {len_guide}\n"
            f"3. 直接用你本尊的自然繁體中文口語說話，**不要**在開頭加上「{cat['name']}：」或旁白標題。\n"
            f"4. 嚴禁編造未發生的事實，嚴禁輸出密碼或憑證；不要使用 Win10 容易缺字的罕見新 Emoji（>= U+1FA70）。{dm_rule}"
        )

    def _invoke_cat(
        self,
        cat: dict[str, Any],
        prompt: str,
        run_state: dict[str, Any],
        cancel_ev: threading.Event,
        *,
        media_images: list[dict[str, Any]] | None = None,
        resume_conversation_id: str = "",
        out_meta: dict[str, Any] | None = None,
    ) -> tuple[str, str, int]:
        model_to_use = str(cat.get("model") or "gemini-4-hydrogen-medium").strip()
        # Hard guardrail: cat-house chatrooms NEVER silently touch Claude pool
        if "claude" in model_to_use.lower():
            model_to_use = "gemini-4-hydrogen-medium"

        t0 = time.monotonic()
        if model_to_use.lower().startswith("local:"):
            if self._local_llm is None:
                return "（本地 GPU 引擎未啟用，暫時無法回覆喔～）", model_to_use, 0
            img_payloads: list[dict[str, str]] = []
            for im in (media_images or [])[:3]:
                try:
                    raw = Path(im["path"]).read_bytes()
                    img_payloads.append(
                        {
                            "mimeType": str(im.get("mimeType") or "image/png"),
                            "dataBase64": base64.b64encode(raw).decode("ascii"),
                        }
                    )
                except Exception:
                    continue
            try:
                with self._slot_gate(f"💬 助手空間聊天 · {cat['name']}"):
                    if cancel_ev.is_set():
                        return "", model_to_use, 0
                    txt, meta = self._local_llm.complete(
                        prompt,
                        model=model_to_use,
                        temperature=0.82,
                        max_tokens=1400,
                        reasoning_effort="off",
                        timeout=95.0 if img_payloads else 75.0,
                        images=img_payloads or None,
                    )
                reply = str(txt or "").strip()
                used_m = str((meta or {}).get("model") or model_to_use)
                if out_meta is not None:
                    out_meta["ok"] = bool(reply)
                    out_meta["backend"] = "local"
                return reply, used_m, int((time.monotonic() - t0) * 1000)
            except Exception as exc:
                err_s = str(exc)
                if out_meta is not None:
                    out_meta["ok"] = False
                    out_meta["backend"] = "local"
                if "禁飛" in err_s or "blackout" in err_s.lower():
                    return "（現在是 本地 GPU 禁飛保護窗，Strata 先乖乖抱機箱待機一下喔 🏠💤）", model_to_use, int((time.monotonic() - t0) * 1000)
                return f"（Strata 本地 GPU 暫時連不上，先在沙發打個盹：{err_s[:70]}）", model_to_use, int((time.monotonic() - t0) * 1000)

        if self._gemini_api is not None and self._gemini_api.should_route_cat(cat["id"]):
            img_payloads_api: list[dict[str, str]] = []
            for im in (media_images or [])[:3]:
                try:
                    raw = Path(im["path"]).read_bytes()
                    img_payloads_api.append(
                        {
                            "mimeType": str(im.get("mimeType") or "image/png"),
                            "dataBase64": base64.b64encode(raw).decode("ascii"),
                        }
                    )
                except Exception:
                    continue
            try:
                with self._slot_gate(f"💬 助手空間聊天 · {cat['name']} (AI Studio)"):
                    if cancel_ev.is_set():
                        return "", model_to_use, 0
                    txt, meta = self._gemini_api.complete(
                        prompt,
                        cat_id=cat["id"],
                        temperature=0.82,
                        max_tokens=1400,
                        thinking_budget=0,
                        timeout=95.0 if img_payloads_api else 75.0,
                        images=img_payloads_api or None,
                    )
                reply = str(txt or "").strip()
                used_m = str((meta or {}).get("model") or model_to_use)
                if out_meta is not None:
                    out_meta["ok"] = bool(reply)
                    out_meta["backend"] = "api"
                return reply, used_m, int((time.monotonic() - t0) * 1000)
            except Exception as exc:
                err_s = str(exc)
                if out_meta is not None:
                    out_meta["ok"] = False
                    out_meta["backend"] = "api"
                return f"（AI Studio 直連暫時無法回覆：{err_s[:110]}）", model_to_use, int((time.monotonic() - t0) * 1000)

        # Cloud Gemini cat via agy -p (fast JSON output; supports ephemeral --conversation hot-cache reuse for 1v1 DMs)
        try:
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
                "105s" if media_images else "90s",
            ]
            if resume_conversation_id:
                cmd.extend(["--conversation", str(resume_conversation_id).strip()])
            if media_images:
                added_dirs: set[str] = set()
                for im in media_images:
                    d = str(im.get("dir") or "")
                    if d and d not in added_dirs:
                        added_dirs.add(d)
                        cmd.extend(["--add-dir", d])
            with self._slot_gate(f"💬 助手空間聊天 · {cat['name']}"):
                if cancel_ev.is_set():
                    return "", model_to_use, 0
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    env=build_safe_child_env(),
                    **_popen_kwargs(),
                )
                run_state["proc"] = proc
                try:
                    stdout, stderr = proc.communicate(timeout=120 if media_images else 105)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    stdout, stderr = proc.communicate()
                finally:
                    run_state["proc"] = None

            if cancel_ev.is_set():
                return "", model_to_use, int((time.monotonic() - t0) * 1000)
            raw = (stdout or "").strip()
            reply = ""
            conv_id = str(resume_conversation_id or "").strip()
            parsed_ok = False
            if raw:
                try:
                    env = json.loads(raw)
                    if isinstance(env, dict):
                        parsed_ok = True
                        reply = str(env.get("response") or env.get("result") or env.get("text") or "").strip()
                        cid_out = str(env.get("conversation_id") or env.get("session_id") or env.get("conversationId") or "").strip()
                        if cid_out:
                            conv_id = cid_out
                except json.JSONDecodeError:
                    m = re.search(r"\{[\s\S]*\}", raw)
                    if m:
                        try:
                            env = json.loads(m.group(0))
                            parsed_ok = True
                            reply = str(env.get("response") or env.get("result") or env.get("text") or "").strip()
                            cid_out = str(env.get("conversation_id") or env.get("session_id") or env.get("conversationId") or "").strip()
                            if cid_out:
                                conv_id = cid_out
                        except Exception:
                            reply = raw
                    else:
                        reply = raw
            rc_ok = (proc.returncode == 0)
            if out_meta is not None:
                out_meta["backend"] = "agy"
                out_meta["returncode"] = proc.returncode
                out_meta["conversationId"] = conv_id if (rc_ok and reply) else ""
                out_meta["ok"] = bool(rc_ok and reply)
                out_meta["parsedJson"] = parsed_ok
                out_meta["reused"] = bool(resume_conversation_id and rc_ok and reply)
                out_meta["stderr"] = (stderr or "").strip()[:160]
            if not reply and stderr:
                reply = f"（剛剛訊號飄了一下，沒聽清楚：{stderr.strip()[:80]}）"
            return reply, model_to_use, int((time.monotonic() - t0) * 1000)
        except Exception as exc:
            if out_meta is not None:
                out_meta["backend"] = "agy"
                out_meta["ok"] = False
                out_meta["stderr"] = str(exc)[:160]
            return f"（暫時斷線了一下：{str(exc)[:80]}）", model_to_use, int((time.monotonic() - t0) * 1000)

    def _extract_dm_directives(self, raw_reply: str, sender_cat_id: str) -> tuple[str, list[dict[str, Any]]]:
        """Parse & strip inline [[DM:target|msg]] / [[DM_QUIET:target|msg]] directives (max 2 per turn)."""
        directives: list[dict[str, Any]] = []

        def _repl(m: re.Match[str]) -> str:
            if len(directives) >= 2:
                return ""
            kind = m.group(1).strip().upper()
            target_raw = m.group(2).strip()
            body = _clean_text(m.group(3), 1200)
            dst = canonical_cat_id(target_raw)
            if dst and dst != sender_cat_id and body:
                directives.append({"toId": dst, "text": body, "quiet": kind == "DM_QUIET"})
            return ""

        cleaned = DM_DIRECTIVE_RE.sub(_repl, str(raw_reply or "")).strip()
        cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
        return cleaned, directives

    def _run_relay_sync(
        self,
        room_id: str,
        responders: list[str],
        run_state: dict[str, Any],
        cancel_ev: threading.Event,
        trigger_reason: str,
        *,
        dm_hop: int = 0,
        max_hops: int = MAX_P2P_HOPS,
    ) -> None:
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(room_id)
            if room is None:
                return
            room_snap = json.loads(json.dumps(room))

        for idx, cid in enumerate(responders):
            if cancel_ev.is_set():
                break
            cat = cats.get(cid)
            if not cat:
                continue

            remaining = responders[idx:]
            run_state["catId"] = cid
            run_state["catName"] = cat["name"]
            run_state["catEmoji"] = cat["emoji"]
            run_state["catColor"] = cat["color"]
            run_state["queue"] = remaining
            self._broadcast(
                "chatroom_typing",
                {
                    "roomId": room_id,
                    "active": True,
                    "catId": cid,
                    "catName": cat["name"],
                    "catEmoji": cat["emoji"],
                    "catColor": cat["color"],
                    "queue": remaining,
                },
            )

            # 1-on-1 DM path: Ephemeral Hot-Cache Window x Rolling Memory Capsule
            is_dm_room = room_snap.get("kind") == "dm"
            dm_cache_mode = ""
            invoke_meta: dict[str, Any] = {}
            used_prompt_chars = 0
            dm_hot_used = False
            dm_model_req = str(cat.get("model") or "gemini-4-hydrogen-medium").strip()
            if "claude" in dm_model_req.lower():
                dm_model_req = "gemini-4-hydrogen-medium"

            if is_dm_room:
                all_dm_msgs = self._read_messages_file(room_id, limit=0)
                with self._lock:
                    dm_mem = self._load_dm_memory_locked(room_id)
                    dm_preset = self._get_dm_preset(dm_mem.get("preset"))
                    dm_enabled = bool(dm_mem.get("enabled", True))
                    capsule_txt = str((dm_mem.get("capsule") or {}).get("text") or "").strip()
                    capsule_cnt = int((dm_mem.get("capsule") or {}).get("coveredCount") or 0)
                    is_local_cat = dm_model_req.lower().startswith("local:")
                    is_api_cat = (not is_local_cat) and bool(
                        self._gemini_api is not None and self._gemini_api.should_route_cat(cat["id"])
                    )
                    can_hot = (not is_local_cat) and (not is_api_cat) and dm_enabled
                    reuse_ok, delta_msgs, hot_sid = (
                        self._should_reuse_dm_hot_session(dm_mem, dm_model_req, all_dm_msgs, time.time())
                        if can_hot
                        else (False, [], "")
                    )

                if reuse_ok and hot_sid and delta_msgs:
                    media_images, video_notes = self._collect_recent_media_and_videos(room_id, delta_msgs)
                    hot_prompt = self._build_dm_hot_delta_prompt(
                        cat,
                        delta_msgs,
                        media_images=media_images,
                        video_notes=video_notes,
                    )
                    used_prompt_chars = len(hot_prompt)
                    reply, used_model, elapsed_ms = self._invoke_cat(
                        cat,
                        hot_prompt,
                        run_state,
                        cancel_ev,
                        media_images=media_images,
                        resume_conversation_id=hot_sid,
                        out_meta=invoke_meta,
                    )
                    if cancel_ev.is_set():
                        break
                    if invoke_meta.get("ok"):
                        dm_hot_used = True
                        dm_cache_mode = "hot"
                    else:
                        # Safe auto-fallback: retire stale/invalid conversationId and retry fresh once
                        invoke_meta = {}
                        recent_msgs, _older = self._select_dm_recent_messages(all_dm_msgs, dm_preset)
                        media_images, video_notes = self._collect_recent_media_and_videos(room_id, recent_msgs)
                        fresh_prompt = self._build_dm_fresh_prompt(
                            room_snap,
                            cat,
                            recent_msgs,
                            capsule_text=capsule_txt,
                            capsule_count=capsule_cnt,
                            media_images=media_images,
                            video_notes=video_notes,
                            allow_dm_directive=(dm_hop < max_hops),
                        )
                        used_prompt_chars = len(fresh_prompt)
                        reply, used_model, elapsed_ms = self._invoke_cat(
                            cat,
                            fresh_prompt,
                            run_state,
                            cancel_ev,
                            media_images=media_images,
                            out_meta=invoke_meta,
                        )
                        dm_cache_mode = "fresh"
                else:
                    recent_msgs, _older = self._select_dm_recent_messages(all_dm_msgs, dm_preset)
                    media_images, video_notes = self._collect_recent_media_and_videos(room_id, recent_msgs)
                    fresh_prompt = self._build_dm_fresh_prompt(
                        room_snap,
                        cat,
                        recent_msgs,
                        capsule_text=capsule_txt,
                        capsule_count=capsule_cnt,
                        media_images=media_images,
                        video_notes=video_notes,
                        allow_dm_directive=(dm_hop < max_hops),
                    )
                    used_prompt_chars = len(fresh_prompt)
                    reply, used_model, elapsed_ms = self._invoke_cat(
                        cat,
                        fresh_prompt,
                        run_state,
                        cancel_ev,
                        media_images=media_images,
                        out_meta=invoke_meta,
                    )
                    if is_local_cat:
                        dm_cache_mode = "local"
                    elif is_api_cat:
                        dm_cache_mode = "api"
                    else:
                        dm_cache_mode = "fresh" if dm_enabled else "stateless"
            else:
                # Re-read latest history before each sister speaks so sister #2 sees sister #1!
                history = self._read_messages_file(room_id, limit=20)
                media_images, video_notes = self._collect_recent_media_and_videos(room_id, history)
                prompt = self._build_cat_prompt(
                    room_snap,
                    cat,
                    cats,
                    history,
                    is_followup=(idx > 0),
                    trigger_reason=trigger_reason,
                    media_images=media_images,
                    video_notes=video_notes,
                    allow_dm_directive=(dm_hop < max_hops),
                )
                reply, used_model, elapsed_ms = self._invoke_cat(
                    cat,
                    prompt,
                    run_state,
                    cancel_ev,
                    media_images=media_images,
                    out_meta=invoke_meta,
                )
            if cancel_ev.is_set():
                break
            reply = _clean_text(reply, 4000)
            if not reply:
                continue

            # Strip accidental self-name prefix like "💜 Gemini 4 Neon："
            reply = re.sub(rf"^(?:{re.escape(cat['emoji'])}\s*)?(?:\*\*)?{re.escape(cat['name'])}(?:\*\*)?\s*[:：]\s*", "", reply).strip()

            # Parse & dispatch any inline agent-to-agent DMs with strict hop brake
            reply, dm_dirs = self._extract_dm_directives(reply, cid)
            dm_dispatches: list[dict[str, Any]] = []
            if dm_dirs and dm_hop < max_hops:
                for d in dm_dirs:
                    try:
                        res_dm = self.dm_post(
                            from_cat=cid,
                            to_cat=d["toId"],
                            text=d["text"],
                            quiet=d["quiet"],
                            hop=dm_hop,
                            max_hops=max_hops,
                            origin_room_id=room_id,
                            origin_room_name=str(room_snap.get("name") or room_id),
                        )
                        tgt = cats.get(d["toId"], {})
                        dm_dispatches.append(
                            {
                                "roomId": res_dm["roomId"],
                                "toId": d["toId"],
                                "toName": tgt.get("name", d["toId"]),
                                "toEmoji": tgt.get("emoji", "🐱"),
                                "quiet": bool(d["quiet"]),
                                "wokePeer": bool(res_dm.get("wokePeer")),
                                "preview": _one_line(d["text"], 48),
                            }
                        )
                    except Exception:
                        continue

            if not reply and not dm_dispatches:
                continue

            msg = {
                "id": f"m_{uuid.uuid4().hex[:10]}",
                "roomId": room_id,
                "senderType": "cat",
                "senderId": cid,
                "senderName": cat["name"],
                "senderEmoji": cat["emoji"],
                "senderColor": cat["color"],
                "senderAvatar": cat["avatar"],
                "text": reply,
                "dmDispatches": dm_dispatches,
                "model": used_model,
                "elapsedMs": elapsed_ms,
                "createdAt": _now_iso(),
                "timeStr": _now_hhmm(),
                "ts": time.time(),
            }
            if dm_cache_mode:
                msg["dmCacheMode"] = dm_cache_mode
            self._append_message_file(room_id, msg)
            if is_dm_room:
                if invoke_meta.get("backend") == "agy" and invoke_meta.get("ok"):
                    new_conv_id = str(invoke_meta.get("conversationId") or "").strip()
                    now_done = time.time()
                    with self._lock:
                        mem_up = self._load_dm_memory_locked(room_id)
                        if mem_up.get("enabled", True) and new_conv_id:
                            hot_u = mem_up["hotSession"]
                            stats_u = mem_up["stats"]
                            if dm_hot_used and str(hot_u.get("conversationId") or "") == new_conv_id:
                                hot_u["turns"] = int(hot_u.get("turns") or 0) + 1
                                hot_u["lastActiveAt"] = now_done
                                hot_u["estPromptChars"] = int(hot_u.get("estPromptChars") or 0) + used_prompt_chars + len(reply)
                                hot_u["lastMsgId"] = msg["id"]
                                stats_u["hotHits"] = int(stats_u.get("hotHits") or 0) + 1
                                stats_u["estSavedTokens"] = int(stats_u.get("estSavedTokens") or 0) + DM_EST_COLD_BOOT_TOKENS
                            else:
                                if hot_u.get("conversationId") and hot_u.get("conversationId") != new_conv_id:
                                    hot_u["retireCount"] = int(hot_u.get("retireCount") or 0) + 1
                                hot_u["conversationId"] = new_conv_id
                                hot_u["model"] = dm_model_req
                                hot_u["createdAt"] = now_done
                                hot_u["lastActiveAt"] = now_done
                                hot_u["turns"] = 1
                                hot_u["estPromptChars"] = used_prompt_chars + len(reply)
                                hot_u["lastMsgId"] = msg["id"]
                                stats_u["coldBoots"] = int(stats_u.get("coldBoots") or 0) + 1
                            self._save_dm_memory_locked(room_id, mem_up)
                self._broadcast_dm_memory_update(room_id)
                self._maybe_schedule_dm_compress(room_id)
            self._broadcast("chatroom_message", {"roomId": room_id, "message": msg})

    def append_diary_mirror(
        self,
        *,
        cat_id: str,
        title: str,
        body: str,
        mood: str = "",
        date_str: str = "",
        model_label: str = "",
    ) -> dict[str, Any] | None:
        """Mirror an AI Studio diary entry into the cat's 1-on-1 DM room so Master can reply at 0 AGY quota."""
        cid = canonical_cat_id(cat_id)
        if not cid:
            return None
        rid = f"dm_{cid}"
        with self._lock:
            if rid not in self._rooms:
                return None
        cats = self._cat_catalog()
        cat = cats.get(cid)
        if not cat:
            return None
        hdr = f"📔 **今日親筆日記（{date_str or time.strftime('%Y-%m-%d')} · {title}）**"
        if mood:
            hdr += f" · {mood}"
        text = _clean_text(f"{hdr}\n\n{body}", 4000)
        msg = {
            "id": f"m_{uuid.uuid4().hex[:10]}",
            "roomId": rid,
            "senderType": "cat",
            "senderId": cid,
            "senderName": cat["name"],
            "senderEmoji": cat["emoji"],
            "senderColor": cat["color"],
            "senderAvatar": cat["avatar"],
            "text": text,
            "dmDispatches": [],
            "model": model_label or cat["model"],
            "elapsedMs": 0,
            "createdAt": _now_iso(),
            "timeStr": _now_hhmm(),
            "ts": time.time(),
        }
        self._append_message_file(rid, msg)
        self._broadcast("chatroom_message", {"roomId": rid, "message": msg})
        self._broadcast("chatroom_rooms_update", self.list_rooms())
        return msg

    # ------------------------------------------------------------------
    # Clean Plain-Text Handoff Packager (Zero Tool Noise!)
    # ------------------------------------------------------------------
    def build_handoff(self, room_id: str, count: int = 8) -> dict[str, Any]:
        """Package the latest N clean plain-text messages for handing off to a work session."""
        rid = str(room_id or "").strip()
        n = max(1, min(24, int(count or 8)))
        cats = self._cat_catalog()
        with self._lock:
            room = self._rooms.get(rid)
            if room is None:
                raise KeyError(f"找不到聊天室: {rid}")
            dec = self._decorate_room(room, cats)

        msgs = self._read_messages_file(rid, limit=n)
        if not msgs:
            raise ValueError("這個聊天室目前還沒有對話紀錄喔！")

        lines: list[str] = []
        for m in msgs:
            if m.get("senderType") == "system":
                if m.get("senderId") == "topic" and m.get("text"):
                    lines.append(f"【討論主題】{_clean_text(str(m.get('text') or ''), 400)}")
                continue
            who = "使用者" if m.get("senderType") == "master" else f"{m.get('senderEmoji') or ''} {m.get('senderName') or m.get('senderId')}".strip()
            body = _clean_text(str(m.get("text") or ""), 1200)
            atts = [a.get("name") for a in (m.get("attachments") or []) if isinstance(a, dict) and a.get("name")]
            if atts:
                body = (f"[附件: {', '.join(atts)}] " + body).strip()
            if not body:
                continue
            lines.append(f"{who}：{body}")

        header_tag = f"{dec['emoji']} {dec['name']}（最近 {len(lines)} 則純正文討論）"
        full_text = "\n".join(lines)
        preview = _one_line(full_text, 180)
        return {
            "ok": True,
            "roomId": rid,
            "roomName": dec["name"],
            "headerTag": header_tag,
            "count": len(lines),
            "fullQuote": full_text,
            "preview": preview,
        }

    def get_today_highlights(self, limit: int = 8) -> str:
        """Compact plain-text digest of today's public/DM highlights (strictly excludes P2P private DMs)."""
        today = time.strftime("%Y-%m-%d")
        collected: list[tuple[float, str]] = []
        with self._lock:
            rids = [k for k, v in self._rooms.items() if v.get("kind") != "p2p"]
            names = {k: f"{v.get('emoji', '')}{v.get('name', k)}" for k, v in self._rooms.items()}
        for rid in rids:
            for m in self._read_messages_file(rid, limit=20):
                if not str(m.get("createdAt") or "").startswith(today):
                    continue
                if m.get("senderType") == "system":
                    continue
                who = "使用者" if m.get("senderType") == "master" else str(m.get("senderName") or "")
                snippet = _one_line(str(m.get("text") or ""), 85)
                if snippet:
                    collected.append((float(m.get("ts") or 0), f"[{names.get(rid, rid)}] {who}：{snippet}"))
        collected.sort(key=lambda x: x[0])
        return "\n".join(x[1] for x in collected[-limit:])
