"""Thin unified ACP (Agent Client Protocol) stdio client for AGY and Codex CLIs.

Does NOT modify underlying harnesses; simply spawns native `agy acp` or
`node codex-acp.mjs` and translates JSON-RPC updates into clean UI events.
"""
from __future__ import annotations

from collections import deque
import ctypes
import json
import os
import queue
import secrets
import shutil
import subprocess
import threading
import time
from .usage import sample
from pathlib import Path
from typing import Any, Callable

from .media import images_in, tool_preview, raster
from .native_codex import NativeCodex

TOOLS = Path(__file__).resolve().parents[2] / "agy_webui" / "tools" / "codex"
CODEX_NODE = TOOLS / "node.exe"
CODEX_ADAPTER = TOOLS / "codex-acp.mjs"


def _attach_kill_on_close_job(proc: subprocess.Popen[Any]) -> int | None:
    """Attach a Win32 Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so child trees never leak."""
    if os.name != "nt":
        return None
    handle = getattr(proc, "_handle", None)
    if not handle:
        return None
    try:
        from ctypes import wintypes

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_ulonglong),
                ("WriteOperationCount", ctypes.c_ulonglong),
                ("OtherOperationCount", ctypes.c_ulonglong),
                ("ReadTransferCount", ctypes.c_ulonglong),
                ("WriteTransferCount", ctypes.c_ulonglong),
                ("OtherTransferCount", ctypes.c_ulonglong),
            ]

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.SetInformationJobObject.restype = wintypes.BOOL
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.AssignProcessToJobObject.restype = wintypes.BOOL
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]

        job = k32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000; JobObjectExtendedLimitInformation = 9
        info.BasicLimitInformation.LimitFlags = 0x2000
        if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            k32.CloseHandle(job)
            return None
        if not k32.AssignProcessToJobObject(job, int(handle)):
            k32.CloseHandle(job)
            return None
        return int(job)
    except Exception:
        return None


def _terminate_proc_tree(proc: subprocess.Popen[Any] | None, job: int | None = None) -> None:
    if os.name == "nt" and job:
        try:
            from ctypes import wintypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            k32.CloseHandle(job)
        except Exception:
            pass
    if proc is None:
        return
    if proc.poll() is None:
        if os.name == "posix":
            import signal
            try:
                if os.getpgid(proc.pid) == proc.pid:
                    os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except Exception:
                pass
        if proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        try:
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except Exception:
                pass


def _build_cmd(provider: str) -> list[str]:
    if provider == "agy":
        exe = shutil.which("agy")
        if not exe:
            raise RuntimeError("找不到系統上的 agy CLI")
        return [exe, "acp"]
    if provider == "codex":
        exe = shutil.which("codex")
        if not exe:
            raise RuntimeError("找不到系統上的 codex CLI")
        mode = os.environ.get("AGY_V2_CODEX_TRANSPORT", "auto")
        if mode not in {"auto", "acp", "native"}:
            raise ValueError("AGY_V2_CODEX_TRANSPORT 應為 auto、acp 或 native")
        if mode != "native":
            node = str(CODEX_NODE) if CODEX_NODE.is_file() else shutil.which("node")
            if node and CODEX_ADAPTER.is_file():
                return [node, str(CODEX_ADAPTER)]
            adapter = shutil.which("codex-acp")
            if adapter:
                return [adapter]
            if mode == "acp":
                raise RuntimeError("找不到 codex-acp 轉接器")
        return [exe, "app-server"]
    raise ValueError(f"不支援的 ACP 引擎：{provider}")


