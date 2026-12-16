"""Chrome DevTools HTTP client, target normalizer, and session pool."""

from __future__ import annotations

import contextlib
import ipaddress
import json
import os
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .transport import CDPSession

DEFAULT_CDP_URL = os.environ.get("CDP_URL", "http://127.0.0.1:9222").rstrip("/")

CDP_DENY = frozenset({
    "Browser.close",
    "Browser.crash",
    "Browser.crashGpuProcess",
    "SystemLog.enable",
})

DENIED_URL_HOSTS = frozenset({"gemini.google.com"})


def check_url_allowed(url: str) -> None:
    """Block configured blacklisted domains (extend via CDP_URL_DENY; clear defaults via CDP_URL_DENY_CLEAR=1)."""
    raw = (url or "").strip()
    if not raw or raw == "about:blank":
        return
    parsed = urllib.parse.urlparse(raw if "://" in raw else f"https://{raw}")
    host = (parsed.hostname or "").lower()
    extra = {x.strip().lower() for x in os.environ.get("CDP_URL_DENY", "").split(",") if x.strip()}
    base = frozenset() if os.environ.get("CDP_URL_DENY_CLEAR", "").strip() == "1" else DENIED_URL_HOSTS
    blocked = base | extra
    for bad in blocked:
        if host == bad or host.endswith("." + bad) or bad in raw.lower():
            raise PermissionError(
                f"BLOCKED URL ({bad}): domain is in CDP_URL_DENY / blocked list"
            )


def _probe_endpoint(base_url: str, path: str, timeout: float = 2.5) -> dict[str, Any]:
    """Two-stage probe separating DNS name resolution from TCP/HTTP reachability and idle state."""
    parsed = urllib.parse.urlparse(base_url)
    host = parsed.hostname or ""
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    out: dict[str, Any] = {"url": base_url, "host": host, "port": port}
    if not host:
        out.update({"status": "invalid_url", "ok": False})
        return out

    is_ip = False
    try:
        ipaddress.ip_address(host)
        is_ip = True
    except ValueError:
        pass
    out["is_ip"] = is_ip

    t0 = time.monotonic()
    resolved_ip = host
    if not is_ip:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
            resolved_ip = infos[0][4][0] if infos else host
            out["resolved_ip"] = resolved_ip
        except Exception as exc:
            out.update({
                "status": "dns_error",
                "ok": False,
                "error": repr(exc)[:160],
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
            })
            return out

    try:
        with socket.create_connection((resolved_ip, port), timeout=timeout):
            out["tcp_ok"] = True
    except Exception as exc:
        out.update({
            "status": "unreachable",
            "ok": False,
            "tcp_ok": False,
            "error": repr(exc)[:160],
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
        })
        return out

    req = urllib.request.Request(base_url.rstrip("/") + path, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000).decode("utf-8", "replace")
            out["http_status"] = resp.status
            try:
                out["body"] = json.loads(raw) if raw.strip() else {}
            except Exception:
                out["body_raw"] = raw[:200]
            out["ok"] = True
    except urllib.error.HTTPError as exc:
        out["http_status"] = exc.code
        out["ok"] = False
        out["status"] = "http_error"
    except Exception as exc:
        out["ok"] = False
        out["status"] = "unreachable"
        out["error"] = repr(exc)[:160]
    out["elapsed_ms"] = int((time.monotonic() - t0) * 1000)
    return out


