"""Native usage, privacy and incremental read regression tests."""
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from app.atlas import Atlas, Stream, idx, stamp


class AtlasTests(unittest.TestCase):
    def setUp(self):
        temp=TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.data=Path(temp.name)
        self.atlas=Atlas(self.data)
        for p in (patch.dict(os.environ,AGY_ANALYTICS_DATA=""),
                  patch.multiple(idx,BRAIN_ROOT=self.data/"brain",CODEX_SESSIONS_ROOT=self.data/"sessions",
                                 SUMMARIES_DB=self.data/"titles.db")):
            p.start()
            self.addCleanup(p.stop)

    def test_time_and_local_speed(self):
        self.assertEqual(stamp("2026-12-28 08:00:00.12345678"),stamp("2026-12-28T00:00:00.123Z"))
        s=Stream("strata","test")
        s.local(dict(updatedAt=500,messages=[dict(role="assistant",at=200,stats=dict(inputTokens=24,
                     outputTokens=40,replySample=dict(tokens=40,ms=500))),dict(role="user",content="secret")]))
        self.assertEqual(s.steps,[[200,"Strata",24,None,40,None,80,None]])

    def test_native_and_incremental(self):
        path=idx.BRAIN_ROOT/"child/.system_generated/logs/transcript.jsonl"
        path.parent.mkdir(parents=True)
        with sqlite3.connect(idx.SUMMARIES_DB) as db:
            db.execute("CREATE TABLE conversation_summaries(conversation_id,title,parent_conversation_id)")
            db.execute("INSERT INTO conversation_summaries VALUES ('child','Task','main')")
        db.close()
        rows=[dict(created_at=100,type="USER_INPUT",content="/compact"),
              dict(created_at=102,type="CHECKPOINT"),
              dict(created_at=107,type="PLANNER_RESPONSE",model="gemini",content="secret",input_tokens=2,
                   cache_read_tokens=8,output_tokens=10,tool_calls=[dict(name="read",arguments="secret"),dict(name="test"),dict(name="pending")]),
              dict(created_at=109,type="GENERIC",status="DONE",output="secret"),
              dict(created_at=110,type="GENERIC",status="ERROR")]
        path.write_bytes(b"{}\ninvalid\n"+b"x"*(1<<20)+b"\n"+b"".join((json.dumps(x)+"\n").encode() for x in rows))
        result=self.atlas.report()
        self.assertNotIn("secret",json.dumps(result))
        self.assertEqual(result["skipped"],2)
        s=result["sessions"][0]
        self.assertEqual(s["parent"],"main")
        self.assertEqual(s["steps"],[[107,"gemini",10,8,10,None,5,7]])
        self.assertEqual([x[3] for x in s["tools"]],[True,False,None])
        self.assertEqual([x[2] for x in s["flags"]],["turn","compact"])
        with path.open("ab") as f:
            f.write(b'{"created_at":120,"type":"ERROR_')
        self.assertEqual(len(self.atlas.report()["sessions"][0]["flags"]),2)
        with path.open("ab") as f:
            f.write(b'MESSAGE"}\n')
        self.assertEqual(len(self.atlas.report()["sessions"][0]["flags"]),3)
        path.unlink()
        self.assertFalse(self.atlas.report()["sessions"])

    def test_large_compaction_metadata(self):
        idx.CODEX_SESSIONS_ROOT.mkdir()
        p=idx.CODEX_SESSIONS_ROOT/"rollout-demo.jsonl"
        p.write_bytes(b'{"timestamp":"2026-12-28T00:00:00Z","ordinal":1,"type":"compacted","payload":{"message":"'
                      +b"x"*(1<<20)+b'"}}\n')
        d=self.atlas.report()
        self.assertEqual(d["sessions"][0]["flags"][0][2],"compact")
        self.assertEqual(d["skipped"],0)

    def test_codex_mirrors_and_speed(self):
        usage=dict(input_tokens=200,cached_input_tokens=40,output_tokens=52,reasoning_output_tokens=2)
        record=dict(type="token_usage_record",payload=dict(usage=usage,model="gpt"))
        count=dict(type="event_msg",payload=dict(type="token_count",
                   info=dict(total_token_usage=usage,last_token_usage=usage,last_usage_includes_reasoning=True),
                   rate_limits=dict(primary=dict(window_minutes=300,used_percent=6,resets_at=600))))
        for events in ((record,count,count),(count,record,count),(count,count)):
            s=Stream("codex","x")
            s.codex(dict(type="turn_context",payload=dict(model="gpt")),100)
            s.codex(dict(type="event_msg",payload=dict(type="item_completed",item=dict(type="AgentMessage",
                    phase="final_answer"),completed_at_ms=2300,started_at_ms=1300)),103)
            for e in events:
                s.codex(e,104)
            self.assertEqual(s.steps,[[104,"gpt",200,40,52,2,50,None]])
            self.assertEqual(s.snapshots[0],[104,"codex",None,94,0,600])
            s.codex(record,105)
            self.assertEqual(len(s.steps),2)

    def test_quota_and_legacy(self):
        old=self.data/"old"
        old.mkdir()
        (self.data/"analytics_source.json").write_text(json.dumps(dict(legacyData=str(old))))
        (old/"quota_baselines.json").write_text(json.dumps(dict(resetCycles=[dict(startTs=125,shortLabel="test")],
            pools=dict(gemini=[dict(per1PctTotal=x) for x in (4,55,5)]))))
        (old/"quota_snapshots.jsonl").write_text('{"ts":130,"pools":{"gemini":{"w":95}}}\n')
        self.atlas.sample(dict(updatedAt=300,stale=True,gemini=dict(week=92)))
        for i in [320,330]:
            self.atlas.sample(dict(updatedAt=i,account="secret",gemini=dict(week=90,fiveH=4)))
        d=self.atlas.report()
        self.assertEqual(d["cycles"][0][:2],[125,"test"])
        self.assertEqual(d["baselines"]["gemini"],[5,3])
        self.assertEqual(d["snapshots"],[[130,"gemini",95,None,0,0],[320,"gemini",90,4,0,0]])
        self.assertNotIn("secret",(self.data/"atlas_samples.jsonl").read_text())
