"""SQLite crash recovery and concurrency, with no user data or external tools."""
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest

from app.delivery import Delivery


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "delivery.sqlite3"
        self.key = "codex:one"
        self.gate = threading.Event()
        self.calls = []

    def start(self, stream):
        self.box = Delivery(self.path, stream)
        self.addCleanup(self.close_box)

    def close_box(self):
        self.gate.set()
        with self.box.changed:
            self.assertTrue(self.box.changed.wait_for(lambda: not self.box.workers, 3))
            self.box.db.close()

    def wait(self, predicate):
        with self.box.changed:
            self.assertTrue(self.box.changed.wait_for(lambda: predicate(self.box.read(self.key)), 3))

    def send(self, text, key=None, **extras):
        return self.box.submit(key or self.key, "cwd", dict(messageId="test-id-"+text, text=text, **extras))

    def block(self, key, payload, stopping):
        text = payload["text"]
        self.calls.append((key,text))
        if text == "first":
            self.gate.wait(3)
        yield {"type":"done", "stopReason":"cancelled" if stopping() else "end_turn"}

    def test_output_speed_scope(self):
        self.key = "agy:test"
        def stream(key, payload, stop):
            mode = payload["text"]
            if mode == "tools":
                yield dict(type="tool",id="read")
                yield dict(type="usage",stats={"outputTokens":70})
            yield dict(type="text",text="answer")
            time.sleep(.27 if mode in ("plain","tools") else .01)
            if mode != "missing":
                yield dict(type="usage",stats={"outputTokens":30})
            yield dict(type="done",stopReason="cancelled" if mode=="stopped" else "end_turn")
        self.start(stream)
        for mode in ("plain","tools","missing","stopped"):
            self.send(mode)
            self.wait(lambda d: not d["active"] and not d["queue"])
            last = [e for e in self.box.read(self.key)["events"] if e["type"]=="finish"][-1]
            self.assertEqual("replySample" in last,mode=="plain")
            self.assertEqual("turnSample" in last,mode in ("plain","tools"))
            if mode=="tools":
                self.assertEqual(last["turnSample"]["tokens"],100)

    def test_admission_by_engine_and_fifo(self):
        self.start(self.block)
        self.box.activity(1)
        self.send("first")
        self.wait(lambda d: d["active"])
        self.send("second","agy:two")
        self.send("third")
        self.send("local","strata:three")
        with self.box.changed:
            self.assertTrue(self.box.changed.wait_for(lambda: len(self.calls)==2, 2))
            self.assertEqual(self.calls[-1], ("strata:three","local"))
            self.assertEqual(sum(j["n"] for j in self.box.activity()["jobs"] if j["status"]=="queued"), 2)
            self.gate.set()
            self.assertTrue(self.box.changed.wait_for(lambda: not self.box.workers, 3))
        self.assertEqual(self.calls[2:], [("agy:two","second"),(self.key,"third")])
        other=Delivery(self.path,self.block)
        self.addCleanup(other.db.close)
        self.assertEqual(other.activity()["limit"],1)

    def test_raising_limit_admits_waiter_without_restarting_first(self):
        self.start(self.block)
        self.box.activity(1)
        self.send("first")
        self.wait(lambda d: d["active"])
        self.send("other","agy:other")
        with self.box.changed:
            self.assertNotIn("agy:other",self.box.workers)
            self.box.activity(2)
            self.assertTrue(self.box.changed.wait_for(lambda: ("agy:other","other") in self.calls, 2))
            self.assertIsNotNone(self.box.read(self.key)["active"])

    def test_recovery_never_replays_inflight(self):
        self.start(self.block)
        self.send("first")
        self.wait(lambda d: d["active"])
        from native_smoke import PNG
        image = [{"mimeType":"image/png","data":PNG}]
        self.send("later", images=image)
        # Copy the committed WAL snapshot as if the old process had died.
        snapshot = self.path.with_name("crash.sqlite3")
        with self.box.changed:
            target = sqlite3.connect(snapshot)
            self.box.db.backup(target)
            target.close()
        calls = []
        def recovered(key,payload,stopping):
            calls.append(payload)
            yield {"type":"done"}
        new = Delivery(snapshot, recovered)
        try:
            snap = new.read(self.key)
            self.assertTrue(snap["hold"])
            self.assertEqual(snap["unsent"]["text"],"first")
            self.assertEqual(snap["last"]["status"],"unknown")
            self.assertEqual(snap["queue"],["test-id-later"])
            self.assertFalse(calls)
            self.assertTrue(new.submit(self.key,"cwd",dict(messageId="test-id-first",text="first"))["duplicate"])
            new.control(self.key,"resume",dict(lastId="test-id-first"))
            with new.changed:
                self.assertTrue(new.changed.wait_for(lambda:not new.workers,3))
            self.assertEqual([(p["text"],p["images"]) for p in calls],[("later",image)])
            self.assertEqual(new.db.execute("SELECT count(*) FROM turns WHERE payload IS NOT NULL").fetchone()[0],0)
        finally:
            new.db.close()

    def test_duplicate_race_parallel_isolation(self):
        self.start(self.block)
        results = []
        jobs = [threading.Thread(target=lambda:results.append(self.send("first"))) for _ in range(10)]
        for t in jobs: t.start()
        for t in jobs: t.join()
        self.assertEqual(len(results),10)
        self.assertEqual(sum(not r["duplicate"] for r in results),1)
        with self.assertRaises(ValueError): self.send("first","agy:one")
        self.send("other","agy:one")
        self.wait(lambda _:self.box.status("agy:one","test-id-other")["status"]=="done")
        self.assertEqual(self.calls.count((self.key,"first")),1)
        self.assertTrue(self.box.read(self.key)["active"])
        self.assertFalse(self.box.read("agy:one")["active"])

    def test_cancel_error_and_stop_preserves_pending(self):
        def stream(key,payload,stopping):
            if payload["text"]=="first":
                with self.box.changed:
                    self.box.changed.wait_for(stopping,2)
                yield {"type":"cancel_error","error":"transport"}
            yield from self.block(key,payload,stopping)
        self.start(stream)
        self.send("first")
        self.wait(lambda d:d["active"])
        self.send("waiting")
        self.send("interrupt",interruptId="test-id-first")
        self.wait(lambda d:d["stopError"])
        self.assertEqual(self.box.read(self.key)["active"]["status"],"running")
        self.box.control(self.key,"cancel",dict(messageId="test-id-first"))
        self.assertEqual(self.box.read(self.key)["queue"],["test-id-interrupt","test-id-waiting"])
        self.gate.set()
        self.wait(lambda d:not d["active"] and not d["queue"])
        self.assertEqual([t for k,t in self.calls],["first","interrupt","waiting"])

    def test_withdraw_and_resubmit(self):
        from native_smoke import PNG
        self.start(self.block)
        self.send("first")
        self.wait(lambda d:d["active"])
        self.send("two")
        images = [dict(mimeType="image/png", data=PNG)]
        mid = self.send("three",images=images)["id"]
        queue = self.box.read(self.key)["queue"]
        with self.assertRaises(ValueError):
            self.box.control(self.key, "withdraw", dict(ids=queue[:-1]))
        self.box.control(self.key, "withdraw", dict(ids=queue))
        self.assertEqual(self.box.read(self.key)["queue"], queue[:1])
        self.assertEqual(self.box.read(self.key)["draftIds"], [mid])
        with self.assertRaises(ValueError):
            self.box.draft("agy:one",mid)
        with self.assertRaises(ValueError):
            self.send("other",key="agy:one",draftId=mid)
        self.assertEqual(self.box.draft(self.key,mid),dict(text="three",images=images))
        self.send("edited",draftId=mid)
        self.assertTrue(self.send("edited",draftId=mid)["duplicate"])
        self.assertEqual(self.box.read(self.key)["draftIds"], [])
        with self.assertRaises(ValueError):
            self.send("twice",draftId=mid)
        self.gate.set()
        self.wait(lambda d:not d["active"] and not d["queue"])
        self.assertEqual([t for k,t in self.calls],["first","two","edited"])

    def test_manual_stop_and_clear_leave_editable_drafts(self):
        self.start(self.block)
        mid = self.send("first")["id"]
        self.wait(lambda d:d["active"])
        ids = [self.send(text)["id"] for text in ("second","third")]
        self.box.control(self.key,"clear",dict(ids=ids))
        self.assertEqual(self.box.read(self.key)["draftIds"],ids)
        self.box.control(self.key,"cancel",dict(messageId=mid))
        self.assertEqual(self.box.read(self.key)["draftIds"],ids)
        self.gate.set()
        self.wait(lambda d:not d["active"])
        self.assertEqual(self.box.read(self.key)["draftIds"],[mid]+ids)
        self.assertEqual(self.box.draft(self.key,mid)["text"],"first")
        self.box.control(self.key,"discard_draft",dict(messageId=mid))
        self.assertEqual(self.box.read(self.key)["draftIds"],ids)
        self.box.forget(self.key)
        self.assertFalse(self.box.read(self.key)["draftIds"])

    def test_promote_without_interrupting_active(self):
        self.start(self.block)
        self.send("first")
        self.wait(lambda d:d["active"])
        self.send("later")
        self.send("next")
        request=dict(messageId="test-id-next",ids=["test-id-later","test-id-next"])
        self.box.control(self.key,"promote",request)
        with self.assertRaises(ValueError):
            self.box.control(self.key,"promote",request)
        self.assertEqual(self.box.read(self.key)["queue"],list(reversed(request["ids"])))
        self.gate.set()
        self.wait(lambda d:len(self.calls)==3 and not d["active"])
        self.assertEqual([call[1] for call in self.calls],["first","next","later"])

    def test_clear_only_expected_ids(self):
        self.start(self.block)
        self.send("first")
        self.wait(lambda d:d["active"])
        self.send("unused")
        with self.assertRaises(ValueError): self.box.forget(self.key)
        with self.assertRaises(ValueError): self.box.control(self.key,"clear",dict(ids=[]))
        self.box.control(self.key,"clear",dict(ids=["test-id-unused"]))
        self.assertEqual(self.send("unused")["status"],"dropped")
        self.assertTrue(self.box.read(self.key)["active"])
        self.gate.set()
        self.wait(lambda d:not d["active"])
        self.box.forget(self.key)
        self.assertIsNone(self.box.status(self.key,"test-id-unused"))

    def test_reconnect_after_cursor_gap(self):
        def stream(key,payload,stopping):
            for i in range(2200):
                yield {"type":"text","text":"x"}
            yield {"type":"done"}
        self.start(stream)
        old = self.box.read(self.key)["cursor"]
        self.send("long")
        self.wait(lambda d:d["last"])
        snap=self.box.read(self.key,old)
        self.assertTrue(snap["reset"])
        self.assertEqual(len(snap["events"]),2202)
        self.assertEqual(self.box.read(self.key,snap["cursor"])["events"],[])
