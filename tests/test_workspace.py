import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock
from app.workspaces import WorkspaceManager
from app.providers.acp_client import AcpProcess
from app.providers import sessions_index as index


class HomeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.ws = WorkspaceManager(self.root / "data", self.root / "homes")

    def test_new_session_per_provider(self):
        seen = set()
        for provider, sid in [('agy', 'first'), ('codex', 'first'), ('codex', 'second'), ('strata', 'third')]:
            folder = self.ws.new_home(provider)
            self.assertNotIn(folder, seen)
            seen.add(folder)
            name = "GEMINI.md" if provider == "agy" else "AGENTS.md"
            self.assertEqual([p.name for p in folder.iterdir()], [name])
            self.assertIn("對話工作區", (folder / name).read_text(encoding="utf-8"))
            self.ws.bind_home(provider, sid, folder)
            self.assertEqual(str(folder), self.ws.get_session_cwd(provider, sid, str(self.root)))
        reload = WorkspaceManager(self.root / "data", self.root / "homes")
        self.assertEqual(self.ws.bindings(), reload.bindings())

    def test_no_silent_retarget(self):
        folder = self.ws.new_home("codex")
        self.ws.bind_home("codex", "a", folder)
        with self.assertRaises(ValueError):
            self.ws.bind_home("codex", "b", folder)
        folder.rename(folder.with_name("missing"))
        with self.assertRaises(ValueError):
            self.ws.get_session_cwd("codex", "a", str(self.root))

    def test_legacy_and_external(self):
        project = self.root / "external"
        project.mkdir()
        self.ws.create_workspace(path=str(project), kind="external")
        data = self.ws._load()
        data["sessionBindings"]["old"] = str(project)
        self.ws._save(data)
        self.assertEqual(str(project), self.ws.get_session_cwd("agy", "old"))
        self.ws.remove_workspace(str(project))
        self.assertEqual(list(project.iterdir()), [])

    def test_load_failure_is_not_new(self):
        proc = AcpProcess("codex")
        proc.ensure_started = Mock()
        proc.rpc = Mock(side_effect=RuntimeError("occupied"))
        with self.assertRaisesRegex(RuntimeError, "occupied"):
            proc.open_session(str(self.root), "old")
        self.assertEqual([c.args[0] for c in proc.rpc.call_args_list], ["session/load"])

    def test_permissions(self):
        proc = AcpProcess("codex")
        proc._send_raw = Mock()
        events = []
        proc._listeners.append(events.append)
        proc._handle_permission(7, {"options": [{"kind": "allow_always", "optionId": "unsafe"},
                                                {"kind": "allow_once", "optionId": "once"}]})
        proc._send_raw.assert_not_called()
        token = events[0]["requestId"]
        proc.answer_permission(token, True)
        self.assertEqual(proc._send_raw.call_args.args[0]["result"]["outcome"]["optionId"], "once")
        with self.assertRaises(ValueError):
            proc.answer_permission(token, True)
        proc._handle_permission(8, {"options": [{"kind":"allow_always", "optionId":"unsafe"}]})
        self.assertEqual(proc._send_raw.call_args.args[0]["result"]["outcome"]["outcome"], "cancelled")

    def test_native_process_cwd(self):
        script = """
import sys,json,os
for line in sys.stdin:
    msg=json.loads(line)
    if msg['method'] in ('session/load','session/new'):
        assert os.path.samefile(msg['params']['cwd'],os.getcwd())
    print(json.dumps(dict(id=msg['id'],result=dict(sessionId='session'))),flush=True)
"""
        for provider in ["codex","agy"]:
            proc = AcpProcess(provider)
            folder = self.ws.new_home(provider)
            with patch("app.providers.acp_client._build_cmd",return_value=[sys.executable,"-I","-B","-u","-c",script]):
                try:
                    info = proc.open_session(str(folder), "session" if provider=="agy" else "")
                    self.assertEqual(info["sessionId"],"session")
                finally:
                    if proc.proc:
                        proc.proc.stdin.close()
                        proc.proc.wait(timeout=5)
                        proc.proc.stdout.close()

    def test_reverse_utf8_fragments(self):
        f = self.root / "test"
        records = [b"x", ("繁體"*150000).encode(), b"last"]
        f.write_bytes(b"\n".join(records))
        self.assertEqual(list(index._reverse_records(f)), records[::-1])

    def test_tail_and_stats(self):
        f = self.root / "rollout-2026-example.jsonl"
        with f.open("w", encoding="utf8") as h:
            def put(kind, **payload):
                print(json.dumps(dict(type=kind,payload=payload), ensure_ascii=False),file=h)
            for i in range(48):
                put("response_item",type="message",role="user",content=f"問題{i}")
                put("response_item",type="function_call",call_id=str(i),name="read")
                put("response_item",type="function_call_output",call_id=str(i),output="好")
                put("response_item",type="message",role="assistant",content=f"回答{i}")
            put("event_msg",type="token_count",info={"last_token_usage":{"total_tokens":120,"input_tokens":100,"cached_input_tokens":50}})
            h.write('{"type":')
        with patch.object(index,"CODEX_SESSIONS_ROOT",self.root):
            m, stats = index.read_codex_history("example",36)
            self.assertEqual((len(m),m[0]["text"],m[-1]["text"]),(36,"問題30","回答47"))
            self.assertEqual(m[-1]["tools"][0]["rawOutput"],"好")
            self.assertTrue(stats["hasMore"])
            self.assertEqual(stats["cacheHitPct"],50)
            self.assertIsNone(index._find_codex_rollout("ample"))
            self.assertEqual(index.read_codex_history("example",120)[1]["totalMessages"],96)
