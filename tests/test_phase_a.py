"""Phase A regressions: CDP profile routing, Host/Origin/Allowlist security, Junction safety, and process tree reaping."""
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

from app import desktop, workspaces
from app.delivery import Delivery
from app.providers import sessions_index
from app.providers.acp_client import AcpPool, AcpProcess
from app.providers.strata import StrataProvider


class PhaseATests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        paths = patch.multiple(sessions_index, CODEX_SESSIONS_ROOT=self.root / "sessions", BRAIN_ROOT=self.root / "brain",
                               CONVERSATIONS_ROOT=self.root / "conversations")
        paths.start()
        self.addCleanup(paths.stop)
        self.ws = workspaces.WorkspaceManager(self.root / "data", self.root / "homes")
        spec = importlib.util.spec_from_file_location("phase_a_server", Path(workspaces.__file__).with_name("server.py"))
        srv = importlib.util.module_from_spec(spec)
        with patch.object(workspaces, "DATA_DIR", self.root / "data"), patch.object(workspaces, "WorkspaceManager", return_value=self.ws):
            spec.loader.exec_module(srv)
        srv.list_agy_sessions = srv.list_codex_sessions = lambda *_: []
        self.srv = srv
        http = srv.LocalServer(("127.0.0.1", 0), srv.Handler)
        self.port = http.server_port
        self.addCleanup(http.server_close)
        t = threading.Thread(target=http.serve_forever, args=(0.02,), daemon=True)
        t.start()
        self.addCleanup(t.join)
        self.addCleanup(http.shutdown)
        self.addCleanup(lambda: srv._INBOX.close() if srv._INBOX else None)
        self.base = f"http://127.0.0.1:{self.port}"

    def test_cdp_tab_reuse_new_tab_and_offline_fallback(self):
        calls = []

        class FakeOpener:
            def __init__(self, tabs, fail=False, put_405=False):
                self.tabs = tabs
                self.fail = fail
                self.put_405 = put_405

            def open(self, req, timeout=0.5):
                url = req.full_url if isinstance(req, urllib.request.Request) else req
                method = req.get_method() if isinstance(req, urllib.request.Request) else "GET"
                calls.append((method, url))
                if self.fail:
                    raise urllib.error.URLError("cdp offline")
                if url.endswith("/json/list"):
                    return BytesIO(json.dumps(self.tabs).encode("utf-8"))
                if "/json/new?" in url:
                    if method == "PUT" and self.put_405:
                        raise urllib.error.HTTPError(url, 405, "Method Not Allowed", {}, None)
                    return BytesIO(json.dumps({"id": "new-7865"}).encode("utf-8"))
                if "/json/activate/" in url:
                    return BytesIO(b"Target activated")
                raise AssertionError(url)

        # 1. Existing :7865 tab is activated; :8765 daily tab is untouched; no new tab opened
        tabs = [
            {"id": "daily-8765", "type": "page", "url": "http://127.0.0.1:8765/", "title": "AGY Daily"},
            {"id": "v2-7865", "type": "page", "url": "http://127.0.0.1:7865/", "title": "AGY Workspace v0.15.0"},
        ]
        with patch.object(urllib.request, "build_opener", return_value=FakeOpener(tabs)):
            hint = desktop._open_in_cdp("http://127.0.0.1:7865/", "AGY-0123456789abcdef", "http://127.0.0.1:9222")
        self.assertEqual(hint, "AGY Workspace v0.15.0")
        self.assertEqual(calls, [("GET", "http://127.0.0.1:9222/json/list"), ("GET", "http://127.0.0.1:9222/json/activate/v2-7865")])

        # 2. Only :8765 exists -> opens new tab in CDP browser (with PUT -> 405 -> GET fallback)
        calls.clear()
        with patch.object(urllib.request, "build_opener", return_value=FakeOpener(tabs[:1], put_405=True)):
            hint = desktop._open_in_cdp("http://127.0.0.1:7865/", "AGY-0123456789abcdef", "http://127.0.0.1:9222")
        self.assertEqual(hint, "AGY-0123456789abcdef ")
        self.assertEqual([m for m, _ in calls], ["GET", "PUT", "GET", "GET"])
        self.assertTrue(calls[-1][1].endswith("/json/activate/new-7865"))

        # 3. CDP offline -> returns None and open_workspace falls back to webbrowser.open
        with patch.object(urllib.request, "build_opener", return_value=FakeOpener([], fail=True)), \
                patch.object(desktop.webbrowser, "open") as wb_open, \
                patch.object(desktop, "ctypes") as mock_ctypes:
            if sys.platform == "win32":
                user = mock_ctypes.WinDLL.return_value
                user.EnumWindows.side_effect = lambda visit, arg: False
                with patch("builtins.print"), patch.object(desktop.time, "sleep"):
                    desktop.open_workspace("http://127.0.0.1:7865/", prefer_cdp=True)
                wb_open.assert_called_once()

    def test_host_origin_and_allow_host_hardening(self):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def raw_req(path, method="GET", headers=None, body=None):
            req = urllib.request.Request(
                self.base + path,
                data=None if body is None else json.dumps(body).encode("utf-8"),
                headers=headers or {},
                method=method,
            )
            with opener.open(req, timeout=3) as resp:
                return resp.status, resp.read().decode("utf-8")

        # DNS Rebinding Host header rejected on GET / (cannot steal CSRF token) and GET /api/health
        for path in ("/", "/api/health"):
            with self.assertRaises(urllib.error.HTTPError) as cm:
                raw_req(path, headers={"Host": f"evil.rebind.test:{self.port}"})
            self.assertEqual(cm.exception.code, 403)

        # Cross-site Sec-Fetch-Site rejected on API GET
        with self.assertRaises(urllib.error.HTTPError) as cm:
            raw_req("/api/bootstrap", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(cm.exception.code, 403)

        # Bad Origin / null Origin rejected on POST even with valid CSRF token
        for bad_origin in ("http://evil.example.com", "null"):
            with self.assertRaises(urllib.error.HTTPError) as cm:
                raw_req(
                    "/api/activity",
                    method="POST",
                    headers={"X-AGY-Token": self.srv.CSRF_TOKEN, "Origin": bad_origin, "Content-Type": "application/json"},
                    body={"limit": 3},
                )
            self.assertEqual(cm.exception.code, 403)

        # Explicit --allow-host / EXTRA_ALLOWED_HOSTS permits configured LAN hostname
        self.srv.EXTRA_ALLOWED_HOSTS = self.srv._parse_allow_hosts(["mybox.lan"])
        try:
            status, text = raw_req(
                "/api/health",
                headers={"Host": f"mybox.lan:{self.port}", "Origin": f"http://mybox.lan:{self.port}"},
            )
            self.assertEqual(status, 200)
            self.assertTrue(json.loads(text)["ok"])
        finally:
            self.srv.EXTRA_ALLOWED_HOSTS = set()

    def test_workspace_allowlist_blocks_unregistered_directories(self):
        unregistered = self.root / "unregistered_secret"
        unregistered.mkdir()
        (unregistered / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

        for fn in (
            lambda: self.ws.list_tree(str(unregistered)),
            lambda: self.ws.search_files(str(unregistered), "secret"),
            lambda: self.ws.read_file(str(unregistered), "secret.txt"),
            lambda: self.ws.write_file(str(unregistered), "pwn.txt", "x"),
            lambda: self.ws.create_entry(str(unregistered), "", "new.txt"),
        ):
            with self.assertRaises(ValueError):
                fn()

        # HTTP endpoint also rejects unregistered directory
        q = urllib.parse.urlencode({"cwd": str(unregistered), "rel": "secret.txt"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(f"{self.base}/api/workspace/file?{q}", timeout=3)
        self.assertEqual(cm.exception.code, 400)

        # Explicit external registration permits read, and removal immediately revokes access
        created = self.ws.create_workspace(name="ext", path=str(unregistered), kind="external")
        self.assertTrue(created["id"].startswith("ws_") and len(created["id"]) == 13)
        self.assertEqual(self.ws.read_file(str(unregistered), "secret.txt")["content"], "TOP_SECRET")
        self.ws.remove_workspace(str(unregistered))
        with self.assertRaises(ValueError):
            self.ws.read_file(str(unregistered), "secret.txt")

    @unittest.skipUnless(sys.platform == "win32", "Windows NTFS junction test")
    def test_delete_agy_session_never_traverses_ntfs_junction(self):
        victim = self.root / "victim_outside"
        victim.mkdir()
        (victim / "precious.txt").write_text("DO_NOT_DELETE", encoding="utf-8")
        brain = self.root / "brain"
        brain.mkdir(parents=True, exist_ok=True)

        # Top-level junction
        j_top = brain / "junc_session"
        subprocess.run(["cmd", "/c", "mklink", "/J", str(j_top), str(victim)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        sessions_index.delete_agy_session("junc_session")
        self.assertEqual((victim / "precious.txt").read_text(encoding="utf-8"), "DO_NOT_DELETE")

        # Nested junction inside a real session folder
        nested_sess = brain / "nested_session"
        nested_sess.mkdir()
        subprocess.run(["cmd", "/c", "mklink", "/J", str(nested_sess / "sub_junc"), str(victim)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        sessions_index.delete_agy_session("nested_session")
        self.assertEqual((victim / "precious.txt").read_text(encoding="utf-8"), "DO_NOT_DELETE")
        self.assertFalse(nested_sess.exists())

    def test_strata_url_resolution_order(self):
        cfg_dir = self.root / "strata_cfg"
        cfg_dir.mkdir()
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("AGY_LOCAL_LLM_URL", None)
            self.assertEqual(StrataProvider(cfg_dir).base_url, "http://127.0.0.1:8069/v1")
            (cfg_dir / "local_config.json").write_text(json.dumps({"localLlmUrl": "http://10.1.2.3:8069/v1/"}), encoding="utf-8")
            self.assertEqual(StrataProvider(cfg_dir).base_url, "http://10.1.2.3:8069/v1")
            with patch.dict(os.environ, {"AGY_LOCAL_LLM_URL": "http://172.16.5.9:8069/v1/"}):
                self.assertEqual(StrataProvider(cfg_dir).base_url, "http://172.16.5.9:8069/v1")

    def test_delivery_stopping_none_guard_and_acp_stderr_and_tree_reap(self):
        seen_stop = []

        def fake_stream(key, payload, stopping):
            # Simulate active row disappearing mid-turn without raising TypeError
            with box.changed:
                with box.db:
                    box.db.execute("UPDATE turns SET status='done' WHERE session=?", (key,))
            seen_stop.append(stopping())
            yield {"type": "done", "stopReason": "end_turn"}

        box = Delivery(self.root / "d.sqlite3", fake_stream)
        try:
            box.submit("strata:s1", str(self.root), {"messageId": "msg-guard-1", "text": "hi", "images": []})
            with box.changed:
                self.assertTrue(box.changed.wait_for(lambda: not box.workers, timeout=3))
            self.assertEqual(seen_stop, [False])
        finally:
            box.close()
            box.close()  # idempotent second close

        # ACP stderr diagnostic capture when subprocess crashes during initialize
        crash_cli = "import sys; sys.stderr.write('FATAL_TOKEN_EXPIRED\\n'); sys.stderr.flush(); sys.exit(2)"
        proc = AcpProcess("codex")
        with patch("app.providers.acp_client._build_cmd", return_value=[sys.executable, "-I", "-u", "-c", crash_cli]):
            with self.assertRaises(RuntimeError) as cm:
                proc.ensure_started(str(self.root))
            self.assertIn("ACP 連線已中斷", str(cm.exception))
            self.assertIn("FATAL_TOKEN_EXPIRED", proc.recent_stderr())

        # ACP process tree reaping (parent spawns grandchild; close_all kills both)
        pid_file = self.root / "grandchild.pid"
        tree_cli = f"""
import json, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(60)"])
open({str(pid_file)!r}, "w").write(str(child.pid))
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "initialize":
        print(json.dumps({{"id": m["id"], "result": {{}}}}), flush=True)
"""
        pool = AcpPool()
        with patch("app.providers.acp_client._build_cmd", return_value=[sys.executable, "-I", "-u", "-c", tree_cli]):
            worker = pool.get("agy", "tree-test")
            worker.ensure_started(str(self.root))
            for _ in range(40):
                if pid_file.is_file() and pid_file.read_text().strip():
                    break
                time.sleep(0.05)
            grandchild_pid = int(pid_file.read_text().strip())
            pool.close_all()

        # Verify grandchild process is gone
        alive = False
        for _ in range(20):
            if sys.platform == "win32":
                out = subprocess.run(
                    ["tasklist", "/FI", f"PID eq {grandchild_pid}", "/FO", "CSV", "/NH"],
                    capture_output=True,
                    encoding="utf-8",
                    errors="replace",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                ).stdout or ""
                alive = f'"{grandchild_pid}"' in out
            else:
                try:
                    os.kill(grandchild_pid, 0)
                    alive = True
                except OSError:
                    alive = False
            if not alive:
                break
            time.sleep(0.1)
        self.assertFalse(alive, f"Grandchild process {grandchild_pid} leaked after close_all()")
