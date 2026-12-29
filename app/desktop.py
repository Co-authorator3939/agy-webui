"""Windows-only interactions initiated by the local user."""
import ctypes
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

_auth_lock = threading.Lock()
_console = None


def _open_in_cdp(url: str, marker: str, cdp_url: str | None = None) -> str | None:
    """Open or activate `url` inside an isolated CDP Chrome instance (e.g. 127.0.0.1:9222) if online."""
    base = (cdp_url if cdp_url is not None else os.environ.get("AGY_CDP_URL", "http://127.0.0.1:9222")).strip().rstrip("/")
    if not base or base.lower() in ("0", "off", "false", "none"):
        return None
    target = urllib.parse.urlsplit(url)
    if not target.netloc:
        return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"{base}/json/list", timeout=0.45) as resp:
            tabs = json.loads(resp.read().decode("utf-8", errors="replace"))
        if isinstance(tabs, list):
            for tab in tabs:
                if not isinstance(tab, dict) or tab.get("type") != "page":
                    continue
                t_url = urllib.parse.urlsplit(str(tab.get("url") or ""))
                if t_url.scheme == target.scheme and t_url.netloc.lower() == target.netloc.lower():
                    tid = str(tab.get("id") or "").strip()
                    if tid:
                        with opener.open(f"{base}/json/activate/{urllib.parse.quote(tid, safe='')}", timeout=0.45) as r:
                            r.read()
                    return str(tab.get("title") or "AGY Workspace")
        launch_url = f"{url}#launch={marker}"
        new_ep = f"{base}/json/new?{urllib.parse.quote(launch_url, safe='')}"
        try:
            req = urllib.request.Request(new_ep, data=b"", method="PUT")
            with opener.open(req, timeout=0.6) as resp:
                created = json.loads(resp.read().decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as exc:
            if exc.code != 405:
                raise
            with opener.open(new_ep, timeout=0.6) as resp:
                created = json.loads(resp.read().decode("utf-8", errors="replace"))
        tid = str((created or {}).get("id") or "").strip() if isinstance(created, dict) else ""
        if tid:
            try:
                with opener.open(f"{base}/json/activate/{urllib.parse.quote(tid, safe='')}", timeout=0.45) as r:
                    r.read()
            except OSError:
                pass
        return marker + " "
    except (OSError, ValueError, urllib.error.URLError):
        return None


def _console_cli(provider):
    # npm installs a .cmd shim. Only run the fixed CLI name and fixed verbs.
    for directory in os.get_exec_path():
        if not Path(directory).is_absolute():
            continue
        for suffix in (".exe", ".cmd"):
            path = Path(directory) / (provider + suffix)
            if path.is_file() and (suffix == ".exe" or not any(c in str(path) for c in '%!&^|<>')):
                return path
    return None


def account_console(provider, action):
    """Only launch an interactive, fixed CLI flow. No credentials pass through HTTP."""
    global _console
    if provider not in ("agy", "codex") or action not in ("login", "switch", "status"):
        raise ValueError("不支援的登入操作")
    if sys.platform != "win32":
        raise ValueError("請於 Windows 開啟原生登入")
    with _auth_lock:
        if _console and _console.poll() is None:
            raise ValueError("請先完成已開啟的帳號操作")
        # Only search absolute PATH entries, never the session's working directory.
        exe = _console_cli(provider)
        if not exe:
            raise ValueError(f"找不到 {provider} CLI")
        _console = subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()),
                                     str(exe), action], cwd=Path.home(),
                                    creationflags=subprocess.CREATE_NEW_CONSOLE)


def interactive(exe, action):
    name = Path(exe).stem.lower()
    if name not in ("agy", "codex") or action not in ("login", "switch", "status"):
        return
    try:
        print(f"{name} 原生帳號管理 · 本機共用帳號")
        if action == "switch":
            print("切換會先登出，可能影響其他工作台及正在執行的 CLI。關閉視窗可取消。")
            if input("確認已停止相關任務，輸入 SWITCH 繼續 > ").strip() != "SWITCH":
                return
            if subprocess.call([exe, "logout"]):
                print("登出未完成，已停止。")
                return
        args = [exe, "login"]
        if action == "status":
            args.append("--status" if name == "agy" else "status")
        result = subprocess.call(args)
        if result:
            print("請核對上方 CLI 回應，未確認登入成功。")
        elif action != "status":
            print("登入完成。工作台已啟動的引擎可能仍使用舊帳號，請在任務結束後重啟新版。")
    finally:
        input("按 Enter 關閉此視窗。")


def open_workspace(url, *, prefer_cdp=False):
    """Ask Windows to foreground only the window displaying this startup tab."""
    marker = "AGY-" + secrets.token_hex(8)
    if sys.platform != "win32":
        if prefer_cdp and _open_in_cdp(url, marker):
            return True
        return webbrowser.open(url)
    from ctypes import wintypes
    title_hint = _open_in_cdp(url, marker) if prefer_cdp else None
    if not title_hint:
        webbrowser.open(url + "#launch=" + marker, new=2)
        title_hint = marker + " "
    user = ctypes.WinDLL("user32")
    user.SetForegroundWindow.argtypes = [wintypes.HWND]
    user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user.IsIconic.argtypes = [wintypes.HWND]
    found = []
    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        title = ctypes.create_unicode_buffer(256)
        user.GetWindowTextW(hwnd, title, len(title))
        val = title.value
        if val.startswith(marker + " ") or (title_hint != marker + " " and title_hint in val):
            found.append(hwnd)
            return False
        return True
    for _ in range(30):
        time.sleep(.15)
        user.EnumWindows(visit, 0)
        if found:
            hwnd = found[0]
            if user.IsIconic(hwnd):
                user.ShowWindow(hwnd, 9)
            user.SetForegroundWindow(hwnd)
            return
    print("若瀏覽器未切到前景，請直接開啟 " + url, flush=True)


if __name__ == "__main__" and len(sys.argv) == 3:
    interactive(*sys.argv[1:])