def normalize_tab(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize DevTools /json/list and Target.getTargets payloads."""
    tid = str(raw.get("id") or raw.get("targetId") or "")
    return {
        "id": tid,
        "type": str(raw.get("type") or ""),
        "title": str(raw.get("title") or ""),
        "url": str(raw.get("url") or ""),
        "ws_url": str(raw.get("webSocketDebuggerUrl") or ""),
    }


class BrowserClient:
    """Thread-safe manager for Chrome DevTools targets and pooled CDP sessions."""

    def __init__(self, cdp_url: str | None = None, follow: bool | None = None) -> None:
        self.cdp_url = (cdp_url or DEFAULT_CDP_URL).rstrip("/")
        if follow is None:
            self.follow = os.environ.get("CDP_FOLLOW", "0") == "1"
        else:
            self.follow = follow
        self._lock = threading.Lock()
        self._sessions: dict[str, CDPSession] = {}
        self._browser_session: CDPSession | None = None

    def devtools(self, path: str, method: str = "GET", timeout: float = 8.0) -> Any:
        url = self.cdp_url + path
        req = urllib.request.Request(url, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read(2_000_000).decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            return {"http_error": exc.code, "body": exc.read(4096).decode("utf-8", "replace")[:200]}
        except Exception as exc:
            raise RuntimeError(f"Cannot reach Chrome DevTools at {self.cdp_url}: {exc!r}") from exc

        if not raw.strip():
            return {"empty": True}
        try:
            return json.loads(raw)
        except Exception:
            return {"raw": raw[:200]}

    def version_info(self) -> dict[str, Any]:
        res = self.devtools("/json/version")
        return res if isinstance(res, dict) else {}

    def get_browser_session(self) -> CDPSession | None:
        with self._lock:
            if self._browser_session is not None and not self._browser_session.closed:
                return self._browser_session
            if self._browser_session is not None:
                self._browser_session.close()
                self._browser_session = None

        info = self.version_info()
        ws_url = info.get("webSocketDebuggerUrl")
        if not ws_url:
            return None
        sess = CDPSession(ws_url, timeout=15.0)
        with self._lock:
            self._browser_session = sess
        return sess

    def list_tabs(self, include_all: bool = False) -> list[dict[str, Any]]:
        raw = self.devtools("/json/list")
        if not isinstance(raw, list):
            raise RuntimeError(f"Unexpected /json/list response: {raw!r}")
        tabs = [normalize_tab(t) for t in raw]
        if include_all:
            return tabs
        return [t for t in tabs if t["type"] == "page"]

    def front_tabs(self) -> list[dict[str, Any]]:
        visible: list[dict[str, Any]] = []
        for tab in self.list_tabs():
            if not tab["ws_url"]:
                continue
            try:
                sess = self.get_session(tab)
                state = sess.evaluate("document.visibilityState", timeout=3.0)
                if state == "visible":
                    visible.append(tab)
            except Exception:
                continue
        return visible

    def pick_tab(
        self,
        tab_hint: str | None = None,
        *,
        action: str = "",
        activate: bool | None = None,
        require_explicit: bool = False,
    ) -> dict[str, Any]:
        hint = (tab_hint or "").strip()
        if require_explicit and not hint:
            raise ValueError(f"Action '{action}' requires an explicit 'tab' id or URL fragment")

        pages = self.list_tabs()
        if not pages:
            raise RuntimeError("No open page tabs found in Chrome")

        chosen: dict[str, Any] | None = None
        if hint:
            h_low = hint.lower()
            for t in pages:
                if t["id"].lower().startswith(h_low):
                    chosen = t
                    break
            if chosen is None:
                for t in pages:
                    if h_low in t["url"].lower() or h_low in t["title"].lower():
                        chosen = t
                        break
            if chosen is None:
                preview = ", ".join(f"{t['id'][:8]}:{t['url'][:40]}" for t in pages[:8])
                raise RuntimeError(f"No tab matches {hint!r} (open: {preview})")
        else:
            vis = self.front_tabs()
            chosen = vis[0] if vis else pages[0]

        should_activate = self.follow if activate is None else activate
        if should_activate and action not in ("tabs", "front", "close_tab", "activate"):
            try:
                self.devtools("/json/activate/" + chosen["id"])
            except Exception:
                pass

        return chosen

    def get_session(self, tab: dict[str, Any], timeout: float = 30.0) -> CDPSession:
        ws_url = tab.get("ws_url") or ""
        if not ws_url:
            raise RuntimeError(f"Tab {tab.get('id')} has no webSocketDebuggerUrl")
        key = f"{tab['id']}|{ws_url[-24:]}"

        with self._lock:
            existing = self._sessions.get(key)
            if existing is not None:
                if not existing.closed:
                    try:
                        existing.evaluate("1", timeout=3.0)
                        return existing
                    except Exception:
                        pass
                existing.close()
                self._sessions.pop(key, None)

        sess = CDPSession(ws_url, timeout=timeout)
        with self._lock:
            self._sessions[key] = sess
        return sess

    def drop_tab_sessions(self, tab_id: str) -> None:
        prefix = f"{tab_id}|"
        with self._lock:
            keys = [k for k in self._sessions if k.startswith(prefix)]
            victims = [self._sessions.pop(k) for k in keys]
        for sess in victims:
            sess.close()

    def open_tab(
        self,
        url: str = "about:blank",
        activate: bool = False,
        new_window: bool = False,
        width: int = 1280,
        height: int = 800,
    ) -> dict[str, Any]:
        target_url = (url or "about:blank").strip()
        check_url_allowed(target_url)
        tid: str | None = None

        bsess = self.get_browser_session()
        if bsess is not None:
            try:
                params: dict[str, Any] = {
                    "url": target_url,
                    "background": not activate,
                }
                if new_window:
                    params["newWindow"] = True
                    params["width"] = max(320, int(width))
                    params["height"] = max(240, int(height))
                res = bsess.call("Target.createTarget", params, timeout=10.0)
                tid = res.get("targetId")
            except Exception:
                tid = None

        if tid:
            frag = target_url.split("?", 1)[0][:60]
            for _ in range(10):
                pages = self.list_tabs()
                for t in pages:
                    if t["id"] == tid:
                        if activate:
                            self.devtools("/json/activate/" + tid)
                        return t
                if frag and frag != "about:blank":
                    for t in pages:
                        if t["url"].startswith(frag):
                            if activate:
                                self.devtools("/json/activate/" + t["id"])
                            return t
                time.sleep(0.15)

        encoded = urllib.parse.quote(target_url, safe="")
        raw = None
        for method in ("PUT", "GET"):
            res = self.devtools(f"/json/new?url={encoded}", method=method)
            if isinstance(res, dict) and res.get("webSocketDebuggerUrl"):
                raw = res
                break

        if raw is None:
            raise RuntimeError(f"Failed to create new tab for {target_url}")

        tab = normalize_tab(raw)
        if target_url and target_url != "about:blank":
            sess = self.get_session(tab)
            sess.call("Page.navigate", {"url": target_url}, timeout=15.0)
        if activate and tab["id"]:
            self.devtools("/json/activate/" + tab["id"])
        return tab

    def close_tab(self, tab_hint: str) -> dict[str, Any]:
        tab = self.pick_tab(tab_hint, action="close_tab", activate=False, require_explicit=True)
        self.drop_tab_sessions(tab["id"])
        res = self.devtools("/json/close/" + tab["id"])
        return {"closed": True, "id": tab["id"], "url": tab["url"], "result": res}

    def close_child_tabs(self, opener_tab_id: str) -> list[str]:
        """Close popup/target=_blank child tabs spawned by opener_tab_id without touching user tabs."""
        closed: list[str] = []
        bsess = self.get_browser_session()
        if bsess is None or not opener_tab_id:
            return closed
        try:
            targets = (bsess.call("Target.getTargets", timeout=5.0) or {}).get("targetInfos") or []
        except Exception:
            return closed
        for info in targets:
            if info.get("type") != "page":
                continue
            tid = str(info.get("targetId") or "")
            if not tid or tid == opener_tab_id:
                continue
            if str(info.get("openerId") or "") == opener_tab_id:
                try:
                    self.drop_tab_sessions(tid)
                    self.devtools("/json/close/" + tid)
                    closed.append(tid)
                except Exception:
                    pass
        return closed

    @contextlib.contextmanager
    def temp_tab(
        self,
        url: str = "about:blank",
        *,
        activate: bool = False,
        new_window: bool = False,
        width: int = 1280,
        height: int = 800,
        cleanup_popups: bool = True,
    ):
        """Open a temporary tab (or isolated background window) and guarantee cleanup on exit."""
        tab = self.open_tab(
            url=url,
            activate=activate,
            new_window=new_window,
            width=width,
            height=height,
        )
        tid = tab["id"]
        try:
            yield tab
        finally:
            if cleanup_popups:
                self.close_child_tabs(tid)
            try:
                self.close_tab(tid)
            except Exception:
                self.drop_tab_sessions(tid)

    def activate_tab(self, tab_hint: str) -> dict[str, Any]:
        tab = self.pick_tab(tab_hint, action="activate", activate=False, require_explicit=True)
        res = self.devtools("/json/activate/" + tab["id"])
        return {"activated": True, "id": tab["id"], "url": tab["url"], "title": tab["title"], "result": res}

    def health(self, bridge_url: str | None = None, timeout: float = 2.5) -> dict[str, Any]:
        """Run two-stage (DNS-vs-IP + HTTP) health probe separating idle from unreachable."""
        chrome = _probe_endpoint(self.cdp_url, "/json/version", timeout=timeout)
        if chrome.get("ok"):
            ver = chrome.pop("body", {})
            chrome["browser"] = ver.get("Browser", "") if isinstance(ver, dict) else ""
            try:
                pages = self.list_tabs()
                chrome["page_tabs"] = len(pages)
                chrome["status"] = "ok_active" if pages else "ok_idle"
            except Exception as exc:
                chrome["status"] = "ok_idle"
                chrome["tabs_error"] = repr(exc)[:120]

        res: dict[str, Any] = {"chrome": chrome}
        if bridge_url:
            br = _probe_endpoint(bridge_url, "/healthz", timeout=timeout)
            if br.get("http_status") == 404:
                br = _probe_endpoint(bridge_url, "/health", timeout=timeout)
            if br.get("ok") and isinstance(br.get("body"), dict):
                body = br["body"]
                seen_s = body.get("agent_seen_s")
                connected = bool(body.get("runner_connected")) or (
                    isinstance(seen_s, (int, float)) and seen_s <= 60
                )
                br["status"] = "ok_active" if connected else "ok_idle_no_runner"
            elif br.get("http_status") == 404:
                br["status"] = "ok_no_health_route"
            res["bridge"] = br
        return res

    def close_all(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
            bsess = self._browser_session
            self._browser_session = None
        for sess in sessions:
            sess.close()
        if bsess is not None:
            bsess.close()
