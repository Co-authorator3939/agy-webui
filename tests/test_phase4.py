"""Local-only counter, quota, and transcript validator regressions."""
from datetime import datetime, timezone
from io import BytesIO
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from app.providers import quota, sessions_index as index
from app.providers.acp_client import AcpProcess
from app.providers.native_codex import NativeCodex
from app.providers.strata import StrataProvider
from app.providers.usage import agy_usage, codex_usage


class Telemetry(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "rollout-test-example.jsonl"
        self.now = int(time.time())
        for m in (patch.multiple(quota, CODEX_SESSIONS_ROOT=self.root, _live=None, _codex_cache=None,
                                 AGY_LOG_ROOT=self.root, _agy_cache=None, AGY_QUOTA_SNAPSHOTS=self.root/"snap.jsonl"),
                  patch.multiple(index, CODEX_SESSIONS_ROOT=self.root, BRAIN_ROOT=self.root)):
            m.start()
            self.addCleanup(m.stop)

        self.usage = patch.object(quota.subprocess, "run", side_effect=FileNotFoundError())
        self.cli = self.usage.start()
        self.addCleanup(self.usage.stop)
        exe = patch.object(quota.shutil, "which", return_value="agy")
        exe.start()
        self.addCleanup(exe.stop)

    def row(self, age, used):
        stamp = datetime.fromtimestamp(self.now - age, timezone.utc).isoformat()
        rate = dict(primary=dict(used_percent=used, window_minutes=300, resets_at=self.now+1000),
                    secondary=dict(used_percent=40, window_minutes=10080, resets_at=self.now-10))
        return json.dumps(dict(type="event_msg", timestamp=stamp,
                               payload=dict(type="token_count",rate_limits=rate)))+"\n"

    def test_no_invented_account_or_context(self):
        for data in (quota.get_agy_quota(), quota.get_codex_quota()):
            self.assertFalse(data["plan"])
            self.assertFalse(data["updatedAt"])
        self.assertIsNone(index.read_agy_history("example")[1]["ctxMax"])
        self.assertIsNone(quota.get_codex_quota()["fiveH"])

    def test_bounded_tail_bad_line_and_reset(self):
        self.path.write_text(self.row(45,27) + ("x"*250000) + '\n{"type":',encoding="utf8")
        (self.root/"rollout-test-second.jsonl").write_text(self.row(500,5),encoding="utf8")
        d = quota.get_codex_quota()
        self.assertEqual((d["fiveH"], d["week"], d["sampledAt"]),(73,None,self.now-45))
        self.assertEqual(d["fiveHResetAt"],self.now+1000)
        self.assertNotIn("ctxUsed",d)

    def test_native_account_notification_distinct_windows(self):
        # Account notifications have no thread ID. Never substitute an unrelated limit pool.
        self.path.write_text(self.row(120,50), encoding="utf8")
        proc = NativeCodex(None)
        def notify(**fields):
            proc.receive(dict(method="account/rateLimits/updated",params=dict(rateLimits=fields)))
        notify(planType="team",primary=dict(usedPercent=0,windowDurationMins=10080),
               secondary=dict(usedPercent=100,windowDurationMins=300,resetsAt=self.now+600))
        notify(limitId="other",primary=dict(usedPercent=55,windowDurationMins=300))
        notify(primary=dict(usedPercent=50,windowDurationMins=60))
        d = quota.get_codex_quota()
        self.assertEqual((d["plan"],d["week"],d["fiveH"],d["source"]),("team",100,0,"cli"))
        with patch.object(quota.time, "time",return_value=self.now+700):
            self.assertIsNone(quota.get_codex_quota()["fiveH"])

    def probe(self, responses, force=True):
        with patch.object(AcpProcess, "ensure_started") as start, patch.object(AcpProcess, "close") as close, \
                patch.object(AcpProcess, "rpc", side_effect=responses) as rpc:
            data = quota.get_codex_quota(force=force)
            start.assert_called_once_with(str(Path.home()), account_only=True)
            close.assert_called_once()
            self.assertTrue(all(call.args[0] in ("account/read", "account/rateLimits/read")
                                for call in rpc.call_args_list))
            self.assertNotIn("DO_NOT_FORWARD", json.dumps(data))
            return data

    def test_cold_chat_no_rollout_and_explicit_codex_bucket(self):
        with patch.object(quota, "_local_sample", side_effect=AssertionError("stale rollout")):
            self.assertIsNone(quota.get_codex_quota(allow_history=False)["fiveH"])
        acct = dict(account=dict(type="chatgpt", email="a@example.invalid", planType="plus"))
        limits = dict(primary=dict(windowDurationMins=300, usedPercent=10))
        params = dict(rateLimitsByLimitId=dict(other=limits), rateLimits=limits)
        self.assertIsNone(self.probe([acct,params,acct])["fiveH"])
        params["rateLimits"] = dict(limits, limitId="codex")
        quota.invalidate_codex_account()
        self.assertEqual(self.probe([acct,params,acct])["fiveH"],90)

    def test_account_buckets_and_telemetry(self):
        acct = dict(account=dict(type="chatgpt", email="a@example.invalid", planType="plus",
                                 workspaceName="DO_NOT_FORWARD"))
        limits = dict(primary=dict(windowDurationMins=10080, usedPercent=45),
                      secondary=dict(windowDurationMins=300, usedPercent=10, resetsAt=self.now+120))
        params = dict(accountId="DO_NOT_FORWARD", rateLimitsByLimitId=dict(codex=limits),
                      rateLimits=dict(limitId="other", primary=dict(windowDurationMins=300,usedPercent=99)))
        d = self.probe([acct, params, acct])
        self.assertEqual((d["account"],d["plan"],d["fiveH"],d["week"]),("a@example.invalid","plus",90,55))
        quota.observe_codex_limits(dict(primary=dict(windowDurationMins=300,usedPercent=95)))
        with patch.object(quota,"_read_account",side_effect=AssertionError("duplicate probe")):
            self.assertEqual(quota.get_codex_quota(force=False), d)
            self.assertEqual(quota.get_codex_quota(), d)
        with patch.object(quota.time,"time",return_value=self.now+121):
            self.assertIsNone(quota.get_codex_quota()["fiveH"])
            self.assertEqual(self.probe([acct, dict(rateLimits=limits), acct], False)["week"],55)

    def test_account_switch_never_attaches_old_limits(self):
        acct = dict(account=dict(type="chatgpt", email="a@example.invalid", planType="plus"))
        other = dict(account=dict(type="chatgpt", email="b@example.invalid", planType="team"))
        limits = dict(rateLimits=dict(primary=dict(windowDurationMins=300, usedPercent=10)))
        self.path.write_text(self.row(1,10),encoding="utf8")
        self.assertEqual(self.probe([acct, limits, acct])["fiveH"],90)
        quota.invalidate_codex_account()
        self.assertIsNone(quota.get_codex_quota()["fiveH"])
        self.assertEqual(self.probe([acct, limits, other])["status"],"changed")
        result = self.probe([other,TimeoutError("DO_NOT_FORWARD"),other])
        self.assertEqual((result["account"],result["status"],result["fiveH"]),
                         ("b@example.invalid","limitsUnavailable",None))
        self.assertIsNone(quota.get_codex_quota()["fiveH"])

    def test_account_no_login_api_key_and_offline(self):
        self.path.write_text(self.row(1,20),encoding="utf8")
        for response, status in [(dict(account=None),"signedOut"), (dict(account=dict(type="apiKey")),"apiKey"),
                                 (RuntimeError("DO_NOT_FORWARD"),"unavailable"), ({},"unavailable")]:
            quota.invalidate_codex_account()
            data = self.probe([response])
            self.assertEqual(data["status"],status)
            self.assertEqual((data["plan"],data["fiveH"],data["week"]),("",None,None))

    def test_changed_login_revision_rejects_cache(self):
        acct = dict(account=dict(type="chatgpt",email="old@example.invalid"))
        limits = dict(rateLimits=dict(primary=dict(windowDurationMins=300, usedPercent=10)))
        with patch.object(quota,"_login_revision",side_effect=[1,1,2,2,3]):
            self.probe([acct, limits, acct])
            self.assertIsNone(quota.get_codex_quota()["fiveH"])
            self.assertEqual(self.probe([acct, limits, acct],False)["status"], "changed")

    def test_agy_usage_isolated_pools_refresh_and_fallback(self):
        def group(name, w, h):
            return dict(name=name, buckets=[
                dict(window="weekly", remaining_fraction=w, reset_time="2099-01-01T00:00:00Z"),
                dict(window="5h", remaining_fraction=h, reset_time=None)])
        groups=[group("Claude and GPT models", .9161, 1), group("Gemini Models", .0618, 0),
                group("Gemini Argon", 1, 1), group("Other", 1, 1)]
        self.cli.side_effect = None
        self.cli.return_value.stdout = json.dumps(dict(command=dict(data=dict(groups=groups))))
        with patch.object(quota.time,"monotonic",side_effect=[1,3,7,8]):
            data = quota.get_agy_quota()
            self.assertFalse(data["stale"])
            self.assertEqual((data["gemini"]["week"],data["gemini"]["fiveH"]), (6.18,0))
            self.assertEqual(data["claude"]["week"],91.61)
            self.assertEqual(data["claude"]["weekResetAt"],4070908800)
            self.assertNotIn("fiveHResetAt",data["claude"])
            self.assertEqual(quota.get_agy_quota(),data)
            self.cli.assert_called_once()
            self.cli.side_effect = ValueError("private")
            old = quota.get_agy_quota(force=True)
            self.assertTrue(old["stale"])
            self.assertEqual(old["gemini"],data["gemini"])
            self.assertNotIn("private",str(old))

    def test_agy_expired_and_invalid_windows(self):
        row=quota._agy_window(dict(w=6.1,wReset="2026-12-27T00:00:32Z",h5=True),4102444800)
        self.assertIsNone(row["week"])
        self.assertIsNone(row["fiveH"])
        self.cli.side_effect = None
        self.cli.return_value.stdout = b'{"command":{"data":{"groups":[]}}}'
        self.assertTrue(quota.get_agy_quota()["stale"])

    def test_agy_malformed_latest_sample(self):
        quota.AGY_QUOTA_SNAPSHOTS.write_text('{"at":"then","pools":{"gemini":{"h5":40,"w":110}}}\n{',encoding="utf8")
        q = quota.get_agy_quota()
        self.assertEqual(q["updatedAt"],"then")
        self.assertEqual(q["gemini"],dict(fiveH=40,week=None))

    def test_missing_cache_and_acp_updates(self):
        self.assertEqual(agy_usage(dict(input_tokens=20,cache_read_tokens=80))["cacheHitPct"],80)
        self.assertIsNone(agy_usage(dict(input_tokens=20))["cacheHitPct"])
        for cached in (True, -1, 65, None):
            self.assertIsNone(codex_usage(dict(last=dict(inputTokens=64,cachedInputTokens=cached)))["cacheHitPct"])
        self.assertEqual(codex_usage(dict(last=dict(inputTokens=64,cachedInputTokens=0)))["cacheHitPct"],0)
        p = AcpProcess("agy")
        events = []
        p._listeners.append(events.append)
        p._translate_update(dict(sessionUpdate="usage_update",used=3500,size=10000))
        self.assertEqual(events[0]["stats"]["ctxUsed"],3500)
        self.assertIsNone(events[0]["stats"]["cacheHitPct"])

    def test_strata_stream_and_history(self):
        provider = StrataProvider(self.root)
        provider._model_cache = "mock"
        s = provider.create_session(str(self.root))
        data = dict(choices=[],usage=dict(prompt_tokens=800,completion_tokens=20,total_tokens=820,
                    prompt_tokens_details=dict(cached_tokens=200)))
        stream = BytesIO(("data: "+json.dumps(data)+"\n\ndata: [DONE]\n\n").encode())
        with patch("app.providers.strata.open_model",return_value=stream) as send:
            events=list(provider.stream_chat(s["id"],str(self.root),"hello"))
        self.assertTrue(json.loads(send.call_args.args[0].data)["stream_options"]["include_usage"])
        sample = next(e["stats"] for e in events if e["type"]=="usage")
        self.assertEqual(sample["cacheHitPct"],25)
        self.assertEqual(provider.get_history(s["id"])[-1]["stats"], sample)

    def test_revision_invalidates_on_append_and_restart(self):
        def rev():
            return index.history_revision("codex","example",None)
        self.assertFalse(rev())
        self.path.write_text(self.row(100,2),encoding="utf8")
        previous = rev()
        self.assertTrue(previous)
        with self.path.open("a") as out:
            out.write(self.row(45,3))
        self.assertNotEqual(previous,rev())
        current=rev()
        with patch.object(index,"_CURSOR_KEY",b"other server"):
            self.assertNotEqual(current,rev())

    def test_compact_request_completion_then_fresh_sample(self):
        path = self.root / "example/.system_generated/logs/transcript.jsonl"
        path.parent.mkdir(parents=True)
        rows = [dict(type="PLANNER_RESPONSE",input_tokens=3000,cache_read_tokens=115000,model="neon"),
                dict(type="USER_INPUT",content="/compact")]
        def read():
            path.write_text("\n".join(json.dumps(x) for x in rows),encoding="utf8")
            with patch.object(index,"BRAIN_ROOT",self.root):
                return index.read_agy_history("example")
        messages,stats=read()
        self.assertEqual(stats["compact"],"requested")
        self.assertEqual(stats["priorCtx"],118000)
        self.assertIsNone(stats["ctxUsed"])
        rows.append(dict(type="COMPACTION_UPDATE",status="completed"))
        messages,stats=read()
        self.assertEqual(stats["compact"],"completed")
        self.assertEqual(messages[-1]["role"],"system")
        self.assertEqual(stats["priorCtx"],118000)
        rows.append(dict(type="PLANNER_RESPONSE",input_tokens=1200,cache_read_tokens=0,model="neon"))
        messages,stats=read()
        self.assertNotIn("compact",stats)
        self.assertEqual(stats["ctxUsed"],1200)
        self.assertEqual(len(stats["calls"]),2)

    def test_agy_checkpoint_and_turn_reports(self):
        path = index.agy_transcript("example")
        path.parent.mkdir(parents=True)
        initial = [dict(type="PLANNER_RESPONSE",input_tokens=3000,cache_read_tokens=2500,output_tokens=10),
                   dict(type="USER_INPUT",content="/compact"),
                   dict(type="CHECKPOINT",status="DONE",created_at="2026-12-26T11:07:08Z",content="private summary")]
        path.write_bytes(b"".join(json.dumps(row).encode()+b"\n" for row in initial))
        messages, stats = index.read_agy_history("example")
        self.assertEqual(stats["priorCtx"],5510)
        self.assertEqual(stats["compact"],"completed")
        self.assertEqual([m["text"] for m in messages[-2:]],["/compact","上下文已壓縮"])
        offset = index.agy_tail_position("example")
        self.assertEqual(index.agy_turn_reports("example",offset,"hello"),[])
        turn = [dict(type="USER_INPUT",content="<USER_REQUEST>hello</USER_REQUEST>"),
                dict(type="PLANNER_RESPONSE",model="gemini-4-neon-high",input_tokens=98735,
                     cache_read_tokens=0,output_tokens=116)]
        def append_turn():
            with path.open("ab") as f:
                for row in turn:
                    f.write(json.dumps(row).encode()+b"\n")
        append_turn()
        result, = index.agy_turn_reports("example",offset,"hello",98851)
        result = result["stats"]
        self.assertEqual(result["cacheHitPct"],0)
        self.assertEqual(result["ctxUsed"],98851)
        self.assertEqual(index.read_agy_history("example")[1]["ctxUsed"],98851)
        self.assertEqual(index.agy_turn_reports("example",offset,"wrong"),[])
        self.assertEqual(index.agy_turn_reports("example",offset,"hello",90000),[])
        append_turn()
        self.assertEqual(index.agy_turn_reports("example",offset,"hello"),[])

    def test_codex_duplicate_compact_markers(self):
        self.path.write_text(self.row(8,2)+"\n"+json.dumps({"type":"event_msg","payload":{"type":"context_compacted"}})+
                             "\n"+json.dumps({"type":"compacted","payload":{}}),encoding="utf8")
        messages,stats=index.read_codex_history("example")
        self.assertEqual(stats["compact"],"completed")
        self.assertIsNone(stats["ctxUsed"])
        self.assertEqual(sum(m["role"]=="system" for m in messages),1)

    def test_agy_parallel_results_match_only_exact_ids(self):
        path = self.root / "example/.system_generated/logs/transcript.jsonl"
        path.parent.mkdir(parents=True)
        rows = [dict(type="USER_INPUT", content="read"),
                dict(type="PLANNER_RESPONSE",tool_calls=[dict(id=n,name=n) for n in ("a","b","c")]),
                dict(type="TOOL_RESULT",tool_call_id="b",content="second"),
                dict(type="TOOL_RESULT",content="unknown"),
                dict(type="TOOL_RESULT",tool_call_id="a",content="first",is_error=True)]
        path.write_text("\n".join(json.dumps(x) for x in rows),encoding="utf8")
        messages, _ = index.read_agy_history("example")
        tools = messages[-1]["tools"]
        self.assertEqual([t.get("rawOutput") for t in tools],["first","second",None,"unknown"])
        self.assertEqual([t["status"] for t in tools],["failed","returned","unconfirmed","returned"])

    def test_codex_mcp_inline_image_keeps_caption(self):
        from native_smoke import PNG
        p = AcpProcess("codex")
        events = []
        p._listeners.append(events.append)
        NativeCodex(p).item(dict(type="mcpToolCall",id="one",tool="mock",result=dict(content=[
            dict(type="image",mimeType="image/png",data=PNG),dict(type="text",text="caption")
        ])),True,set())
        self.assertEqual(events[0]["images"][0]["data"],PNG)
        self.assertNotIn(PNG,events[1]["rawOutput"])
        self.assertIn("caption", events[1]["rawOutput"])
