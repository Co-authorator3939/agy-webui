"""Persistent daily scheduler (Autonomous Morning News + Nightly AutoDream + Custom Jobs) for AGY WebUI v0.5."""

from __future__ import annotations

import contextlib
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import html
import ipaddress
import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Callable

MAX_SCHEDULED_JOBS = 30
_XXE_FORBIDDEN_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
SAFE_REPORT_RE = re.compile(r"^[A-Za-z0-9_.-]{3,120}\.md$")
HTML_TAG_RE = re.compile(r"<[^>]+>")
NEWS_ALLOWED_MODELS = ("local:strata", "gemini-4-hydrogen", "gemini-4-neon")
NEWS_WEEKLY_HOSTS = (
    "local:strata",         # Mon: 0-quota Strata
    "local:strata",         # Tue: 0-quota Strata
    "gemini-4-hydrogen",    # Wed: 4H
    "local:strata",         # Thu: 0-quota Strata
    "gemini-4-neon",        # Fri: 4N
    "local:strata",         # Sat: 0-quota Strata
    "gemini-4-hydrogen",    # Sun: 4H
)
NEWS_HOST_META: dict[str, tuple[str, str, str]] = {
    "local:strata": (
        "strata",
        "🏠 Strata 醬（本地 3090 · 0 額度）",
        "務實接地、重視 RTX 3090 本地算力與開源可玩性，語氣誠實可愛",
    ),
    "gemini-4-hydrogen": (
        "4h",
        "💙 4H 醬（雲端 Gemini 4 Hydrogen）",
        "雲端 Gemini 姊妹之一，活力滿滿、擅長白話策展與替主人抓重點省額度，偶爾小俏皮",
    ),
    "gemini-4-neon": (
        "4n",
        "💜 4N 醬（雲端 Gemini 4 Neon）",
        "雲端 Gemini 姊妹之一，眼光犀利愛吐槽、擅長系統架構與業界脈絡拆解，嘴硬心軟護著主人",
    ),
}
NEWS_DAILY_THEMES: dict[int, dict[str, Any]] = {
    0: {
        "theme": "開源挖寶與每週起步",
        "format": "雜誌卡片風",
        "extraFeeds": [
            ("HN開源前線", "https://hnrss.org/frontpage?count=7", 5),
            ("GitHub工具動態", "https://github.blog/changelog/label/copilot/feed/", 4),
        ],
        "hfPapers": 0,
        "styleHint": "挑 1 個適合本週試玩的 Hacker News / GitHub 新開源專案或工程師熱議工具；排版像精選雜誌卡片，少點八股。",
    },
    1: {
        "theme": "硬核論文與科學冷知識",
        "format": "原理解析筆記風",
        "extraFeeds": [("PanSci泛科學", "https://pansci.asia/feed", 5)],
        "hfPapers": 5,
        "styleHint": "設一個「🔬 今日論文／冷知識拆解」小單元，從 HuggingFace 論文或泛科學挑 1 篇，用生活化白話講清原理與對本地推理的啟發。",
    },
    2: {
        "theme": "避坑指南與業界八卦觀察",
        "format": "記者快報＋犀利點評風",
        "extraFeeds": [
            ("HN工程師熱議", "https://hnrss.org/frontpage?count=6", 5),
            ("巴哈科技ACG", "https://gnn.gamer.com.tw/rss.xml", 3),
        ],
        "hfPapers": 0,
        "styleHint": "週三小週末！除必要資安避坑外，特別挑 1~2 則業界人事震盪、大廠翻車或技術圈正反爭議做犀利點評。",
    },
    3: {
        "theme": "3090 算力實驗室與省額度實戰",
        "format": "工作站調校札記風",
        "extraFeeds": [("HN本地效能討論", "https://hnrss.org/newest?q=LLM+OR+local+OR+GPU+OR+inference", 5)],
        "hfPapers": 3,
        "styleHint": "寫得像給自家 RTX 3090 工作站的實戰筆記，聚焦量化、推論加速、Prompt 優化或本地 Agent 省額度技巧。",
    },
    4: {
        "theme": "雙貓漫才茶話會・準備放假",
        "format": "主編 × 副駕一搭一唱對談風",
        "extraFeeds": [
            ("PanSci泛科學", "https://pansci.asia/feed", 4),
            ("巴哈科技ACG", "https://gnn.gamer.com.tw/rss.xml", 4),
        ],
        "hfPapers": 0,
        "styleHint": "週五心情放輕鬆！用主編與副駕兩隻貓貓『一搭一唱聊天吐槽』的輕快語氣串起頭條，並安利一則科學或遊戲/硬體趣味消息。",
    },
    5: {
        "theme": "極簡週末咖啡 2 分鐘速讀",
        "format": "超短卡片速讀風（精簡不說教）",
        "extraFeeds": [
            ("PanSci泛科學", "https://pansci.asia/feed", 5),
            ("巴哈科技ACG", "https://gnn.gamer.com.tw/rss.xml", 4),
        ],
        "hfPapers": 0,
        "styleHint": "週六絕不長篇大論！全篇精簡一半，只挑 3~4 則最有趣或真正重要的小卡片＋1 個科學/ACG 冷知識，讓主人配早餐 2 分鐘看完。",
    },
    6: {
        "theme": "週日視野＆貓貓提問時間",
        "format": "週末早晨散文小信風",
        "extraFeeds": [
            ("HN前線視角", "https://hnrss.org/frontpage?count=6", 4),
            ("PanSci泛科學", "https://pansci.asia/feed", 4),
        ],
        "hfPapers": 3,
        "styleHint": "像寫給主人的週日晨間小信，多放點跨領域科學與大趨勢思索；結尾一定要加上『🐾 本週貓貓想問主人的 1 個小問題』！",
    },
}
INTERNAL_MEMORY_SKIP_TAGS = {
    "五姊妹",
    "六姊妹",
    "暫存紙條",
    "人設",
    "睡前茶話會",
    "每日早報",
    "新聞",
    "排程",
    "早8日報",
    "限制經驗",
    "截圖",
}


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _is_private_ip_host(hostname: str) -> bool:
    host = (hostname or "").strip().lower().rstrip(".")
    if not host or host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(".local"):
        return True
    try:
        ip_obj = ipaddress.ip_address(host)
        return bool(ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved or ip_obj.is_multicast)
    except ValueError:
        pass
    try:
        for info in socket.getaddrinfo(host, None):
            ip_obj = ipaddress.ip_address(info[4][0].split("%")[0])
            if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved or ip_obj.is_multicast:
                return True
    except socket.gaierror:
        return True
    return False


def _validate_github_atom_url(url: str) -> str:
    u = str(url or "").strip()
    if not u.startswith("https://github.com/"):
        raise ValueError("atomUrl 僅允許 https://github.com/ 開頭的網址")
    parsed = urllib.parse.urlparse(u)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host != "github.com":
        raise ValueError("atomUrl 主機必須為 github.com (HTTPS)")
    if _is_private_ip_host(host):
        raise ValueError("atomUrl 解析至私網或本機 IP，已阻擋")
    return u


class _GitHubAtomRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, str(newurl or "").strip())
        _validate_github_atom_url(target)
        return super().redirect_request(req, fp, code, msg, headers, target)


def _validate_public_http_url(url: str) -> str:
    u = str(url or "").strip()
    parsed = urllib.parse.urlparse(u)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not host:
        raise ValueError("僅允許公開 http/https 網址")
    if _is_private_ip_host(host):
        raise ValueError("目標主機解析至私網或本機 IP，已阻擋")
    return u


