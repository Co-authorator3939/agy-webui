"""Synthetic rollouts only. Exercise live/context boundaries without real credentials."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from app import session_usage as usage
from app.providers import sessions_index as index


class SequenceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        folder = self.root / "sessions"
        folder.mkdir()
        self.fp = folder / "rollout-2026-example.jsonl"
        paths = patch.multiple(index, CODEX_SESSIONS_ROOT=folder, BRAIN_ROOT=self.root)
        paths.start()
        self.addCleanup(paths.stop)

    def log(self, *rows):
        with self.fp.open("a", encoding="utf8") as stream:
            for typ, payload in rows:
                print(json.dumps(dict(type=typ, payload=payload)), file=stream)

    def test_codex_order_and_mirrors(self):
        event, item = "event_msg", "response_item"
        first = dict(type="message", role="assistant", content="先🐉")
        echo = dict(type="agent_message", message="先🐉")
        self.log((event, dict(type="user_message", message="[系統狀態 · AGY-v2] 台北 09:24\n---\n繼續")),
                 (item, dict(type="reasoning", summary=[dict(text="核對")], encrypted_content="private")),
                 (event, echo), (item, first),
                 (item, dict(type="function_call", call_id="a", name="one")),
                 (item, first), (event, echo),
                 (item, dict(type="function_call", call_id="b", name="two")),
                 (item, dict(type="function_call_output", call_id="a", output="late")))
        (user, reply), _ = index.read_codex_history("example")
        self.assertEqual(user["text"], "繼續")
        self.assertEqual(reply["text"], "先🐉\n\n先🐉")
        self.assertEqual(reply["thought"], "核對")
        self.assertEqual([(p["field"], p["n"]) for p in reply["parts"]],
                         [("thought", 2), ("text", 3), ("tools", 1), ("text", 5), ("tools", 1)])
        self.assertEqual(reply["tools"][0]["rawOutput"], "late")
        self.assertEqual(reply["tools"][1]["status"], "unconfirmed")

    def test_agy_history(self):
        fp = self.root / "example/.system_generated/logs/transcript.jsonl"
        fp.parent.mkdir(parents=True)
        rows = [dict(type="USER_INPUT", content="開始"),
                dict(type="PLANNER_RESPONSE", thinking="摘要", content="先檢查", tool_calls=[dict(id="1", name="a")]),
                dict(type="PLANNER_RESPONSE", content="再回報"),
                dict(type="TOOL_RESULT", tool_call_id="1", content="ok")]
        fp.write_text("\n".join(map(json.dumps, rows)), encoding="utf8")
        msgs, _ = index.read_agy_history("example")
        self.assertEqual([p["field"] for p in msgs[-1]["parts"]], ["thought", "text", "tools", "text"])
        self.assertEqual(msgs[-1]["tools"][0]["status"], "returned")

    def test_local_counter_and_compaction(self):
        self.log(("event_msg", dict(type="token_count", info=dict(model_context_window=4000,
                  last_token_usage=dict(total_tokens=1000)))))
        quota = dict(fiveH=55, week=29, fiveHResetAt=1, weekResetAt=4102444800)
        status = usage.status(usage.snapshot("example", lambda: quota))
        self.assertIn("25.0%", status)
        self.assertIn("5H 待取樣", status)
        self.assertIn("週 剩 29%", status)
        self.log(("event_msg", dict(type="context_compacted")))
        self.assertTrue(usage.snapshot("example", dict)["compact"])
        self.assertIsNone(usage.snapshot("another", dict)["ctxUsed"])
        with self.assertRaises(ValueError):
            usage.snapshot("../*", dict)

    def test_native_summary_only_when_missing_deltas(self):
        from app.providers.native_codex import NativeCodex
        from unittest.mock import Mock
        client = Mock()
        native = NativeCodex(client)
        item = dict(type="reasoning", id="1", summary=["先檢查"], content=["private"])
        native.item(item, False, set())
        native.item(item, True, {"1"})
        client._emit.assert_not_called()
        native.item(item, True, set())
        client._emit.assert_called_once_with(dict(type="thought", text="先檢查"))

    def test_cli(self):
        self.log(("event_msg", dict(type="token_count", info=dict(last_token_usage=dict(total_tokens=126)))))
        raw = subprocess.check_output([sys.executable, "-B", usage.__file__, "--json"],
            env={**os.environ, "CODEX_HOME":str(self.root), "CODEX_THREAD_ID":"example"}, timeout=10)
        self.assertEqual(json.loads(raw)["ctxUsed"], 126)
