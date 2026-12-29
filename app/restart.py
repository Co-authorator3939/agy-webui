"""Cooperative same-install restart. Never look up or terminate a PID."""
from contextlib import contextmanager
import errno
from functools import wraps
import os
import re
import secrets
import threading
import time


class Gate:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.draining = False

    @contextmanager
    def work(self):
        with self.lock:
            accepted = not self.draining
            if accepted:
                self.active += 1
        try:
            yield accepted
        finally:
            if accepted:
                with self.lock:
                    self.active -= 1

    def mutation(self, fn):
        @wraps(fn)
        def wrapper(handler):
            with self.work() as accepted:
                if accepted:
                    return fn(handler)
                handler.close_connection = True
                handler._send_json({"ok": False, "error": "工作台重啟中，請稍後再試"}, 503)
        return wrapper


gate = Gate()


def bind(factory, marker, restart):
    try:
        return factory()
    except OSError as exc:
        if not restart or exc.errno not in (errno.EADDRINUSE, errno.EACCES):
            raise
    try:
        token = marker.read_text(encoding="ascii")
    except (OSError, UnicodeError):
        token = ""
    if not re.fullmatch("[a-f0-9]{32}", token):
        raise SystemExit("此連接埠沒有同目錄的可交接服務。請核對版本和連接埠。")
    request = marker.with_name(marker.name + "-" + token + ".request")
    try:
        request.touch(exist_ok=False)
    except FileExistsError:
        raise SystemExit("已有重啟請求，請稍候。")
    deadline = time.monotonic() + 10
    try:
        while time.monotonic() < deadline:
            time.sleep(.1)
            if request.exists():
                continue
            if marker.exists():
                raise SystemExit("未重啟。請等工作及排程結束，清空佇列並關閉手機入口。")
            try:
                return factory()
            except OSError as exc:
                if exc.errno not in (errno.EADDRINUSE, errno.EACCES):
                    raise
        raise SystemExit("等待重啟逾時。請檢查原視窗及連接埠。")
    finally:
        request.unlink(missing_ok=True)


def serve(server, marker, busy):
    token = secrets.token_hex(16)
    request = marker.with_name(marker.name + "-" + token + ".request")
    tmp = marker.with_name(marker.name + "-" + token + ".tmp")
    with tmp.open("x", encoding="ascii") as f:
        f.write(token)
    os.replace(tmp, marker)
    server.timeout = .3
    try:
        while True:
            server.handle_request()
            if not request.exists():
                continue
            with gate.lock:
                try:
                    fresh = 0 <= time.time() - request.stat().st_mtime < 5
                    if fresh and not gate.active and not busy():
                        marker.unlink()
                        gate.draining = True
                        return
                except FileNotFoundError:
                    continue
                finally:
                    request.unlink(missing_ok=True)
    finally:
        marker.unlink(missing_ok=True)
