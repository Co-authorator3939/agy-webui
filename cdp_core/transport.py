"""Pure-stdlib RFC6455 WebSocket client and thread-safe CDP session."""

from __future__ import annotations

import base64
import collections
import hashlib
import json
import os
import queue
import socket
import struct
import threading
import time
import uuid
from typing import Any, Callable


class WS:
    """Minimal RFC6455 WebSocket client with fragmented frame reassembly."""

    GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    def __init__(self, url: str, timeout: float = 30.0) -> None:
        if not url.startswith("ws://"):
            raise ValueError(f"Unsupported WebSocket URL (expected ws://): {url}")
        hostport, _, path = url[5:].partition("/")
        host, _, port_str = hostport.partition(":")
        port = int(port_str or 80)

        self.s = socket.create_connection((host, port), timeout=timeout)
        self.s.settimeout(timeout)
        self._send_lock = threading.Lock()
        self._closed = False
        self.buf = b""

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET /{path} HTTP/1.1\r\n"
            f"Host: {hostport}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.s.sendall(req)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.s.recv(4096)
            if not chunk:
                self.close()
                raise RuntimeError("WebSocket handshake closed unexpectedly")
            buf += chunk
            if len(buf) > 65536:
                self.close()
                raise RuntimeError("WebSocket handshake header exceeds 64KB limit")

        head, _, extra = buf.partition(b"\r\n\r\n")
        head_text = head.decode("latin1")
        status_line = head_text.split("\r\n", 1)[0]
        if " 101" not in status_line:
            self.close()
            raise RuntimeError(f"WebSocket handshake failed: {status_line}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + self.GUID).encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept not in head_text:
            self.close()
            raise RuntimeError("Invalid Sec-WebSocket-Accept header")

        self.buf = extra
        self.s.settimeout(None)

    def _read_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise RuntimeError("WebSocket socket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        length = len(payload)
        header = bytes([0x80 | opcode])
        if length < 126:
            header += bytes([0x80 | length])
        elif length < 65536:
            header += bytes([0x80 | 126]) + struct.pack(">H", length)
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", length)
        with self._send_lock:
            if self._closed:
                raise RuntimeError("WebSocket already closed")
            self.s.sendall(header + mask + masked)

    def send(self, text: str) -> None:
        self._send_frame(0x1, text.encode("utf-8"))

    def recv(self) -> str:
        """Read a complete WebSocket text/binary message, reassembling fragments."""
        fragments: list[bytes] = []
        collecting = False

        while True:
            b0, b1 = self._read_exact(2)
            fin = bool(b0 & 0x80)
            op = b0 & 0x0F
            masked = bool(b1 & 0x80)
            length = b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read_exact(8))[0]
            if length > 64 * 1024 * 1024:
                raise RuntimeError(f"WebSocket frame too large ({length} bytes)")

            mask_key = self._read_exact(4) if masked else None
            data = self._read_exact(length)
            if mask_key is not None:
                data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))

            if op == 0x9:  # Ping -> Pong
                try:
                    self._send_frame(0xA, data)
                except Exception:
                    pass
                continue
            if op == 0xA:  # Pong
                continue
            if op == 0x8:  # Close
                raise RuntimeError("WebSocket closed by peer")

            if op in (0x1, 0x2):
                if fin and not collecting:
                    return data.decode("utf-8", "replace")
                fragments = [data]
                collecting = True
            elif op == 0x0:
                if not collecting:
                    continue
                fragments.append(data)
            else:
                continue

            if fin and collecting:
                return b"".join(fragments).decode("utf-8", "replace")

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.s.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.s.close()
        except Exception:
            pass