class AcpProcess:
    """Manages one persistent ACP subprocess for a (provider, session_id) pair."""

    def __init__(self, provider: str) -> None:
        self.provider = provider
        self.native = None
        self._stopping = False
        self._account_only = False
        self.proc: subprocess.Popen[str] | None = None
        self._job_handle: int | None = None
        self._stderr_tail: deque[str] = deque(maxlen=32)
        self.session_id: str = ""
        self.cwd: str = ""
        self.config_options: list[dict[str, Any]] = []
        self.access = "ask"
        self._auto_session = None
        self._mode = None
        self._lock = threading.Lock()
        self._next_id = 1
        self._opening = threading.Lock()
        self._turn = threading.Lock()
        self._permissions: dict[str, tuple[Any, Any]] = {}
        self._pending: dict[int, queue.Queue[dict[str, Any]]] = {}
        self._listeners: list[Callable[[dict[str, Any]], None]] = []
        self._alive = False

    def close(self):
        self._alive = False
        job, self._job_handle = self._job_handle, None
        proc, self.proc = self.proc, None
        _terminate_proc_tree(proc, job)

    def ensure_started(self, cwd: str, *, account_only=False) -> None:
        if self.proc is not None and self.proc.poll() is None and self._alive:
            return
        self.session_id = ""
        self.config_options = []
        self._account_only = account_only
        if account_only:
            # A fresh native process sees the current CLI login even when chat uses ACP.
            exe = next((match for folder in os.get_exec_path() if Path(folder).is_absolute()
                        if (match := shutil.which(str(Path(folder) / "codex")))), None)
            if self.provider != "codex" or not exe:
                raise FileNotFoundError("codex")
            cmd = [exe, "app-server"]
        else:
            cmd = _build_cmd(self.provider)
        self.native = NativeCodex(self) if self.provider == "codex" and cmd[1:] == ["app-server"] else None
        self._mode = None
        if self.native:
            self.native.access = self.access
        self._stderr_tail.clear()
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        self.proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env={**os.environ, "AGY_V2_USAGE_SCRIPT": str(Path(__file__).resolve().parents[1] / "session_usage.py")}
                if self.provider == "codex" else None,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=creationflags,
            start_new_session=os.name == "posix",
        )
        self._job_handle = _attach_kill_on_close_job(self.proc)
        self._alive = True
        threading.Thread(target=self._stderr_loop, args=(self.proc,), daemon=True).start()
        threading.Thread(target=self._reader_loop, args=(self.proc,), daemon=True).start()
        params = {"clientInfo": {"name": "agy-webui-v2", "version": "0.15.0"}}
        if not self.native:
            params.update(protocolVersion=1, clientCapabilities={"fs": {"readTextFile": False, "writeTextFile": False}})
        try:
            self.rpc("initialize", params, timeout=5 if account_only else 25)
            if self.native:
                self._send_raw({"method": "initialized"})
        except Exception:
            self.close()
            raise

    def _stderr_loop(self, proc: subprocess.Popen[str]) -> None:
        err = proc.stderr
        if err is None:
            return
        try:
            for line in err:
                s = line.strip()
                if s:
                    self._stderr_tail.append(s[:400])
        except Exception:
            pass
        finally:
            try:
                err.close()
            except Exception:
                pass

    def recent_stderr(self) -> str:
        return "\n".join(self._stderr_tail).strip()

    def _send_raw(self, payload: dict[str, Any]) -> None:
        if not self.proc or not self.proc.stdin:
            raise RuntimeError("ACP 行程未啟動")
        if self.native:
            payload.pop("jsonrpc", None)
        line = json.dumps(payload, ensure_ascii=False)
        with self._lock:
            self.proc.stdin.write(line + "\n")
            self.proc.stdin.flush()

    def rpc(self, method: str, params: dict[str, Any], timeout: float | None = 120.0,
            on_sent: Callable[[], None] | None = None) -> dict[str, Any]:
        with self._lock:
            rid = self._next_id
            self._next_id += 1
            q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
            self._pending[rid] = q
        try:
            self._send_raw({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
            if on_sent:
                on_sent()
            msg = q.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError(f"ACP {method} 逾時")
        finally:
            with self._lock:
                self._pending.pop(rid, None)
        if "error" in msg:
            err = msg["error"]
            raise RuntimeError(err.get("message") if isinstance(err, dict) else str(err))
        return msg.get("result") or {}

    def _emit(self, event: dict[str, Any]) -> None:
        for cb in list(self._listeners):
            try:
                cb(event)
            except Exception:
                pass

    def _handle_permission(self, rid: Any, params: dict[str, Any]) -> None:
        option = next((o.get("optionId") for o in params.get("options") or []
                       if o.get("kind") == "allow_once"), None)
        token = secrets.token_hex(16)
        with self._lock:
            self._permissions[token] = (rid, option)
        if (self._stopping or option is None or not self._listeners or
                params.get("sessionId", self.session_id) != self.session_id):
            self.answer_permission(token, False)
            return
        tool = params.get("toolCall") or {}
        if (self.provider == "agy" and self._auto_session and self._auto_session == self.session_id
                and params.get("sessionId") == self.session_id):
            if self.answer_permission(token, True) and tool.get("toolCallId"):
                self._emit({"type": "tool", "id": tool["toolCallId"], "autoApproved": True})
            return
        self._emit({"type": "permission", "requestId": token,
                    "title": str(tool.get("title") or tool.get("kind") or "未命名工具")[:16000],
                    "kind": str(tool.get("kind") or "")[:40],
                    "reason": str(tool.get("reason") or "")[:1200],
                    "cwd": str(tool.get("cwd") or self.cwd)[:1024],
                    "grantRoot": str(tool.get("grantRoot") or "")[:1024]})

    def _ask_user(self, rid, questions):
        token = secrets.token_hex(16)
        if (not isinstance(questions,list) or not questions or
                any(not isinstance(q,dict) or not isinstance(q.get("id"),str) or q.get("isSecret")
                    for q in questions) or self._stopping):
            self._send_raw({"id":rid,"result":{"answers":{}}})
            return
        with self._lock:
            self._permissions[token] = (rid, {"questions": questions})
        self._emit(dict(type="permission",requestId=token,kind="userInput",questions=questions))

    def answer_permission(self, token: str, allow: bool, answers=None) -> bool:
        with self._lock:
            item = self._permissions.get(token)
            if item and isinstance(item[1],dict):
                questions = item[1]["questions"]
                values = {}
                if allow and not self._stopping:
                    if not isinstance(answers,list) or len(answers)!=len(questions):
                        raise ValueError("請核對提問")
                    for q, text in zip(questions, answers):
                        if not isinstance(text,str) or not text.strip() or len(text)>4096:
                            raise ValueError("請逐題填答或略過")
                        values[q["id"]] = {"answers":[text.strip()]}
                self._permissions.pop(token)
            else:
                self._permissions.pop(token, None)
        if item and isinstance(item[1],dict):
            self._send_raw({"id":item[0],"result":{"answers":values}})
            return bool(values)
        if item is None:
            raise ValueError("權限請求已失效")
        rid, option = item
        if self.native:
            selected = allow and not self._stopping and option is not None
            self.native.answer(rid, selected)
            return selected
        choice = {"outcome": "cancelled"}
        if allow and not self._stopping and option is not None:
            choice = {"outcome": "selected", "optionId": option}
        self._send_raw({"jsonrpc": "2.0", "id": rid, "result": {"outcome": choice}})
        return choice["outcome"] == "selected"

    def _reader_loop(self, proc) -> None:
        assert proc.stdout
        try:
            for line in proc.stdout:
                if proc is not self.proc:
                    return
                s = line.strip()
                if not s:
                    continue
                try:
                    msg = json.loads(s)
                except json.JSONDecodeError:
                    continue
                if "id" in msg and "method" not in msg:
                    with self._lock:
                        q = self._pending.pop(msg["id"], None)
                    if q:
                        q.put(msg)
                    continue
                if self._account_only and "id" not in msg:
                    continue  # Never publish account probe notifications to chat telemetry.
                if self.native:
                    self.native.receive(msg)
                    continue
                method = msg.get("method", "")
                params = msg.get("params") or {}
                if method == "session/request_permission" and "id" in msg:
                    self._handle_permission(msg["id"], params)
                    continue
                if method == "session/update" and params.get("sessionId", self.session_id) == self.session_id:
                    self._translate_update(params.get("update") or {})
        finally:
            with self._lock:
                if proc is not self.proc:
                    return
                self._alive = False
                if self.native:
                    self.native.disconnected()
                tail = self._stderr_tail[-1] if self._stderr_tail else ""
                err_msg = f"ACP 連線已中斷（{tail}）" if tail else "ACP 連線已中斷"
                for q in self._pending.values():
                    q.put({"error": {"message": err_msg}})
                self._pending.clear()
                self._permissions.clear()

    def _translate_update(self, upd: dict[str, Any]) -> None:
        kind = upd.get("sessionUpdate") or upd.get("type") or ""
        if kind == "agent_thought_chunk":
            txt = (upd.get("content") or {}).get("text") or ""
            if txt:
                self._emit({"type": "thought", "text": txt})
        elif kind == "agent_message_chunk":
            images = list(images_in(upd.get("content")))
            if images:
                self._emit({"type": "image", "images": images})
            txt = (upd.get("content") or {}).get("text") or ""
            if txt:
                self._emit({"type": "text", "text": txt})
        elif kind in ("tool_call", "tool_call_update"):
            raw = upd.get("rawOutput")
            images = list(images_in(upd.get("content"))) or list(images_in(raw))
            if not images and isinstance(raw, (dict, str)):
                single = raster(raw.get("result") if isinstance(raw, dict) else raw)
                if single:
                    images.append(single)
            if images:
                self._emit({"type": "image", "images": images})
            self._emit({
                "type": "tool",
                "id": upd.get("toolCallId") or "",
                "title": upd.get("title") or upd.get("kind") or ("工具呼叫" if kind == "tool_call" else None),
                "status": upd.get("status") or ("in_progress" if kind == "tool_call" else None),
                "rawInput": tool_preview(upd.get("rawInput")),
                "rawOutput": "圖片已顯示於對話" if images else tool_preview(raw),
            })
        elif kind == "compaction_update" and upd.get("status") == "completed":
            self._emit({"type": "compacted"})
        elif kind == "usage_update":
            stats = sample(upd.get("used"), upd.get("size"))
            if stats["ctxUsed"] is not None:
                self._emit({"type": "usage", "stats": stats})
        elif kind == "current_mode_update" and self._mode:
            self._mode["currentValue"] = upd.get("currentModeId")
            self._emit({"type": "config", "configOptions": self.config_options})
        elif kind == "config_option_update":
            if isinstance(upd.get("configOptions"), list):
                self._options(upd)
                self._emit({"type": "config", "configOptions": self.config_options})

    def _options(self, result):
        modes = result.get("modes") or {}
        if modes.get("availableModes"):
            self._mode = dict(id="acp_mode", name="模式", currentValue=modes.get("currentModeId"),
                              options=[dict(value=m["id"], name=m.get("name") or m["id"])
                                       for m in modes["availableModes"] if m.get("id")])
        opts = list(result.get("configOptions") or [])
        if self._mode and not any(o.get("category") == "mode" or o.get("id") in ("mode", "acp_mode") for o in opts):
            opts.append(self._mode)
        self.config_options = opts

    def open_session(self, cwd: str, session_id: str = "") -> dict[str, Any]:
        with self._opening:
            if self._alive and self.cwd and Path(self.cwd) != Path(cwd):
                raise ValueError("工作區已變更，拒絕沿用舊行程")
            self.ensure_started(cwd)
            if session_id and self.session_id == session_id:
                return {"sessionId": self.session_id, "configOptions": self.config_options}
            params = {"cwd": cwd, "mcpServers": []}
            if session_id:
                params["sessionId"] = session_id
            res = (self.native.open(cwd, session_id) if self.native else
                   self.rpc("session/load" if session_id else "session/new", params, timeout=35))
            loaded = str(res.get("sessionId") or session_id)
            if not loaded or (session_id and loaded != session_id):
                raise ValueError("CLI 回傳的對話 ID 不符")
            self.session_id = loaded
            self.cwd = cwd
            self._options(res)
            return {"sessionId": loaded, "configOptions": self.config_options}

    def set_config(self, config_id: str, value: str) -> list[dict[str, Any]]:
        if not self.session_id:
            raise RuntimeError("尚未載入對話")
        if self.native:
            self.config_options = self.native.set_config(config_id, value)
            self.access = self.native.access
            return self.config_options
        if config_id == "acp_mode" and self._mode:
            if not any(o["value"] == value for o in self._mode["options"]):
                raise ValueError("引擎未提供這個模式")
            self.rpc("session/set_mode", {"sessionId": self.session_id, "modeId": value}, timeout=15)
            self._mode["currentValue"] = value
            return self.config_options
        res = self.rpc("session/set_config_option", {
            "sessionId": self.session_id,
            "configId": config_id,
            "value": value,
        }, timeout=15)
        if isinstance(res.get("configOptions"), list):
            self._options(res)
        return self.config_options

    def cancel(self) -> None:
        if not self.session_id or not self._alive or not self._turn.locked():
            raise ValueError("目前沒有可停止的回合")
        self._stopping = True
        with self._lock:
            tokens = list(self._permissions)
        for token in tokens:
            try:
                self.answer_permission(token, False)
            except ValueError:
                pass
        if self.native:
            return self.native.cancel()
        self._send_raw({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": self.session_id}})

    def stream_prompt(self, cwd: str, session_id: str, prompt_blocks: list[dict[str, Any]],
                      stopping: Callable[[], bool] = lambda: False, *,
                      auto_approve: bool = False) -> queue.Queue[dict[str, Any]]:
        ev_q: queue.Queue[dict[str, Any]] = queue.Queue()

        def worker() -> None:
            def listener(ev: dict[str, Any]) -> None:
                ev_q.put(ev)

            if not self._turn.acquire(blocking=False):
                ev_q.put({"type": "error", "error": "此對話仍在執行，請稍後再送"})
                return
            self._stopping = False
            opening = True
            try:
                info = self.open_session(cwd, session_id)
                if stopping():
                    terminal = {"type": "done", "stopReason": "cancelled"}
                else:
                    opening = False
                    self._auto_session = session_id if auto_approve else None
                    self._listeners.append(listener)
                    ev_q.put({"type": "meta", "sessionId": info["sessionId"], "configOptions": info["configOptions"]})
                    def sent():
                        ev_q.put({"type": "sent"})
                    if self.native:
                        res = self.native.prompt(prompt_blocks, sent)
                    else:
                        res = self.rpc("session/prompt", {
                            "sessionId": info["sessionId"],
                            "prompt": prompt_blocks,
                        }, timeout=None, on_sent=sent)
                    if not res.get("stopReason"):
                        raise RuntimeError("ACP 未回報停止原因")
                    terminal = {"type": "done", "stopReason": res["stopReason"]}
            except Exception as exc:
                terminal = {"type": "error", "error": str(exc), "failed": opening}
            finally:
                self._auto_session = None
                if listener in self._listeners:
                    self._listeners.remove(listener)
                with self._lock:
                    self._permissions.clear()
                self._turn.release()
            ev_q.put(terminal)

        threading.Thread(target=worker, daemon=True).start()
        return ev_q


class AcpPool:
    """Bounded pool with idle subprocess reaping so agy/codex workers never leak RAM."""

    def __init__(self, max_idle_per_provider: int = 2, idle_ttl_sec: float = 600.0) -> None:
        self._lock = threading.Lock()
        self._procs: dict[tuple[str, str], AcpProcess] = {}
        self._last_used: dict[tuple[str, str], float] = {}
        self._max_idle = max_idle_per_provider
        self._idle_ttl = idle_ttl_sec

    def _kill_proc(self, p: AcpProcess) -> None:
        p.close()

    def close_session(self, provider, sid):
        key = (provider, sid)
        with self._lock:
            p = self._procs.get(key)
            if not p:
                return
            if p._turn.locked() or p._opening.locked():
                raise ValueError("引擎仍在使用這串對話")
            self._procs.pop(key)
            self._last_used.pop(key, None)
            self._kill_proc(p)

    def close_all(self) -> None:
        with self._lock:
            procs = list(self._procs.values())
            self._procs.clear()
            self._last_used.clear()
        for p in procs:
            self._kill_proc(p)

    def reap_idle(self) -> None:
        now = time.time()
        with self._lock:
            stale = [
                k for k, p in self._procs.items()
                if not p._turn.locked() and not p._opening.locked() and (now - self._last_used.get(k, now) > self._idle_ttl)
            ]
            for k in stale:
                p = self._procs.pop(k, None)
                self._last_used.pop(k, None)
                if p:
                    self._kill_proc(p)
            # Enforce cap per provider
            for prov in ("agy", "codex"):
                idle = sorted(
                    [(self._last_used.get(k, 0), k) for k, p in self._procs.items() if k[0] == prov and not p._turn.locked() and not p._opening.locked()],
                    key=lambda x: x[0],
                )
                while len(idle) > self._max_idle:
                    _, old_k = idle.pop(0)
                    p = self._procs.pop(old_k, None)
                    self._last_used.pop(old_k, None)
                    if p:
                        self._kill_proc(p)

    def get(self, provider: str, session_id: str) -> AcpProcess:
        self.reap_idle()
        key = (provider, session_id or "__new__")
        with self._lock:
            proc = self._procs.get(key)
            if proc is None:
                proc = AcpProcess(provider)
                self._procs[key] = proc
            self._last_used[key] = time.time()
            return proc

    def rebind(self, provider: str, old_sid: str, new_sid: str) -> None:
        with self._lock:
            p = self._procs.pop((provider, old_sid), None)
            self._last_used.pop((provider, old_sid), None)
            if p is not None and new_sid:
                self._procs[(provider, new_sid)] = p
                self._last_used[(provider, new_sid)] = time.time()