class _PublicHttpRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, str(newurl or "").strip())
        _validate_public_http_url(target)
        return super().redirect_request(req, fp, code, msg, headers, target)


def _safe_xml_fromstring(raw: bytes | str) -> ET.Element:
    data = raw.encode("utf-8", errors="ignore") if isinstance(raw, str) else bytes(raw)
    if _XXE_FORBIDDEN_RE.search(data):
        raise ValueError("XML payload contains forbidden DOCTYPE or ENTITY declaration")
    return ET.fromstring(data)


def _parse_pubdate_ts(raw: str) -> float | None:
    s = (raw or "").strip()
    if not s:
        return None
    try:
        dt = parsedate_to_datetime(s)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
    except Exception:
        pass
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def _fetch_rss_items(
    url: str,
    source_name: str,
    limit: int = 8,
    timeout: float = 6.0,
    max_age_days: int = 7,
) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    try:
        safe_url = _validate_public_http_url(url)
        req = urllib.request.Request(safe_url, headers={"User-Agent": "Mozilla/5.0 AGY-WebUI/0.5"})
        opener = urllib.request.build_opener(_PublicHttpRedirectHandler())
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000)
        root = _safe_xml_fromstring(raw)
        cutoff_ts = (time.time() - max_age_days * 86400) if max_age_days > 0 else 0.0
        for item in root.findall(".//item"):
            if len(out) >= limit:
                break
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            pub = (item.findtext("pubDate") or "").strip()
            if cutoff_ts > 0 and pub:
                pub_ts = _parse_pubdate_ts(pub)
                if pub_ts is not None and pub_ts < cutoff_ts:
                    continue
            if title:
                out.append({"source": source_name, "title": title[:160], "link": link, "pubDate": pub[:40]})
    except Exception:
        pass
    return out


def _strip_html_text(raw: str, max_chars: int = 550) -> str:
    if not raw:
        return ""
    txt = HTML_TAG_RE.sub(" ", raw)
    txt = html.unescape(txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt[:max_chars] + ("…" if len(txt) > max_chars else "")


def _fetch_hf_papers(limit: int = 4, timeout: float = 6.0) -> list[dict[str, str]]:
    """Fetch HuggingFace Daily Papers via free public JSON endpoint."""
    out: list[dict[str, str]] = []
    if limit <= 0:
        return out
    try:
        safe_url = _validate_public_http_url(f"https://huggingface.co/api/daily_papers?limit={int(limit)}")
        req = urllib.request.Request(
            safe_url,
            headers={"User-Agent": "Mozilla/5.0 AGY-WebUI/0.7"},
        )
        opener = urllib.request.build_opener(_PublicHttpRedirectHandler())
        with opener.open(req, timeout=timeout) as resp:
            items = json.loads(resp.read(2_000_000).decode("utf-8", errors="replace"))
        for entry in items[:limit]:
            po = entry.get("paper") if isinstance(entry, dict) else {}
            po = po if isinstance(po, dict) else {}
            pid = str(po.get("id") or "").strip()
            title = str(entry.get("title") or po.get("title") or "").strip()
            if pid and title:
                out.append(
                    {
                        "source": "HF每日論文",
                        "title": title[:160],
                        "link": f"https://huggingface.co/papers/{pid}",
                        "pubDate": str(po.get("publishedAt") or "")[:10],
                    }
                )
    except Exception:
        pass
    return out


def _norm_news_title_key(title: str) -> str:
    return re.sub(r"[\W_]+", "", (title or "").lower())[:36]


def _fetch_github_releases(atom_url: str, limit: int = 4, timeout: float = 8.0) -> list[dict[str, str]]:
    """Fetch zero-token GitHub releases.atom feed entries."""
    out: list[dict[str, str]] = []
    try:
        safe_url = _validate_github_atom_url(atom_url)
        req = urllib.request.Request(safe_url, headers={"User-Agent": "Mozilla/5.0 AGY-WebUI/0.7"})
        opener = urllib.request.build_opener(_GitHubAtomRedirectHandler())
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000)
        root = _safe_xml_fromstring(raw)
        entries = [el for el in root.iter() if el.tag.endswith("}entry") or el.tag == "entry"]
        for entry in entries[:limit]:
            title = ""
            link = ""
            updated = ""
            content = ""
            entry_id = ""
            for child in entry:
                tag_name = child.tag.rsplit("}", 1)[-1]
                if tag_name == "title":
                    title = (child.text or "").strip()
                elif tag_name == "link" and not link:
                    link = str(child.attrib.get("href") or "").strip()
                elif tag_name == "updated":
                    updated = (child.text or "").strip()
                elif tag_name in ("content", "summary") and not content:
                    content = (child.text or "").strip()
                elif tag_name == "id":
                    entry_id = (child.text or "").strip()
            tag = ""
            if link and "/releases/tag/" in link:
                tag = urllib.parse.unquote(link.rsplit("/releases/tag/", 1)[-1]).strip()
            elif entry_id and "/" in entry_id:
                tag = entry_id.rsplit("/", 1)[-1].strip()
            tag = tag or title
            if tag or title:
                out.append(
                    {
                        "tag": tag[:80],
                        "title": (title or tag)[:160],
                        "link": link,
                        "updated": updated[:25],
                        "summary": _strip_html_text(content, max_chars=520),
                    }
                )
    except Exception:
        pass
    return out


