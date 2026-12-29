import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from app import insights


class Inspection(TestCase):
    def test_codex_boundary_and_tool_name(self):
        def record(kind, **p):
            return dict(type="response_item", payload=dict(type=kind, **p))
        rows = [record("message",role="user",content="before"),
                dict(type="compacted",payload={"message":"最新摘要"}),
                record("message",role="developer",content="private"),
                record("function_call",call_id="a",name="demo",arguments="{}"),
                record("function_call_output",call_id="a",output="password=hidden"),
                record("message",role="assistant",content="after")]
        with TemporaryDirectory() as tmp:
            path=Path(tmp)/"fixture.jsonl"
            path.write_text("\n".join(map(json.dumps,rows)),encoding="utf8")
            with patch.object(insights.idx,"_find_codex_rollout",return_value=path):
                result=insights.inspect("codex","demo",None)
        self.assertTrue(result["boundary"])
        items=result["entries"]
        self.assertEqual([r["title"] for r in items],["助手","demo","demo","壓縮摘要"])
        self.assertNotIn("hidden",items[1]["text"])

    def test_agy_checkpoint(self):
        with TemporaryDirectory() as tmp, patch.object(insights.idx,"BRAIN_ROOT",Path(tmp)):
            path=Path(tmp)/"demo/.system_generated/logs/transcript.jsonl"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(dict(type="CHECKPOINT",content="摘要")),encoding="utf8")
            self.assertEqual(insights.inspect("agy","demo",None)["entries"][0]["text"],"摘要")
