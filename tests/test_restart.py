"""Exercise the launcher's handover with disposable directories and ports."""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import urllib.request
from app import desktop, restart


class Restart(unittest.TestCase):
    def test_console_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            shim = Path(tmp) / "codex.cmd"
            shim.touch()
            with patch.object(os, "get_exec_path", return_value=[".", tmp]):
                self.assertEqual(desktop._console_cli("codex"), shim)
                shim.with_suffix(".exe").touch()
                self.assertEqual(desktop._console_cli("codex"), shim.with_suffix(".exe"))

    def test_other_listener(self):
        with socket.socket() as sock, tempfile.TemporaryDirectory() as tmp:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            def factory():
                with socket.socket() as other:
                    other.bind(sock.getsockname())
            with self.assertRaises(SystemExit):
                restart.bind(factory, Path(tmp)/"missing", True)
            with socket.create_connection(sock.getsockname(), 2):
                conn, _ = sock.accept()
                conn.close()

    def test_busy(self):
        class Fake:
            count = 0
            def handle_request(self):
                nonlocal request
                self.count += 1
                if self.count == 2:
                    self_test.assertFalse(request.exists())
                    raise StopIteration
                request = marker.with_name(marker.name + "-" + marker.read_text() + ".request")
                request.touch()
        self_test = self
        request = None
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp)/"marker"
            with restart.gate.work(), self.assertRaises(StopIteration):
                restart.serve(Fake(), marker, lambda: False)
            with self.assertRaises(StopIteration):
                restart.serve(Fake(), marker, lambda: True)
            self.assertFalse(restart.gate.draining)

    def test_handover(self):
        with tempfile.TemporaryDirectory() as folder, socket.socket() as s:
            root = Path(folder)
            shutil.copytree(Path(__file__).resolve().parents[1]/"app", root/"app",
                            ignore=shutil.ignore_patterns("__pycache__"))
            s.bind(("127.0.0.1",0))
            port = s.getsockname()[1]
            s.close()
            marker = root/"data"/f".restart-{port}"
            env = {k:v for k,v in os.environ.items()
                   if k.upper() in {"SYSTEMROOT","WINDIR","SYSTEMDRIVE","COMSPEC"}}
            env.update(HOME=folder, USERPROFILE=folder, CODEX_HOME=folder,
                       AGY_WEBUI_NO_OPEN="1", PATH=folder)
            procs = []
            try:
                previous = ""
                for flags in ([], ["--restart"]):
                    proc = subprocess.Popen([sys.executable, "-S","-B","-X","utf8","app/server.py",
                                             "--port",str(port), *flags],cwd=root,env=env)
                    procs.append(proc)
                    for _ in range(250):
                        self.assertIsNone(proc.poll())
                        try:
                            token = marker.read_text()
                            if token and token != previous:
                                previous = token
                                break
                        except OSError:
                            pass
                        time.sleep(.05)
                    else:
                        self.fail("no new instance")
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    with opener.open(f"http://127.0.0.1:{port}/api/health",timeout=3) as r:
                        self.assertEqual(r.status, 200)
                        r.read()
                self.assertEqual(procs[0].wait(timeout=4), 0)
            finally:
                for proc in procs:
                    if proc.poll() is None:
                        proc.terminate()
                    proc.wait(timeout=5)
