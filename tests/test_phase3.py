"""Offline paging, image and CLI regressions. No installed CLI or model required."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app.providers import sessions_index as index
from app.providers.acp_client import AcpProcess, _build_cmd
from app.providers.media import raster
from app.providers.native_codex import NativeCodex
from native_smoke import PNG


def record(typ, **fields):
    return dict(type=typ, payload=fields)


def lines(records):
    return b"".join((json.dumps(o, ensure_ascii=False)+"\r\n").encode() for o in records)


class PhaseThree(unittest.TestCase):
    def test_session_summary_refresh(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(index, "CODEX_SESSIONS_ROOT", Path(tmp)):
            fp = Path(tmp)/"rollout-2026-test.jsonl"
            def write(title):
                fp.write_bytes(lines([record("session_meta",id="test"),
                                      record("event_msg",type="user_message",message=title)]))
            write("title")
            first = index.list_codex_sessions("a")
            first[0]["title"] = "mutated"
            hits = index._codex_summary.cache_info().hits
            self.assertEqual(index.list_codex_sessions("a")[0]["title"], "title")
            self.assertGreater(index._codex_summary.cache_info().hits, hits)
            self.assertEqual(index.list_codex_sessions("b")[0]["cwd"], "b")
            write("edited title")
            self.assertEqual(index.list_codex_sessions("a")[0]["title"], "edited title")
            fp.unlink()
            self.assertEqual(index.list_codex_sessions(), [])

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root/"rollout-test-example.jsonl"
        for attr in ("BRAIN_ROOT", "CODEX_SESSIONS_ROOT"):
            m = patch.object(index, attr, self.root)
            m.start()
            self.addCleanup(m.stop)

    def test_pages_cover_all_and_preserve_pairs_while_appending(self):
        with self.path.open("wb") as f:
            for i in range(303):
                mirror = [record("event_msg",type="user_message",message="繼續"),
                          record("response_item",type="message",role="user",content="繼續")]
                f.write(lines([
                    record("event_msg",type="task_started",turn_id=str(i)),
                    record("turn_context",model=f"model-{i}"),
                    *mirror[::1 if i%2 else -1],
                    record("response_item",type="function_call",call_id=str(i),name="read"),
                    record("response_item",type="function_call_output",call_id=str(i),output=f"資料{i}"),
                    record("response_item",type="reasoning", encrypted_content="文"*100000 if i==285 else ""),
                    record("response_item",type="message",role="assistant",content=str(i)),
                ]))
        before = ""
        full = []
        for _ in range(30):
            page, stats = index.read_codex_history("example", before=before)
            self.assertTrue(0 < len(page) <= 36)
            self.assertEqual(page[0]["role"],"user")
            self.assertEqual(page[1]["model"], "model-"+page[1]["text"])
            full[:0] = page
            if not before:
                with self.path.open("ab") as f:
                    f.write(lines([record("response_item",type="message",role="user",content="後來")]))
            before = stats["nextCursor"]
            if not before:
                break
        self.assertEqual([m["nativeTurnId"] for m in full[::2]],list(map(str,range(303))))
        self.assertEqual([m["tools"][0]["rawOutput"] for m in full[1::2]], [f"資料{i}" for i in range(303)])

    def test_changed_and_invalid_boundary(self):
        self.path.write_bytes(lines([record("response_item",type="message",role="user",content="same")]*50))
        first, stats = index.read_codex_history("example")
        self.assertEqual(len(first),36)
        before = stats["nextCursor"]
        self.assertEqual(len(index.read_codex_history("example", before=before)[0]),14)
        self.path.write_bytes(b"X"*self.path.stat().st_size)
        for bad in (before, "100", "-1", "../path"):
            with self.assertRaises(ValueError):
                index.read_codex_history("example", before=bad)

    def test_agy_pages(self):
        log = self.root/"example/.system_generated/logs/transcript.jsonl"
        log.parent.mkdir(parents=True)
        with log.open("wb") as f:
            for i in range(130):
                f.write(lines([dict(type="USER_INPUT",content=f"<USER_REQUEST>{i}</USER_REQUEST>"),
                               dict(type="PLANNER_RESPONSE",content="回答",tool_calls=[dict(name="read")]),
                               dict(type="TOOL_RESULT",content=str(i))]))
        result, cursor = [], ""
        for _ in range(10):
            page, stats = index.read_agy_history("example",before=cursor)
            result[:0] = page
            cursor = stats["nextCursor"]
            if not cursor:
                break
        self.assertEqual(len(result),260)
        self.assertEqual([m["tools"][0]["rawOutput"] for m in result[1::2]],list(map(str,range(130))))

    def test_images_history_and_live(self):
        image = dict(type="image", data=PNG, mimeType="image/png")
        self.path.write_bytes(lines([
            record("response_item",type="message",role="user",content=[
                dict(type="input_image",image_url="data:image/png;base64,"+PNG),
                dict(type="input_image",image_url="file:///secret")]),
            record("response_item",type="image_generation_call",result=PNG),
        ]))
        history,_ = index.read_codex_history("example")
        self.assertEqual([m["images"] for m in history], [[raster(PNG)]]*2)
        self.assertIsNone(raster("data:image/svg+xml;base64,"+PNG))
        self.assertIsNone(raster("data:image/png;base64,?"))
        p = AcpProcess("agy")
        events = []
        p._listeners.append(events.append)
        p._translate_update(dict(sessionUpdate="agent_message_chunk",content=image))
        p._translate_update(dict(sessionUpdate="tool_call_update",toolCallId="tool",
                                 content=[dict(type="content",content=image)], rawOutput=PNG))
        p._translate_update(dict(sessionUpdate="tool_call",rawOutput={"result":PNG}))
        self.assertEqual([e["type"] for e in events], ["image","image","tool","image","tool"])
        self.assertNotIn(PNG, str([e for e in events if e["type"]=="tool"]))

    def test_native_choice(self):
        with patch("app.providers.acp_client.shutil.which",side_effect=lambda x: {"codex":"codex.exe","agy":"agy.exe"}.get(x)), \
             patch("app.providers.acp_client.CODEX_ADAPTER", self.root/"absent"), \
             patch.dict("os.environ", AGY_V2_CODEX_TRANSPORT="auto"):
            self.assertEqual(_build_cmd("codex"),["codex.exe","app-server"])
            self.assertEqual(_build_cmd("agy"),["agy.exe","acp"])

    def test_native_cancel_during_approval_and_late_event(self):
        p = AcpProcess("codex")
        p.native = n = NativeCodex(p)
        p._alive, p.session_id, p.cwd = True, "test", str(self.root)
        p.open_session = lambda *a: dict(sessionId="test",configOptions=[])
        calls, replies = [], []
        p._send_raw = replies.append
        def notify(method, **params):
            n.receive(dict(method=method, params=dict(threadId="test", **params)))
        def rpc(method, params, **kw):
            calls.append((method, params))
            if method == "turn/start":
                kw["on_sent"]()
                notify("turn/completed",turn=dict(id="old",status="completed"))
                n.receive(dict(method="item/commandExecution/requestApproval",id=77,
                               params=dict(threadId="test",turnId="new",command="example")))
                return {"turn":{"id":"new"}}
            if method == "turn/interrupt":
                notify("turn/completed",turn=dict(id="new",status="interrupted"))
                return {}
            raise AssertionError(method)
        p.rpc = rpc
        events = p.stream_prompt(p.cwd,"test",[dict(type="text",text="hi")])
        for _ in range(6):
            event = events.get(timeout=2)
            if event["type"] == "permission":
                break
        self.assertEqual(event["type"],"permission")
        self.assertEqual(event["title"],"example")
        self.assertEqual(event["kind"],"execute")
        p.cancel()
        self.assertEqual(events.get(timeout=2)["stopReason"],"cancelled")
        self.assertEqual(replies,[dict(id=77,result=dict(decision="decline"))])
        self.assertEqual(calls[-1],("turn/interrupt",dict(threadId="test",turnId="new")))
        with self.assertRaises(ValueError):
            p.answer_permission(event["requestId"], True)