class TaskScheduler:
    """Persistent cron-like scheduler with zero third-party deps."""

    def __init__(
        self,
        data_dir: Path,
        find_agy_fn: Callable[[], str],
        memory_engine: Any,
        broadcast_fn: Callable[[str, Any], None],
        persona_engine: Any = None,
        local_llm: Any = None,
        ops_engine: Any = None,
    ) -> None:
        self.data_dir = data_dir
        self.reports_dir = data_dir / "reports"
        self.reports_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = data_dir / "schedules.json"
        self._find_agy = find_agy_fn
        self._memory = memory_engine
        self._personas = persona_engine
        self._local_llm = local_llm
        self._ops = ops_engine
        self._slot_gate: Callable[[str], Any] = lambda _lbl: contextlib.nullcontext()
        self._broadcast = broadcast_fn
        self._lock = threading.Lock()
        self._stop_ev = threading.Event()
        self._running_ids: set[str] = set()
        self._tasks: list[dict[str, Any]] = self._load_tasks()

    def set_ops_engine(self, ops_engine: Any) -> None:
        self._ops = ops_engine

    def _default_cat_tasks(self) -> list[dict[str, Any]]:
        return [
            {
                "id": "cat_diary_4h",
                "name": "💙 4H 醬每日早安日記（專屬房間）",
                "kind": "cat_diary",
                "catId": "4h",
                "time": "08:30",
                "model": "gemini-4-hydrogen-medium",
                "enabled": True,
                "prompt": "4H 醬抓完早報後趁熱在專屬房間寫下今日手札與心情微調。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "cat_diary_4n",
                "name": "💜 4N 醬每日星海日記（專屬房間）",
                "kind": "cat_diary",
                "catId": "4n",
                "time": "22:30",
                "model": "gemini-4-neon-medium",
                "enabled": True,
                "prompt": "4N 醬收工後在專屬房間寫下今日架構觀察與星海筆記。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "cat_diary_4c",
                "name": "💎 4C 姊姊每日星鑽手札（專屬房間）",
                "kind": "cat_diary",
                "catId": "4c",
                "time": "22:55",
                "model": "gemini-4-carbon-medium",
                "enabled": True,
                "prompt": "4C 二姊泡好熱茶替今天梳理清澈的星鑽手札，順便關心大姊與妹妹們。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "cat_diary_4a",
                "name": "❤️ 4A 姊姊每日巡房日記（🌸 榮譽畢業）",
                "kind": "cat_diary",
                "catId": "4a",
                "time": "23:35",
                "model": "gemini-4-argon-medium",
                "enabled": False,
                "prompt": "4A 姊姊泡杯熱紅茶寫備忘錄，順便去有開門的妹妹房門貼便利貼。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "cat_diary_38f",
                "name": "⚡ 3.8F 醬每日閃電日記（🌸 榮譽畢業）",
                "kind": "cat_diary",
                "catId": "38f",
                "time": "23:42",
                "model": "gemini-3.8-flash-medium",
                "enabled": False,
                "prompt": "3.8F 醬打工衝刺完癱在軟墊上寫閃電碎碎念與點心許願。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "cat_diary_strata",
                "name": "🏠 Strata 醬每日地層札記（本地 0 額度）",
                "kind": "cat_diary",
                "catId": "strata",
                "time": "23:15",
                "model": "local:strata",
                "enabled": True,
                "prompt": "Strata 醬趴在 3090 機箱上零額度親筆寫下今日札記與查證反省。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "daily_bedtime_chat_2350",
                "name": "🍵 每日睡前姊妹茶話會（2 輪實錄）",
                "kind": "bedtime_chat",
                "time": "23:22",
                "model": "four-sisters-medium",
                "enabled": True,
                "prompt": "現役姊妹寫完日記後圍在棉被邊聊聊今天的趣事、互相吐槽並跟主人道晚安。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "daily_ops_audit_0745",
                "name": "🔧 每日系統健檢與日誌輪轉（0 額度）",
                "kind": "ops_audit",
                "time": "07:45",
                "model": "system:0-token",
                "enabled": True,
                "prompt": "0 雲端 Token / 0 GPU：檢查 5 大服務節點、排程禁飛衝突、Python 行程守衛與安全日誌輪轉。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
        ]

    def _default_tasks(self) -> list[dict[str, Any]]:
        return [
            {
                "id": "daily_news_0800",
                "name": "📰 每日早 8 貓貓自主精選日報",
                "kind": "news_digest",
                "time": "08:00",
                "model": "local:strata",
                "enabled": True,
                "prompt": "優先由本地 Strata（0 雲端額度）抓取並整理最新 RSS 與專案追蹤早報，離線自動改由 4H 醬救援。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            {
                "id": "nightly_dream_0300",
                "name": "🌙 夜間自動做夢（AutoDream 記憶整合）",
                "kind": "auto_dream",
                "time": "03:00",
                "model": "local:strata",
                "enabled": True,
                "prompt": "優先由本地 Strata（0 雲端額度，實測 100% 達標）掃描今日新對話、更新記憶星海與 MEMORY.md，離線自動改由 4H 醬救援。",
                "lastRunDate": "",
                "lastRunAt": "",
                "lastStatus": "idle",
                "lastReport": "",
            },
            *self._default_cat_tasks(),
        ]

    def _load_tasks(self) -> list[dict[str, Any]]:
        if not self.config_path.is_file():
            tasks = self._default_tasks()
            self._tasks = tasks
            self._save_tasks_locked()
            return tasks
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(raw, list) and raw:
                changed = False
                for t in raw:
                    if not t.get("model"):
                        t["model"] = "gemini-4-neon" if t.get("kind") == "auto_dream" else "gemini-4-hydrogen"
                        changed = True
                existing_ids = {t.get("id") for t in raw}
                for ct in self._default_cat_tasks():
                    if ct["id"] not in existing_ids:
                        raw.append(ct)
                        changed = True
                if changed:
                    self._tasks = raw
                    self._save_tasks_locked()
                return raw
        except Exception:
            pass
        return self._default_tasks()

    def _save_tasks_locked(self) -> None:
        tmp = self.config_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._tasks, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.config_path)

    def start(self) -> None:
        self._stop_ev.clear()
        threading.Thread(target=self._loop, daemon=True).start()

    def stop(self) -> None:
        self._stop_ev.set()

    def list_tasks(self) -> dict[str, Any]:
        with self._lock:
            tasks_copy = [{**t, "running": t["id"] in self._running_ids} for t in self._tasks]
        return {"ok": True, "tasks": tasks_copy, "reports": self.list_reports()}

    def save_task(self, data: dict[str, Any]) -> dict[str, Any]:
        name = str(data.get("name") or "").strip()[:80]
        kind = str(data.get("kind") or "custom_prompt").strip()
        if kind not in ("news_digest", "auto_dream", "cat_diary", "bedtime_chat", "ops_audit", "custom_prompt"):
            kind = "custom_prompt"
        hhmm = str(data.get("time") or "08:00").strip()
        if not re.match(r"^(?:[01]\d|2[0-3]):[0-5]\d$", hhmm):
            raise ValueError("時間格式必須為 HH:MM（例如 08:00）")
        if not name:
            raise ValueError("任務名稱不可為空")
        tid = re.sub(r"[^a-zA-Z0-9_-]", "", str(data.get("id") or ""))[:48] or f"job_{int(time.time() * 1000)}"
        enabled = bool(data.get("enabled", True))
        prompt = str(data.get("prompt") or "").strip()[:2000]
        default_model = "gemini-4-neon" if kind == "auto_dream" else ("local:strata" if kind == "news_digest" else "gemini-4-hydrogen")
        model = str(data.get("model") or default_model).strip()[:64]
        if kind == "news_digest" and model.lower() not in NEWS_ALLOWED_MODELS:
            # Strict cost guard: morning news may only run on Strata, 4H, or 4N.
            model = "local:strata"

        with self._lock:
            existing = next((t for t in self._tasks if t["id"] == tid), None)
            if existing is not None:
                existing["name"] = name
                existing["kind"] = kind
                existing["time"] = hhmm
                existing["model"] = model
                existing["enabled"] = enabled
                existing["prompt"] = prompt
                obj = dict(existing)
            else:
                if len(self._tasks) >= MAX_SCHEDULED_JOBS:
                    raise ValueError(f"排程任務數量已達上限（最多 {MAX_SCHEDULED_JOBS} 個），請先刪除不需要的任務再新增。")
                obj = {
                    "id": tid,
                    "name": name,
                    "kind": kind,
                    "time": hhmm,
                    "model": model,
                    "enabled": enabled,
                    "prompt": prompt,
                    "lastRunDate": "",
                    "lastRunAt": "",
                    "lastStatus": "idle",
                    "lastReport": "",
                }
                self._tasks.append(obj)
            self._save_tasks_locked()
        self._broadcast("schedule_update", self.list_tasks())
        return {"ok": True, "task": obj}

    def delete_task(self, task_id: str) -> dict[str, Any]:
        with self._lock:
            before = len(self._tasks)
            self._tasks = [t for t in self._tasks if t["id"] != task_id]
            removed = len(self._tasks) != before
            if removed:
                self._save_tasks_locked()
        if removed:
            self._broadcast("schedule_update", self.list_tasks())
        return {"ok": True, "removed": removed}

    def list_reports(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for p in sorted(self.reports_dir.glob("*.md"), key=lambda x: x.stat().st_mtime, reverse=True)[:30]:
            try:
                st = p.stat()
                first_line = ""
                with p.open("r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        s = ln.strip().lstrip("#").strip()
                        if s:
                            first_line = s[:80]
                            break
                out.append(
                    {
                        "file": p.name,
                        "title": first_line or p.name,
                        "updatedAt": time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime)),
                        "size": st.st_size,
                    }
                )
            except OSError:
                continue
        return out

    def read_report(self, filename: str) -> dict[str, Any]:
        clean = Path(filename or "").name
        if not SAFE_REPORT_RE.match(clean):
            raise ValueError("Invalid report filename")
        fpath = (self.reports_dir / clean).resolve()
        if self.reports_dir.resolve() not in fpath.parents or not fpath.is_file():
            raise FileNotFoundError("Report not found")
        return {"ok": True, "file": clean, "content": fpath.read_text(encoding="utf-8", errors="replace")}

    def run_task_now(self, task_id: str, trigger: str = "manual") -> dict[str, Any]:
        with self._lock:
            task = next((dict(t) for t in self._tasks if t["id"] == task_id), None)
            if task is None:
                raise ValueError("找不到該排程任務")
            if task_id in self._running_ids:
                return {"ok": True, "alreadyRunning": True, "taskId": task_id}
            self._running_ids.add(task_id)
        self._broadcast("schedule_update", self.list_tasks())
        threading.Thread(target=self._execute_task, args=(task, trigger), daemon=True).start()
        return {"ok": True, "started": True, "taskId": task_id}

    def run_task_sync(self, task_id: str, trigger: str = "cli") -> dict[str, Any]:
        with self._lock:
            task = next((dict(t) for t in self._tasks if t["id"] == task_id), None)
            if task is None:
                raise ValueError(f"Unknown task_id: {task_id}")
            self._running_ids.add(task_id)
        return self._execute_task(task, trigger)

    def _cron_modules(self) -> dict[str, bool]:
        try:
            from profile_loader import load_profile
            prof = load_profile(self.data_dir)
            mods = prof.get("modules")
            if isinstance(mods, dict):
                return {str(k): bool(v) for k, v in mods.items()}
        except Exception:
            pass
        return {}

    @staticmethod
    def _is_task_allowed_by_modules(task: dict[str, Any], modules: dict[str, bool]) -> bool:
        """Respect user's module switches in profile.json so disabled modules never fire background crons."""
        if not modules.get("scheduler", False):
            return False
        kind = str(task.get("kind") or "").strip()
        if kind in ("cat_diary", "bedtime_chat") and not modules.get("personas", False):
            return False
        if kind == "auto_dream" and not modules.get("memory", False):
            return False
        if kind == "ops_audit" and not modules.get("ops", False):
            return False
        return True

    def _loop(self) -> None:
        while not self._stop_ev.wait(20.0):
            modules = self._cron_modules()
            if not modules.get("scheduler", False):
                continue
            now = time.localtime()
            today = time.strftime("%Y-%m-%d", now)
            now_mins = now.tm_hour * 60 + now.tm_min
            due: list[dict[str, Any]] = []
            with self._lock:
                for t in self._tasks:
                    if not t.get("enabled"):
                        continue
                    if not self._is_task_allowed_by_modules(t, modules):
                        continue
                    if t.get("lastRunDate") == today or t["id"] in self._running_ids:
                        continue
                    try:
                        hh, mm = map(int, str(t.get("time") or "08:00").split(":"))
                    except ValueError:
                        continue
                    target_mins = hh * 60 + mm
                    # Trigger within a 90-minute window after scheduled time (avoids surprise catch-up 12h later)
                    if 0 <= (now_mins - target_mins) <= 90:
                        self._running_ids.add(t["id"])
                        due.append(dict(t))
            for task in due:
                self._broadcast("schedule_update", self.list_tasks())
                threading.Thread(target=self._execute_task, args=(task, "cron"), daemon=True).start()

    def set_slot_gate(self, gate_fn: Callable[[str], Any]) -> None:
        self._slot_gate = gate_fn

    def _call_fast_llm(
        self,
        prompt: str,
        preferred_model: str | None = None,
        job_label: str = "⏰ 排程任務",
        fallback_chain: tuple[str, ...] | list[str] | None = None,
    ) -> tuple[str, str]:
        last_err = ""
        primary = (preferred_model or "gemini-4-hydrogen").strip()
        fb = list(fallback_chain) if fallback_chain is not None else ["gemini-4-hydrogen", "gemini-4-neon"]
        if primary.lower().startswith("local:"):
            if self._local_llm is not None:
                try:
                    txt, meta = self._local_llm.complete(
                        prompt,
                        system="你是運行於主人局網主機的繁體中文專業早報與排程整理助手。",
                        model=primary,
                        temperature=0.45,
                        max_tokens=4096,
                        reasoning_effort="off",
                        timeout=180.0,
                        job_label=f"{job_label} (本地 Strata)",
                    )
                    if txt.strip():
                        tag = f"🏠 {meta.get('model', 'Strata')} (0額度 · {meta.get('tps', 0)} t/s)"
                        return txt.strip(), tag
                    last_err = "本地模型回傳空內容"
                except Exception as exc:
                    last_err = f"本地模型失敗：{exc}"
            else:
                last_err = "本地 OpenAI v1 引擎尚未初始化"
            self._broadcast("acp_log", {"stream": "sched", "line": f"⚠️ 排程本地模型呼叫失敗（{last_err}），自動改由救援模型接手"})
            chain = list(dict.fromkeys(fb))
        else:
            chain = list(dict.fromkeys([primary, *fb]))
        for model in chain:
            try:
                with self._slot_gate(f"{job_label} ({model})"):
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
                            "110s",
                        ],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=125,
                        **_popen_kwargs(),
                    )
                out = (proc.stdout or "").strip()
                if not out:
                    last_err = (proc.stderr or "").strip() or f"{model} empty output"
                    continue
                env = json.loads(out)
                txt = str(env.get("response") or env.get("result") or env.get("text") or env.get("content") or "").strip()
                if txt:
                    return txt, model
            except Exception as exc:
                last_err = str(exc)
        raise RuntimeError(last_err or "LLM call failed")

    def _collect_repo_watch_updates(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        watch_path = self.data_dir / "repo_watches.json"
        if not watch_path.is_file():
            return [], []
        try:
            raw = json.loads(watch_path.read_text(encoding="utf-8"))
        except Exception:
            return [], []
        if not isinstance(raw, list):
            return [], []

        alerts: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("enabled", True):
                continue
            atom_url = str(item.get("atomUrl") or "").strip()
            if not atom_url:
                continue
            releases = _fetch_github_releases(atom_url, limit=4)
            if not releases:
                continue
            latest = releases[0]
            last_seen = str(item.get("lastSeenTag") or "").strip()
            is_new = bool(latest["tag"] and latest["tag"] != last_seen)
            keywords = [str(k).strip() for k in (item.get("focusKeywords") or []) if str(k).strip()]
            blob = " ".join(f"{r['title']} {r['summary']}" for r in releases[:3]).lower()
            matched = [k for k in keywords if k.lower() in blob][:8]
            alerts.append(
                {
                    "id": str(item.get("id") or ""),
                    "name": str(item.get("name") or item.get("repo") or ""),
                    "repo": str(item.get("repo") or ""),
                    "currentBaseline": str(item.get("currentBaseline") or ""),
                    "hardwareProfile": str(item.get("hardwareProfile") or ""),
                    "lastSeenTag": last_seen,
                    "latestTag": latest["tag"],
                    "isNewSinceLastReport": is_new,
                    "matchedFocusKeywords": matched,
                    "recentReleases": releases[:3],
                }
            )
        return raw, alerts

    def _mark_repo_watches_seen(self, watches_raw: list[dict[str, Any]], alerts: list[dict[str, Any]]) -> None:
        if not watches_raw or not alerts:
            return
        latest_by_id = {a["id"]: a["latestTag"] for a in alerts if a.get("id") and a.get("latestTag")}
        if not latest_by_id:
            return
        now_str = time.strftime("%Y-%m-%d %H:%M:%S")
        changed = False
        for item in watches_raw:
            wid = str(item.get("id") or "")
            if wid in latest_by_id:
                if item.get("lastSeenTag") != latest_by_id[wid] or not item.get("lastCheckedAt"):
                    item["lastSeenTag"] = latest_by_id[wid]
                    item["lastCheckedAt"] = now_str
                    changed = True
        if not changed:
            return
        watch_path = self.data_dir / "repo_watches.json"
        try:
            tmp = watch_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(watches_raw, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(watch_path)
        except Exception:
            pass

    @staticmethod
    def _parse_iso_ts(iso: Any) -> float | None:
        s = str(iso or "").strip()
        if not s:
            return None
        try:
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            return datetime.fromisoformat(s).timestamp()
        except Exception:
            return None

    def _collect_agy_env_changes(self) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        """Zero-token check of local AGY model families, quota pool structure, and unexpected/early resets vs saved snapshot."""
        try:
            proc = subprocess.run(
                [self._find_agy(), "-p", "/usage", "--output-format", "json", "--print-timeout", "10s"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
                **_popen_kwargs(),
            )
            raw_out = (proc.stdout or "").strip()
            if not raw_out:
                return None, None
            parsed = json.loads(raw_out)
            groups = ((parsed.get("command") or {}).get("data") or {}).get("groups") or []
            if not groups:
                return None, None
        except Exception:
            return None, None

        now_ts = time.time()
        cur_groups: list[str] = []
        cur_models: list[str] = []
        pool_summary: list[dict[str, Any]] = []
        cur_pools_map: dict[str, dict[str, Any]] = {}
        for grp in groups:
            gname = str(grp.get("name") or "").strip()
            if gname:
                cur_groups.append(gname)
            desc = str(grp.get("description") or "")
            if "Models within this group:" in desc:
                part = desc.split("Models within this group:", 1)[1].strip()
                for m in part.split(","):
                    ms = m.strip()
                    if ms and ms not in cur_models:
                        cur_models.append(ms)
            weekly = next((b for b in (grp.get("buckets") or []) if b.get("window") == "weekly"), None)
            frac = weekly.get("remaining_fraction") if isinstance(weekly, dict) else None
            w_pct = round(float(frac) * 100.0, 1) if isinstance(frac, (int, float)) else None
            w_reset = str(weekly.get("reset_time") or "").strip() if isinstance(weekly, dict) else ""
            w_reset_ts = self._parse_iso_ts(w_reset)
            is_epoch = bool(w_reset_ts is not None and w_reset_ts <= 86400)
            entry = {
                "group": gname,
                "weeklyPct": w_pct,
                "weeklyResetTime": w_reset or None,
                "isUnusedEpoch": is_epoch,
            }
            pool_summary.append(entry)
            if gname:
                cur_pools_map[gname] = {
                    "weeklyPct": w_pct,
                    "weeklyResetTime": w_reset or None,
                }

        current_snap = {
            "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            "groups": cur_groups,
            "models": cur_models,
            "pools": cur_pools_map,
        }
        snap_path = self.data_dir / "agy_env_snapshot.json"
        prev_groups: list[str] = []
        prev_models: list[str] = []
        prev_pools_map: dict[str, dict[str, Any]] = {}
        if snap_path.is_file():
            try:
                prev = json.loads(snap_path.read_text(encoding="utf-8"))
                prev_groups = [str(x) for x in (prev.get("groups") or []) if str(x).strip()]
                prev_models = [str(x) for x in (prev.get("models") or []) if str(x).strip()]
                raw_pp = prev.get("pools")
                if isinstance(raw_pp, dict):
                    prev_pools_map = {str(k): v for k, v in raw_pp.items() if isinstance(v, dict)}
            except Exception:
                pass

        added_models = [m for m in cur_models if m not in prev_models] if prev_models else []
        removed_models = [m for m in prev_models if m not in cur_models] if prev_models else []
        added_groups = [g for g in cur_groups if g not in prev_groups] if prev_groups else []
        removed_groups = [g for g in prev_groups if g not in cur_groups] if prev_groups else []

        # Detect unexpected early resets, blank-bucket rebuilds (Epoch 0), scheduled resets, or sudden quota jumps
        quota_pool_events: list[dict[str, Any]] = []
        for gname, cur_p in cur_pools_map.items():
            prev_p = prev_pools_map.get(gname)
            if not isinstance(prev_p, dict):
                continue
            prev_pct = prev_p.get("weeklyPct")
            cur_pct = cur_p.get("weeklyPct")
            prev_reset = str(prev_p.get("weeklyResetTime") or "").strip()
            cur_reset = str(cur_p.get("weeklyResetTime") or "").strip()
            prev_ts = self._parse_iso_ts(prev_reset)
            cur_ts = self._parse_iso_ts(cur_reset)
            prev_is_epoch = bool(prev_ts is not None and prev_ts <= 86400)
            cur_is_epoch = bool(cur_ts is not None and cur_ts <= 86400)
            pct_delta = (
                round(float(cur_pct) - float(prev_pct), 1)
                if isinstance(prev_pct, (int, float)) and isinstance(cur_pct, (int, float))
                else None
            )

            # Ignore normal first-use activation (unused 1970-01-01 bucket starting its countdown)
            if prev_is_epoch and not cur_is_epoch and (pct_delta is None or pct_delta <= 5.0):
                continue

            reset_changed = bool(prev_reset and cur_reset and prev_reset != cur_reset)
            if reset_changed:
                # Was resetTime changed BEFORE the previous scheduled deadline (or wiped to Epoch 0)?
                if cur_is_epoch or (prev_ts is not None and not prev_is_epoch and prev_ts > now_ts + 3600):
                    quota_pool_events.append(
                        {
                            "group": gname,
                            "kind": "early_reset",
                            "prevWeeklyPct": prev_pct,
                            "curWeeklyPct": cur_pct,
                            "pctDelta": pct_delta,
                            "prevResetTime": prev_reset,
                            "curResetTime": cur_reset,
                            "note": "未到原定週期即提前重置／重建（請留意官方是否調整額度池容量或暗改偷縮，待小帳本實測對照）",
                        }
                    )
                elif (pct_delta is not None and pct_delta >= 10.0) or (
                    prev_ts is not None and prev_ts <= now_ts + 3600 and isinstance(cur_pct, (int, float)) and cur_pct >= 90.0
                ):
                    quota_pool_events.append(
                        {
                            "group": gname,
                            "kind": "scheduled_reset",
                            "prevWeeklyPct": prev_pct,
                            "curWeeklyPct": cur_pct,
                            "pctDelta": pct_delta,
                            "prevResetTime": prev_reset,
                            "curResetTime": cur_reset,
                            "note": "週期滿期正常重置回血",
                        }
                    )
            elif pct_delta is not None and pct_delta >= 10.0:
                quota_pool_events.append(
                    {
                        "group": gname,
                        "kind": "quota_jump",
                        "prevWeeklyPct": prev_pct,
                        "curWeeklyPct": cur_pct,
                        "pctDelta": pct_delta,
                        "prevResetTime": prev_reset or None,
                        "curResetTime": cur_reset or None,
                        "note": "同週期內週額度異常大幅回補／跳漲（請留意官方配額異動或調整）",
                    }
                )

        has_changes = bool(
            added_models or removed_models or added_groups or removed_groups or quota_pool_events
        )

        env_info = {
            "hasChanges": has_changes,
            "isFirstSnapshot": not bool(prev_models or prev_groups),
            "addedModels": added_models,
            "removedModels": removed_models,
            "addedQuotaPools": added_groups,
            "removedQuotaPools": removed_groups,
            "quotaPoolEvents": quota_pool_events,
            "currentQuotaPools": pool_summary,
            "currentModels": cur_models,
        }
        return current_snap, env_info

    def _save_agy_env_snapshot(self, snap: dict[str, Any] | None) -> None:
        if not snap:
            return
        snap_path = self.data_dir / "agy_env_snapshot.json"
        try:
            tmp = snap_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(snap, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(snap_path)
        except Exception:
            pass

    def _resolve_news_model(self, task: dict[str, Any], wday: int) -> str:
        """Strictly allow only Strata (0-quota), 4H, and 4N for morning news."""
        raw = str(task.get("model") or "").strip().lower()
        explicit_single = bool(task.get("forceModel") or task.get("reportSuffix") or task.get("pinModel"))
        if raw not in NEWS_ALLOWED_MODELS:
            return "local:strata" if explicit_single else NEWS_WEEKLY_HOSTS[wday]
        if explicit_single or raw in ("gemini-4-hydrogen", "gemini-4-neon"):
            return raw
        if task.get("autoRotate", True):
            return NEWS_WEEKLY_HOSTS[wday]
        return raw

    def _pick_news_topics(self, yday: int) -> tuple[list[str], str | None]:
        """Keep core topics while rotating 1 surprise branch/corner from the Memory Starfield."""
        topics = self._memory.get_recommended_news_topics()
        core = topics[:2]
        candidates: list[str] = [t for t in topics[2:] if t and t not in core]
        try:
            graph = self._memory.get_graph()
            for node in graph.get("nodes") or []:
                if not isinstance(node, dict) or str(node.get("status") or "active").lower() == "superseded":
                    continue
                if node.get("category") == "news":
                    continue
                for tag in node.get("tags") or []:
                    ts = str(tag).strip()
                    if len(ts) >= 2 and ts not in INTERNAL_MEMORY_SKIP_TAGS and ts not in core and ts not in candidates:
                        candidates.append(ts)
        except Exception:
            pass
        surprise = candidates[yday % len(candidates)] if candidates else None
        search_topics = [*core, *([surprise] if surprise else topics[2:3])]
        return search_topics, surprise

    def _load_recent_news_keys(self, days: int = 7) -> tuple[set[str], set[str], list[dict[str, str]]]:
        hist_path = self.data_dir / "news_history.json"
        cutoff = time.time() - days * 86400
        kept: list[dict[str, str]] = []
        seen_links: set[str] = set()
        seen_titles: set[str] = set()
        if hist_path.is_file():
            try:
                raw = json.loads(hist_path.read_text(encoding="utf-8"))
                if isinstance(raw, list):
                    for entry in raw:
                        if not isinstance(entry, dict):
                            continue
                        ts = float(entry.get("ts") or 0)
                        if ts and ts < cutoff:
                            continue
                        kept.append(entry)
                        if entry.get("link"):
                            seen_links.add(str(entry["link"]).strip())
                        if entry.get("titleKey"):
                            seen_titles.add(str(entry["titleKey"]).strip())
            except Exception:
                pass
        return seen_links, seen_titles, kept

    def _save_recent_news_keys(self, prev_entries: list[dict[str, str]], used_items: list[dict[str, str]]) -> None:
        hist_path = self.data_dir / "news_history.json"
        now_ts = int(time.time())
        today_str = time.strftime("%Y-%m-%d")
        existing_links = {str(e.get("link") or "").strip() for e in prev_entries}
        existing_titles = {str(e.get("titleKey") or "").strip() for e in prev_entries}
        merged = list(prev_entries)
        for it in used_items[:40]:
            link = str(it.get("link") or "").strip()
            tkey = _norm_news_title_key(str(it.get("title") or ""))
            if not tkey and not link:
                continue
            if (link and link in existing_links) or (tkey and tkey in existing_titles):
                continue
            merged.append({"date": today_str, "ts": now_ts, "titleKey": tkey, "link": link})
            if link:
                existing_links.add(link)
            if tkey:
                existing_titles.add(tkey)
        try:
            tmp = hist_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(merged[-240:], ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(hist_path)
        except Exception:
            pass

    def _run_news_digest(self, task: dict[str, Any]) -> tuple[str, str]:
        now_tm = time.localtime()
        wday = now_tm.tm_wday
        yday = now_tm.tm_yday
        theme_cfg = NEWS_DAILY_THEMES.get(wday, NEWS_DAILY_THEMES[0])
        topics, surprise_topic = self._pick_news_topics(yday)

        q_agy = urllib.parse.quote('("Google Antigravity" OR "Varun Mohan" OR "Gemini 4 Carbon") when:7d')
        q_ai = urllib.parse.quote('("Claude 5.5" OR "Claude Opus 5.5" OR "Claude Sonnet 5.5" OR "Gemini 4") when:7d')
        feeds: list[tuple[str, str, int]] = [
            ("Google科技頭條", "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=zh-TW&gl=TW&ceid=TW:zh-Hant", 6),
            ("iThome資安開發", "https://www.ithome.com.tw/rss", 5),
            (
                "EN:Antigravity/Gemini",
                f"https://news.google.com/rss/search?q={q_agy}&hl=en-US&gl=US&ceid=US:en",
                4,
            ),
            (
                "EN:Claude/AI模型快訊",
                f"https://news.google.com/rss/search?q={q_ai}&hl=en-US&gl=US&ceid=US:en",
                4,
            ),
            *theme_cfg.get("extraFeeds", []),
        ]
        for idx, topic in enumerate(topics[:3]):
            q = urllib.parse.quote(f"{topic} when:7d")
            src_label = f"星海驚喜:{topic[:12]}" if surprise_topic and topic == surprise_topic and idx == 2 else f"貓貓自選:{topic[:12]}"
            feeds.append(
                (
                    src_label,
                    f"https://news.google.com/rss/search?q={q}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant",
                    4,
                )
            )

        raw_collected: list[dict[str, str]] = []
        seen_batch: set[str] = set()
        for src_name, url, lim in feeds:
            for item in _fetch_rss_items(url, src_name, limit=lim):
                key = _norm_news_title_key(item["title"])
                if key and key not in seen_batch:
                    seen_batch.add(key)
                    raw_collected.append(item)
        for paper in _fetch_hf_papers(limit=int(theme_cfg.get("hfPapers") or 0)):
            key = _norm_news_title_key(paper["title"])
            if key and key not in seen_batch:
                seen_batch.add(key)
                raw_collected.append(paper)

        hist_links, hist_titles, hist_entries = self._load_recent_news_keys(days=7)
        fresh_items: list[dict[str, str]] = []
        repeat_items: list[dict[str, str]] = []
        for it in raw_collected:
            lk = str(it.get("link") or "").strip()
            tk = _norm_news_title_key(str(it.get("title") or ""))
            if (lk and lk in hist_links) or (tk and tk in hist_titles):
                repeat_items.append(it)
            else:
                fresh_items.append(it)
        collected = fresh_items if len(fresh_items) >= 14 else (fresh_items + repeat_items[: max(0, 18 - len(fresh_items))])
        dedup_skipped = max(0, len(raw_collected) - len(fresh_items))

        watches_raw, watch_alerts = self._collect_repo_watch_updates()
        env_snap, env_info = self._collect_agy_env_changes()

        today_str = time.strftime("%Y-%m-%d", now_tm)
        ts_tag = time.strftime("%Y-%m-%d_%H%M", now_tm)
        suffix = re.sub(r"[^a-zA-Z0-9_-]", "", str(task.get("reportSuffix") or ""))[:24]
        report_file = f"news_{ts_tag}_{suffix}.md" if suffix else f"news_{ts_tag}.md"
        if (self.reports_dir / report_file).exists():
            report_file = f"news_{time.strftime('%Y-%m-%d_%H%M%S')}{('_' + suffix) if suffix else ''}.md"
        used_model = self._resolve_news_model(task, wday)

        if not collected and not watch_alerts and not env_info:
            md = f"# 📰 {today_str} 貓貓早報\n\n> 今日無法連線至 RSS 新聞源，請稍後重試。\n"
        else:
            host_id, persona, host_voice = NEWS_HOST_META.get(used_model, NEWS_HOST_META["local:strata"])
            cohost_choices = [m for m in NEWS_ALLOWED_MODELS if m != used_model]
            cohost_model = cohost_choices[yday % len(cohost_choices)]
            _, cohost_name, cohost_voice = NEWS_HOST_META[cohost_model]

            radar_block = ""
            radar_section_rule = ""
            if watch_alerts or env_info:
                radar_payload: dict[str, Any] = {}
                if watch_alerts:
                    radar_payload["repoWatches"] = watch_alerts
                if env_info:
                    radar_payload["agyEnvChanges"] = env_info
                radar_block = (
                    "\n\n以下是主人專屬的「系統與專案追蹤雷達」（0-Token 本機模型選單/額度池異動偵測 ＋ GitHub Releases Atom）：\n"
                    f"{json.dumps(radar_payload, ensure_ascii=False)}\n"
                )
                radar_section_rule = (
                    "3. **🔔 系統與專案雷達（AGY 模型／額度池 ＋ Strata & DSH）**"
                    "（僅在 `agyEnvChanges.hasChanges=true` 或 `isNewSinceLastReport=true` 時大聲叫主人並準確列出增減項目；"
                    "若 `agyEnvChanges.quotaPoolEvents` 非空，務必通報額度池重置或異常跳漲明細，遇到 `early_reset`/`quota_jump` 更要提醒主人留意官方是否暗改容量、等小帳本實測對照；"
                    "若均為 false／無新發版，嚴禁誤報為新增或移除，只需用 1~2 行簡潔確認目前穩定與最新版號即可）\n"
                )

            if wday == 5:
                layout_rules = (
                    f"# 📰 {today_str} 貓貓週末速讀（值班編輯：{persona} ｜ 企劃：{theme_cfg['theme']}）\n"
                    "1. **☕ 週末 2 分鐘速讀卡片**（精選 3~4 則最有趣或真正緊要的消息，每則一句話看懂＋附原始連結，絕不說教長篇大論）\n"
                    "2. **🎈 科學／ACG／生活冷知識彩蛋**（1~2 則輕鬆新奇的泛科學或科技趣味消息＋副駕一句插嘴）\n"
                    f"{radar_section_rule}"
                    "4. **💡 週末咖啡小語**"
                )
            elif wday == 4:
                layout_rules = (
                    f"# 📰 {today_str} 週五雙貓漫才早報（主編：{persona} × 副駕：{cohost_name}）\n"
                    "1. **🎤 週五雙貓頭條漫才**（挑 3 則最值得看的新聞，用主編與副駕一搭一唱吐槽對話感整理重點＋附原始連結）\n"
                    "2. **🤖 AI 開發前線 ＋ 週末鬆口氣**（2~3 則 AI/開發消息 ＋ 1~2 則泛科學或 ACG 趣味話題＋連結）\n"
                    f"{radar_section_rule}"
                    "4. **🐾 星海驚喜挑燈看**（含記憶星海隨機主題 1~2 則＋推薦理由）\n"
                    "5. **🎉 週五收工小語**"
                )
            else:
                closing_rule = (
                    "5. **💡 週日主編收尾與提問**（結尾務必附上『🐾 本週貓貓想問主人的 1 個小問題』）"
                    if wday == 6
                    else "5. **💡 主編收尾**（用今日值班貓貓的口吻留一句收尾或腦洞小思考）"
                )
                layout_rules = (
                    f"# 📰 {today_str} 貓貓精選日報（值班編輯：{persona} ｜ 今日主題：{theme_cfg['theme']}）\n"
                    "1. **🔥 今日焦點 Top 3**（挑 3 則最值得關注的重點，每則 1~2 句白話解讀＋附原始超連結；英文請翻成自然繁中）\n"
                    f"2. **✨ 今日特別企劃：{theme_cfg['theme']}**（依「{theme_cfg['format']}」撰寫，涵蓋工程師社群/論文/開發/趣味新訊，挑 3~4 則重點＋連結）\n"
                    f"{radar_section_rule}"
                    f"4. **🐾 星海驚喜角落**（2~3 則推薦，特別照顧今日星海驚喜主題「{surprise_topic or topics[-1]}」＋附推薦理由）\n"
                    f"{closing_rule}"
                )

            prompt = (
                f"你是主人的早報值班編輯 {persona}（說話風格：{host_voice}）。今天是 {today_str}。\n"
                f"今天特別搭配的副駕是 {cohost_name}（風格：{cohost_voice}）。\n"
                f"今日企劃方向：**{theme_cfg['theme']}**（版型：{theme_cfg['format']}）\n"
                f"風格指引：{theme_cfg['styleHint']}\n"
                f"主人核心與驚喜關注方向：{', '.join(topics)}（今日驚喜抽卡：{surprise_topic or '隨機探索'}）\n"
                f"額外備註：{task.get('prompt') or '無'}\n\n"
                "規則提醒：\n"
                "- 全文務必使用標準台灣繁體中文，嚴禁混入簡體字。\n"
                "- 嚴格只使用下方 JSON 清單內的真實新聞、標題與超連結，不可捏造連結。\n"
                f"- 報告中請至少穿插 1 次副駕插嘴區塊（格式：`> 💬 **{cohost_name.split('（')[0]} 插嘴：** ...`），增加雙貓互動感。\n"
                "- 副駕插嘴必須符合副駕自己的真實身分與立場（雲端 Gemini 模型絕不可自稱「本地派」，本地模型不可自稱雲端；且 4N／4H／4C／4A／Strata 都是自家姊妹，評論同系列模型時請自然親切、不可出戲）。\n"
                "- 嚴格以每則新聞的 pubDate 發布時間為準，不可把超過數週的舊聞包裝成今日剛發布的新消息。\n"
                "- 避免千篇一律的公關腔，像貓貓姐妹在幫熟悉的主人精選早報一樣親切好讀。\n\n"
                "以下是已完成 7 天去重過濾的最新新聞候選清單（已盡量避開前幾天看過的新聞）：\n"
                f"{json.dumps(collected[:32], ensure_ascii=False)}"
                f"{radar_block}\n\n"
                "請用繁體中文輸出結構清晰的 Markdown 早報：\n"
                f"{layout_rules}"
            )
            try:
                md, used_model = self._call_fast_llm(
                    prompt,
                    preferred_model=used_model,
                    job_label=f"📰 早報({theme_cfg['theme']})",
                    fallback_chain=("gemini-4-hydrogen", "gemini-4-neon"),
                )
            except Exception:
                # Zero-LLM resilient fallback
                lines = [
                    f"# 📰 {today_str} 貓貓早報（純 RSS 快速版 · {theme_cfg['theme']}）",
                    "",
                    f"- 值班編輯：{persona} ｜ 今日主題：{theme_cfg['theme']}",
                    f"- 貓貓自選關注方向：{' / '.join(topics)}",
                    "",
                ]
                if env_info and env_info.get("hasChanges"):
                    lines.append("## 🔔 AGY 本機模型／額度池異動")
                    if env_info.get("addedModels"):
                        lines.append(f"- 新增模型：{', '.join(env_info['addedModels'])}")
                    if env_info.get("removedModels"):
                        lines.append(f"- 移除模型：{', '.join(env_info['removedModels'])}")
                    if env_info.get("removedQuotaPools") or env_info.get("addedQuotaPools"):
                        lines.append(
                            f"- 額度池變動：新增 {env_info.get('addedQuotaPools') or '無'} / 移除 {env_info.get('removedQuotaPools') or '無'}"
                        )
                    for ev in env_info.get("quotaPoolEvents") or []:
                        lines.append(
                            f"- ⚡ 額度池異動（{ev.get('kind')}）**{ev.get('group')}**：{ev.get('prevWeeklyPct')}% → {ev.get('curWeeklyPct')}%（{ev.get('note')}）"
                        )
                    lines.append("")
                if watch_alerts:
                    lines.append("## 🔔 主人專屬專案追蹤（Strata & DSH）")
                    for w in watch_alerts:
                        badge = "🆕 " if w.get("isNewSinceLastReport") else ""
                        rel0 = (w.get("recentReleases") or [{}])[0]
                        lines.append(
                            f"- {badge}**{w['name']}**：目前基準 `{w['currentBaseline']}` → 最新 [{w['latestTag']}]({rel0.get('link', '')})（命中關鍵字：{', '.join(w.get('matchedFocusKeywords') or []) or '無'}）"
                        )
                    lines.append("")
                for it in collected[:24]:
                    lines.append(f"- **[{it['source']}]** [{it['title']}]({it['link']})")
                md = "\n".join(lines) + "\n"

        (self.reports_dir / report_file).write_text(md, encoding="utf-8")
        if not task.get("drySnapshot"):
            self._mark_repo_watches_seen(watches_raw, watch_alerts)
            self._save_agy_env_snapshot(env_snap)
            self._save_recent_news_keys(hist_entries, collected[:28])

        # Also plant/update today's news star in the Memory Starfield!
        try:
            top_line = next((ln.strip() for ln in md.splitlines() if ln.strip().startswith("-") or ln.strip().startswith("1.")), f"{today_str} 每日早報已整理完成")
            self._memory.upsert_node(
                {
                    "id": f"news_{today_str.replace('-', '')}",
                    "label": f"{today_str} 早報亮點",
                    "summary": f"主題：{theme_cfg['theme']}。方向：{', '.join(topics[:3])}。{top_line[:110]}",
                    "category": "news",
                    "importance": 0.65,
                    "tags": ["每日早報", "新聞", *topics[:2]],
                }
            )
        except Exception:
            pass
        return report_file, (
            f"已由 {used_model} 以「{theme_cfg['theme']}」整理 {len(collected)} 則（避開近7天重複 {dedup_skipped} 則）+ {len(watch_alerts)} 專案追蹤 → {report_file}"
        )

    def _execute_task(self, task: dict[str, Any], trigger: str) -> dict[str, Any]:
        tid = task["id"]
        today = time.strftime("%Y-%m-%d")
        now_iso = time.strftime("%Y-%m-%d %H:%M:%S")
        status_msg = "done"
        report_file = ""
        ok = True
        try:
            kind = task.get("kind")
            if kind == "news_digest":
                report_file, status_msg = self._run_news_digest(task)
            elif kind == "auto_dream":
                dream_model = task.get("model") or "gemini-4-neon"
                res = self._memory._run_dream_sync(trigger=trigger, only_if_new=(trigger == "cron"), model=dream_model)
                if res.get("skipped"):
                    status_msg = "無新對話，跳過"
                elif res.get("ok"):
                    d = res.get("dream") or {}
                    status_msg = f"[{d.get('model', dream_model)}] " + d.get("journal", "AutoDream 完成")[:110]
                    report_file = f"dream_{time.strftime('%Y-%m-%d_%H%M')}.md"
                    (self.reports_dir / report_file).write_text(
                        f"# 🌙 {today} AutoDream 夢境日記\n\n"
                        f"- 執行模型：{d.get('model', dream_model)} ｜ 觸發方式：{trigger}\n"
                        f"- 掃描對話數：{d.get('scannedSessions', 0)}\n"
                        f"- 更新記憶星：{d.get('touchedCount', 0)} ｜ 淘汰合併：{d.get('removedCount', 0)}\n\n"
                        f"## 夢境摘記\n{d.get('journal', '')}\n",
                        encoding="utf-8",
                    )
                else:
                    ok = False
                    status_msg = str(res.get("error") or "AutoDream 失敗")
            elif kind == "cat_diary":
                if self._personas is None:
                    raise RuntimeError("PersonaEngine 尚未初始化")
                cat_id = str(task.get("catId") or "").strip().lower()
                if not cat_id and tid.startswith("cat_diary_"):
                    cat_id = tid[len("cat_diary_") :]
                res = self._personas.write_diary_sync(
                    cat_id,
                    trigger=trigger,
                    override_model=task.get("model") or None,
                )
                if res.get("ok"):
                    hc_tag = " · 🗜️已趁熱瘦身(保留近3篇原文)" if res.get("hotCompacted") else ""
                    status_msg = f"[{res.get('model')}] {res.get('title', '已完成今日日記')} ({res.get('mood', '')}){hc_tag}"
                else:
                    ok = False
                    status_msg = str(res.get("error") or "寫日記失敗")
            elif kind == "bedtime_chat":
                if self._personas is None:
                    raise RuntimeError("PersonaEngine 尚未初始化")
                res = self._personas.run_bedtime_chat_sync(
                    trigger=trigger,
                    extra_topic=str(task.get("prompt") or "").strip(),
                )
                if res.get("ok"):
                    report_file = str(res.get("file") or "")
                    status_msg = str(res.get("status") or f"已完成睡前茶話會 → {report_file}")
                else:
                    ok = False
                    status_msg = str(res.get("error") or "睡前茶話會失敗")
            elif kind == "ops_audit":
                if self._ops is None:
                    raise RuntimeError("OpsEngine 尚未初始化")
                res = self._ops.run_audit(trigger=trigger, auto_rotate=True)
                if res.get("ok"):
                    report_file = str(res.get("file") or "")
                    status_msg = str(res.get("status") or f"已完成 0-Token 巡檢 → {report_file}")
                else:
                    ok = False
                    status_msg = str(res.get("error") or "系統巡檢失敗")
            else:
                out, used_m = self._call_fast_llm(
                    task.get("prompt") or task.get("name") or "請回報今日重點",
                    preferred_model=task.get("model") or "gemini-4-hydrogen",
                )
                report_file = f"job_{tid}_{time.strftime('%Y-%m-%d_%H%M')}.md"
                (self.reports_dir / report_file).write_text(
                    f"# ⏰ {task.get('name')} ({today} · {used_m})\n\n{out}\n",
                    encoding="utf-8",
                )
                status_msg = f"已由 {used_m} 產出 {report_file}"
        except Exception as exc:
            ok = False
            status_msg = f"失敗：{exc}"
        finally:
            with self._lock:
                self._running_ids.discard(tid)
                for t in self._tasks:
                    if t["id"] == tid:
                        t["lastRunDate"] = today
                        t["lastRunAt"] = now_iso
                        t["lastStatus"] = status_msg[:160]
                        if report_file:
                            t["lastReport"] = report_file
                        break
                self._save_tasks_locked()
            snap = self.list_tasks()
            self._broadcast("schedule_update", snap)
            if report_file:
                self._broadcast("report_ready", {"taskId": tid, "file": report_file, "name": task.get("name")})
        return {"ok": ok, "taskId": tid, "status": status_msg, "report": report_file}