class CDPSession:
    """Thread-safe CDP session backed by a dedicated daemon reader thread."""

    def __init__(self, ws_url: str, timeout: float = 30.0) -> None:
        self.session_id = uuid.uuid4().hex[:12]
        self.ws_url = ws_url
        self.ws = WS(ws_url, timeout=timeout)
        self._id_lock = threading.Lock()
        self._mid = 0
        self._pending: dict[int, queue.Queue[dict[str, Any]]] = {}

        self._ev_cond = threading.Condition()
        self._events: collections.deque[tuple[int, float, str, dict[str, Any]]] = (
            collections.deque(maxlen=1000)
        )
        self._event_seq = 0
        self._closed = False
        self._close_reason: str | None = None

        self._reader = threading.Thread(target=self._reader_loop, daemon=True)
        self._reader.start()

    @property
    def closed(self) -> bool:
        return self._closed

    def _reader_loop(self) -> None:
        reason = "closed"
        try:
            while not self._closed:
                raw = self.ws.recv()
                msg = json.loads(raw)
                mid = msg.get("id")
                if mid is not None:
                    with self._id_lock:
                        waiter = self._pending.get(mid)
                    if waiter is not None:
                        try:
                            waiter.put_nowait(msg)
                        except queue.Full:
                            pass
                elif "method" in msg:
                    with self._ev_cond:
                        self._event_seq += 1
                        self._events.append(
                            (self._event_seq, time.time(), msg["method"], msg.get("params") or {})
                        )
                        self._ev_cond.notify_all()
        except Exception as exc:
            reason = repr(exc)
        finally:
            self._closed = True
            self._close_reason = reason
            with self._id_lock:
                pending = list(self._pending.values())
            for q in pending:
                try:
                    q.put_nowait({"_transport_error": reason})
                except queue.Full:
                    pass
            with self._ev_cond:
                self._ev_cond.notify_all()

    def call(
        self, method: str, params: dict[str, Any] | None = None, timeout: float = 30.0
    ) -> dict[str, Any]:
        if self._closed:
            raise RuntimeError(f"CDP session is closed ({self._close_reason})")

        waiter: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._id_lock:
            self._mid += 1
            mid = self._mid
            self._pending[mid] = waiter

        try:
            self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
            try:
                msg = waiter.get(timeout=timeout)
            except queue.Empty as exc:
                raise TimeoutError(f"CDP call timed out after {timeout}s: {method}") from exc
        finally:
            with self._id_lock:
                self._pending.pop(mid, None)

        if "_transport_error" in msg:
            raise RuntimeError(f"CDP connection lost during {method}: {msg['_transport_error']}")
        if "error" in msg:
            raise RuntimeError("CDP error: " + json.dumps(msg["error"], ensure_ascii=False))
        return msg.get("result") or {}

    def evaluate(
        self, expr: str, await_promise: bool = False, timeout: float = 30.0
    ) -> Any:
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "awaitPromise": await_promise,
                "returnByValue": True,
            },
            timeout=timeout,
        )
        if res.get("exceptionDetails"):
            detail = json.dumps(res["exceptionDetails"], ensure_ascii=False)[:400]
            raise RuntimeError(f"JS exception: {detail}")
        return (res.get("result") or {}).get("value")

    def latest_event_seq(self) -> int:
        with self._ev_cond:
            return self._event_seq

    def _check_session_scope(self, session_id: str | None) -> None:
        if session_id is not None and session_id != self.session_id:
            raise ValueError(
                f"since_seq scoped to closed/previous session {session_id!r}, current is {self.session_id!r}"
            )

    def get_events(
        self, since_seq: int = 0, method_prefix: str = "", session_id: str | None = None
    ) -> list[tuple[int, float, str, dict[str, Any]]]:
        self._check_session_scope(session_id)
        prefix = method_prefix.lower()
        with self._ev_cond:
            return [
                ev
                for ev in self._events
                if ev[0] > since_seq and (not prefix or prefix in ev[2].lower())
            ]

    def wait_event(
        self,
        predicate: Callable[[str, dict[str, Any]], bool],
        since_seq: int = 0,
        timeout: float = 10.0,
        session_id: str | None = None,
    ) -> tuple[int, float, str, dict[str, Any]] | None:
        self._check_session_scope(session_id)
        deadline = time.monotonic() + timeout
        cursor = since_seq
        with self._ev_cond:
            while True:
                for ev in self._events:
                    if ev[0] > cursor:
                        cursor = ev[0]
                        if predicate(ev[2], ev[3]):
                            return ev
                if self._closed:
                    return None
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                self._ev_cond.wait(timeout=remaining)

    def close(self) -> None:
        self._closed = True
        self.ws.close()
        with self._ev_cond:
            self._ev_cond.notify_all()
