"""Loopback-only tests with isolated state and no native API calls."""
import importlib.util
import os
import json
from pathlib import Path
import tempfile
import threading
import time
import sys
import unittest
import urllib.request
import urllib.error
from unittest.mock import patch

from app import workspaces


class HttpTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        from app.providers import sessions_index
        paths = patch.multiple(sessions_index, CODEX_SESSIONS_ROOT=root/"sessions", BRAIN_ROOT=root/"brain")
        paths.start()
        self.addCleanup(paths.stop)
        self.ws = workspaces.WorkspaceManager(root/"data", root/"homes")
        spec = importlib.util.spec_from_file_location("isolated_server", Path(workspaces.__file__).with_name("server.py"))
        srv = importlib.util.module_from_spec(spec)
        with patch.object(workspaces,"DATA_DIR",root/"data"), patch.object(workspaces,"WorkspaceManager",return_value=self.ws):
            spec.loader.exec_module(srv)
        srv.list_agy_sessions = srv.list_codex_sessions = lambda *_: []
        self.srv = srv
        self.addCleanup(self.close_inbox)
        self.project = self.ws.create_workspace("example")["path"]
        http = srv.LocalServer(("127.0.0.1",0), srv.Handler)
        self.port = http.server_port
        self.addCleanup(http.server_close)
        t = threading.Thread(target=http.serve_forever,args=(.02,),daemon=True)
        t.start()
        self.addCleanup(t.join)
        self.addCleanup(http.shutdown)
        self.url = f"http://127.0.0.1:{http.server_port}/api/"

    def test_document_and_preview_policies(self):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        base = self.url[:-4]
        for path in ("", "api/health", "web/js/boot.js", "web/preview-frame.html"):
            with opener.open(base + path, timeout=3) as response:
                headers = response.headers
                self.assertEqual(headers["Referrer-Policy"], "no-referrer")
                self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
                policy = headers["Content-Security-Policy"]
                if path.endswith("frame.html"):
                    self.assertIn("sandbox allow-scripts;", policy)
                    self.assertNotIn("allow-same-origin", policy)
                else:
                    self.assertEqual(headers["X-Frame-Options"], "DENY")
                    self.assertIn("script-src 'self';", policy)
                    self.assertIn("frame-ancestors 'none'", policy)

    def close_inbox(self):
        if self.srv._INBOX:
            box = self.srv.inbox()
            with box.changed:
                self.assertTrue(box.changed.wait_for(lambda: not box.workers, timeout=3))
                box.db.close()

    def until(self, path, predicate):
        end = time.monotonic()+4
        while time.monotonic()<end:
            snapshot = self.request(path+"turns")
            if predicate(snapshot):
                return snapshot
            time.sleep(.02)
        self.fail(str(snapshot)[:1000])

    def request(self, path, body=None):
        req = urllib.request.Request(self.url+path, None if body is None else json.dumps(body).encode(),
                                     {"X-AGY-Token": self.srv.CSRF_TOKEN,"Content-Type":"application/json"})
        with urllib.request.urlopen(req,timeout=3) as resp:
            return json.load(resp)

    def test_emoji_storage(self):
        def update(action,items,**kw):
            return self.request("emojis",dict(provider="codex",sid="a",action=action,items=items,**kw))
        def view(provider="codex",sid="a"):
            return self.request(f"emojis?provider={provider}&sid={sid}")
        self.assertEqual(update("add",["👩‍💻","🐉","🐉"])["emojis"][:2],["👩‍💻","🐉"])
        self.assertEqual(view(sid="b")["emojis"][:2],["👩‍💻","🐉"])
        self.assertNotIn("🐉",view("agy")["emojis"])
        update("remove",["🐉"])
        self.assertNotIn("🐉",view()["emojis"])
        self.assertEqual(update("merge",["🐉"])["emojis"][-1],"🐉")
        update("react",["🥺"],fp="h:01")
        self.assertEqual(view()["reactions"]["h:01"],["🥺"])
        self.assertFalse(view(sid="b")["reactions"])
        update("react",[],fp="h:01")
        self.assertEqual(view()["reactions"]["h:01"],[])
        with self.assertRaises(urllib.error.HTTPError):
            update("add",["<script>"])
        with self.assertRaises(urllib.error.HTTPError):
            update("seed",["🐉"])
        rows = [dict(role="user",text="🐉"),dict(role="assistant",text="🐟")]
        with patch.object(self.srv,"read_codex_history",return_value=(rows,dict(nextCursor="older"))) as reader, patch.object(self.ws,"get_session_cwd"):
            page = update("history",[],before="cursor")
            reader.assert_called_once_with("a",limit=200,before="cursor")
            self.assertEqual(page["texts"],["🐉"])
            self.assertEqual(page["nextCursor"],"older")
        self.srv.EMOJIS.forget("codex:a")
        self.assertFalse(view()["reactions"])

    def test_remote_pin(self):
        from app.providers import sessions_index as index
        from native_smoke import PNG
        from test_phase3 import lines, record
        root = index.CODEX_SESSIONS_ROOT
        root.mkdir(exist_ok=True)
        path = root/"rollout-2026-anchor.jsonl"
        self.ws.bind_home("codex","anchor",self.ws.new_home("codex"))
        base = "sessions/codex/anchor/history"
        original = lines([
            record("response_item", type="message", role="user", content="遠端釘選"),
            record("response_item", type="image_generation_call", result=PNG),
            record("response_item", type="image_generation_call", result=PNG)])
        path.write_bytes(original)
        rows = self.request(base)["messages"]
        pin = rows[1]
        url = base + "?around=" + pin["historyId"] + "&end=" + str(pin["historyEnd"])
        with path.open("ab") as f:
            f.write(lines([record("response_item", type="message", role="user", content=str(i))
                           for i in range(10050)]))
        with patch.object(index, "_CURSOR_KEY", os.urandom(32)):
            context = self.request(url)
            self.assertEqual(context["messages"][0]["text"], "遠端釘選")
            self.assertEqual(context["messages"][context["focus"]]["imageCount"], 2)
            self.assertNotIn(PNG, str(context))
            jump = self.request(url+"&view=page")
            self.assertEqual(jump["messages"][jump["focus"]]["historyId"],pin["historyId"])
            self.assertEqual(len(jump["messages"][jump["focus"]]["images"]),2)
            preview = self.request(url+"&view=preview")
            self.assertEqual(preview["messages"][preview["focus"]]["images"][1]["data"],PNG)
            self.assertEqual(self.request(url+"&image=2")["image"]["data"], PNG)
        for bad in (url+"&image=3", url+"&image=-1", url+"00", url.replace("around=", "around=x")):
            with self.assertRaises(urllib.error.HTTPError):
                self.request(bad)
        prefix, _, suffix = original.rpartition(b"image_generation_call")
        path.write_bytes(prefix + b"image_generation_fail" + suffix)
        with self.assertRaises(urllib.error.HTTPError):
            self.request(url)

    def test_agy_earlier_pin(self):
        from app.providers import sessions_index as index
        path = index.BRAIN_ROOT/"anchor"/".system_generated"/"logs"/"transcript.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text("".join(json.dumps(dict(type="USER_INPUT",content=str(i)))+"\n"
                                for i in range(100)),encoding="utf8")
        self.ws.bind_home("agy","anchor",self.ws.new_home("agy"))
        base = "sessions/agy/anchor/history"
        older = self.request(base+"?before="+self.request(base)["stats"]["nextCursor"])
        row = older["messages"][5]
        data = self.request(base+"?around="+row["historyId"]+"&end="+str(row["historyEnd"]))
        self.assertEqual(data["messages"][data["focus"]]["text"], row["text"])
        self.assertEqual(len(data["messages"]),9)

    def remove_session(self, path):
        req = urllib.request.Request(self.url+path, method="DELETE", headers={"X-AGY-Token":self.srv.CSRF_TOKEN})
        with urllib.request.urlopen(req,timeout=3) as resp:
            return json.load(resp)

    def test_ledger_after_cleanup(self):
        box = self.srv.inbox()
        home = self.ws.new_home("strata")
        self.ws.bind_home("strata","foo",home,self.project)
        (home/"sub").mkdir()
        (home/"sub"/"text").write_text("test")
        def stream(*args):
            for n in (7,12):
                yield dict(type="usage",stats=dict(inputTokens=n,cachedTokens=3,outputTokens=2))
            yield dict(type="done")
        box.stream = stream
        box.submit("strata:foo",str(home),dict(messageId="testusage",text="private"))
        with box.changed:
            self.assertTrue(box.changed.wait_for(lambda: not box.workers, timeout=3))
        endpoint = "sessions/strata/foo?home="
        with self.assertRaises(urllib.error.HTTPError):
            self.remove_session(endpoint+"invalid")
        self.assertTrue(home.is_dir())
        self.assertTrue(self.remove_session(endpoint+home.name)["ok"])
        self.assertFalse(home.exists())
        self.assertTrue(Path(self.project).is_dir())
        self.assertNotIn("strata:foo",self.ws.bindings())
        row, = self.request("analytics/summary?days=7")["providers"]
        self.assertEqual((row["inputTokens"],row["cachedTokens"],row["outputTokens"]),(19,6,4))
        self.assertEqual((row["turns"],row["cloudQuotaCost"]),(1,0))
        self.assertNotIn("private",str(row))

    def test_no_purge_for_shared_or_linked_home(self):
        home = self.ws.new_home("codex")
        self.ws.bind_home("codex","foo",home)
        nested = home/"protected"
        nested.mkdir()
        with patch.object(workspaces,"_is_link",side_effect=lambda p: p==nested):
            with self.assertRaises(ValueError):
                self.ws.remove_home("codex","foo",home.name)
        self.assertTrue((home/"AGENTS.md").is_file())
        self.ws.create_workspace("other",kind="external",path=str(nested))
        with self.assertRaises(ValueError):
            self.ws.remove_home("codex","foo",home.name)
        self.assertTrue(home.exists())

    @unittest.skipUnless(sys.platform=="win32","Windows junction")
    def test_cleanup_rejects_real_junction(self):
        import subprocess
        home = self.ws.new_home("agy")
        self.ws.bind_home("agy","linked",home)
        link = home/"junction"
        target = Path(self.project)
        sentinel = target/"untouched.txt"
        sentinel.write_text("outside")
        subprocess.run(["powershell.exe","-NoProfile","-NonInteractive","-Command",
                        "New-Item -ItemType Junction -Path $env:TEST_LINK -Target $env:TEST_TARGET | Out-Null"],
                       env=dict(os.environ, TEST_LINK=str(link), TEST_TARGET=str(target)),check=True)
        try:
            self.assertTrue(link.is_dir())
            with self.assertRaises(ValueError):
                self.ws.remove_home("agy","linked",home.name)
            self.assertEqual(sentinel.read_text(),"outside")
            self.assertTrue((home/"GEMINI.md").exists())
        finally:
            link.rmdir()

    def test_busy_cleanup_denied(self):
        box = self.srv.inbox()
        home = self.ws.new_home("agy")
        self.ws.bind_home("agy","foo",home)
        with patch.object(box,"_schedule"):
            box.submit("agy:foo",str(home),dict(messageId="queuedid",text="waiting"))
            with self.assertRaises(urllib.error.HTTPError) as err:
                self.remove_session("sessions/agy/foo?home="+home.name)
            self.assertEqual(err.exception.code,409)
        self.assertTrue(home.is_dir())

    def test_no_tokens_reported_and_preserve_directory(self):
        box = self.srv.inbox()
        home = self.ws.new_home("codex")
        self.ws.bind_home("codex","foo",home)
        box.stream = lambda *args: iter([dict(type="done")])
        box.submit("codex:foo",str(home),dict(messageId="nofields",text="private"))
        with box.changed:
            self.assertTrue(box.changed.wait_for(lambda: not box.workers, timeout=3))
        self.remove_session("sessions/codex/foo")
        self.assertTrue(home.exists())
        row, = self.request("analytics/summary")["providers"]
        self.assertIsNone(row["inputTokens"])
        self.assertIsNone(row["cloudQuotaCost"])

    def test_agy_quota_only_discloses_known_fields_to_phone(self):
        address = "demo@example.invalid"
        sample = dict(provider="agy",account=address, future=address, plan="demo",
                      gemini=dict(week=53, email=address), claude=dict(fiveH=65))
        with patch.object(self.srv,"get_agy_quota",return_value=sample), patch.object(self.srv.ATLAS,"sample"):
            with patch.object(self.srv.Handler,"phone",True,create=True):
                mobile = self.request("quota/agy")
                self.assertNotIn(address, json.dumps(mobile))
                self.assertEqual(mobile["account"],"AGY")
                self.assertEqual(mobile["gemini"]["week"],53)
                self.assertEqual(mobile["claude"]["fiveH"],65)
            self.assertEqual(self.request("quota/agy")["account"],address)

    def test_explicit_verification_required(self):
        with patch.object(self.srv,"run_btw_verify",return_value=dict(ok=True)) as verify:
            for payload in ({}, {"webConfirmed":"true"}, {"webConfirmed":False}):
                with self.assertRaises(urllib.error.HTTPError) as err:
                    self.request("btw/verify",payload)
                self.assertEqual(err.exception.code,403)
            verify.assert_not_called()
            self.request("btw/verify",{"webConfirmed":True})
            verify.assert_called_once()

    def test_invalid_pin_keeps_local_chat_and_workspace(self):
        from app import library
        sid = self.request("sessions/create", {"provider":"strata"})["session"]["id"]
        key = "strata:" + sid
        data = self.srv.DATA_DIR
        library.pin_action(data, key, dict(op="save", fp="test", pin=dict(role="user"), text="example"))
        pin = data / "pinned" / library.digest(key) / (library.digest("test") + ".md")
        pin.write_bytes(b"edited header")
        chat = self.srv.STRATA._session_file(sid)
        before = chat.read_bytes()
        with patch.object(self.srv.WS_MGR, "remove_home") as remove:
            for suffix in ("", "?home=test"):
                req = urllib.request.Request(self.url+"sessions/strata/"+sid+suffix,
                    headers={"Origin":self.url.removesuffix("/api/"), "X-AGY-Token": self.srv.CSRF_TOKEN},
                    method="DELETE")
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(req, timeout=4)
                self.assertEqual(error.exception.code, 409)
                self.assertIn("釘選", json.load(error.exception)["error"])
                self.assertEqual(chat.read_bytes(), before)
                self.assertEqual(pin.read_bytes(), b"edited header")
                self.assertNotIn(key, self.srv.META.snapshot()["deleted"])
            remove.assert_not_called()

    def test_pin_cleanup_only_for_removed_session(self):
        from app import library
        def request(path,body=None):
            req = urllib.request.Request(self.url+path,None if body is None else json.dumps(body).encode(),
                {"Origin":self.url.removesuffix("/api/"),"X-AGY-Token":self.srv.CSRF_TOKEN,
                 "Content-Type":"application/json"},method="DELETE" if body is None else "POST")
            with urllib.request.urlopen(req,timeout=4) as response:
                return json.load(response)
        payload=dict(sid="same",op="save",pin=dict(role="user"),fp="test",text="new pin")
        def folder(provider):
            return self.srv.DATA_DIR/"pinned"/library.digest(provider+":same")
        for provider in ("agy","codex"):
            request("library/pins",dict(payload,provider=provider))
        self.assertTrue(request("sessions/codex/same")["ok"])
        self.assertFalse(folder("codex").exists())
        self.assertTrue(list(folder("agy").glob("*.md")))
        with self.assertRaises(urllib.error.HTTPError):
            request("library/pins",dict(payload,provider="codex"))
        self.assertFalse(folder("codex").exists())
        note=folder("agy")/"notes.md"
        note.write_text("unrelated")
        self.assertTrue(request("sessions/agy/same")["ok"])
        self.assertEqual(list(folder("agy").iterdir()),[note])

    def test_codex_quota_force_and_phone_redaction(self):
        sample = dict(account="sample@example.invalid", plan="plus", fiveH=85)
        with patch.object(self.srv, "get_codex_quota", return_value=sample) as read:
            self.assertEqual(self.request("quota/codex?force=1")["account"],sample["account"])
            read.assert_called_once_with(force=True)
            with patch.object(self.srv.Handler,"phone",True,create=True):
                mobile = self.request("quota/codex")
                self.assertNotIn(sample["account"],json.dumps(mobile))
                self.assertEqual(mobile["fiveH"],85)
                read.assert_called_with(force=False)

    def test_on_send_telemetry(self):
        from app.providers.sessions_index import _original
        with patch.object(self.srv, "_worker") as worker, \
                patch.object(self.ws, "get_session_cwd", return_value=self.project), \
                patch.object(self.srv, "get_codex_quota", return_value=dict(fiveH=55, week=29)) as read:
            stream = worker.return_value.stream_prompt
            stream.return_value.get.return_value = dict(type="done")

            def send(prov, text, on=True):
                payload = dict(text=text, cwd=self.project, images=[], telemetry=on)
                list(self.srv._stream(prov+":fixture", payload, lambda: False))
                self.assertEqual(payload["text"], text)
                return stream.call_args.args[2][0]["text"]

            self.assertEqual(send("agy", "test"), "test")
            self.assertEqual(send("codex", "test", False), "test")
            self.assertEqual(send("codex", "/compact"), "/compact")
            self.assertFalse(read.called)
            sent = send("codex", "繼續")
            self.assertIn("5H 剩 55% | 週 剩 29%", sent)
            self.assertEqual(_original(sent), "繼續")
            self.assertEqual(send("codex", sent), sent)
            self.assertEqual(_original(send("codex", "").strip()), "")
            read.return_value["fiveH"] = 49
            self.assertIn("5H 剩 49%", send("codex", "排隊後"))

    def test_agy_transcript_supplements_acp_once(self):
        import queue
        from app.providers import sessions_index as idx
        home = self.ws.new_home("agy")
        self.ws.bind_home("agy", "neon", home)
        path = idx.agy_transcript("neon")
        path.parent.mkdir(parents=True,exist_ok=True)
        def stream(cwd, sid, blocks, stopping, **kw):
            events = queue.Queue()
            text = blocks[0]["text"]
            rows = [dict(type="USER_INPUT",content=text)]
            if text == "/compact":
                rows.append(dict(type="CHECKPOINT",status="DONE",content="summary"))
            else:
                rows.extend([dict(type="PLANNER_RESPONSE",input_tokens=1,cache_read_tokens=4,output_tokens=3),
                             dict(type="PLANNER_RESPONSE",input_tokens=7,cache_read_tokens=0,output_tokens=2)])
                events.put(dict(type="usage",stats=dict(ctxUsed=9,ctxMax=1048576)))
            with path.open("ab") as dest:
                for row in rows:
                    dest.write(json.dumps(row).encode()+b"\n")
            events.put(dict(type="done"))
            return events
        with patch.object(self.srv, "_worker") as worker:
            worker.return_value.stream_prompt.side_effect = stream
            for mid,text in [("unit-call","test"),("unit-compact","/compact")]:
                self.request("sessions/agy/neon/prompt",dict(messageId=mid,text=text))
                snap=self.until("sessions/agy/neon/",lambda r:not r["active"] and not r["queue"])
                if text=="/compact":
                    self.assertEqual(sum(e["type"]=="compacted" for e in snap["events"]),1)
                else:
                    last = [e["stats"] for e in snap["events"] if e["type"]=="usage"][-1]
                    self.assertEqual((last["ctxMax"],last["cacheHitPct"]),(1048576,0))
        row, = self.request("analytics/summary?days=7")["providers"]
        self.assertEqual((row["inputTokens"],row["cachedTokens"],row["outputTokens"]),(12,4,5))

    def test_agy_mode_consent_and_stdio(self):
        from app.session_meta import SessionMetaStore
        home = self.ws.new_home("agy")
        self.ws.bind_home("agy", "neon", home)
        path = "sessions/agy/neon/"
        cwd = self.ws.get_session_cwd("agy", "neon")
        def choose(value, confirm=False, remember=False, local=True, host=None, origin=None):
            req = urllib.request.Request(self.url+path+"config", json.dumps(dict(
                configId="agy_access", value=value, confirmFull=confirm, rememberFull=remember)).encode(),
                {"Host":host or self.url.split("/")[2],
                 "Origin":origin or (self.url.removesuffix("/api/") if local else "https://example.org"),
                 "X-AGY-Token":self.srv.CSRF_TOKEN, "Content-Type":"application/json"})
            with urllib.request.urlopen(req, timeout=3) as r:
                return json.load(r)["agyAccess"]
        for args in [("full",), ("full_saved",True), ("full",True,False,False), ("typo",True)]:
            with self.assertRaises(urllib.error.HTTPError):
                choose(*args)
        alias = f"localhost:{self.port}"
        external = f"test.invalid:{self.port}"
        with patch.object(self.srv, "EXTRA_ALLOWED_HOSTS", {external}):
            with self.assertRaises(urllib.error.HTTPError):
                choose("full", True, host=external, origin="http://"+external)
        with self.assertRaises(urllib.error.HTTPError):
            choose("full", True, host=alias)
        self.assertEqual(choose("full", True, host=alias, origin="http://"+alias), "full")
        self.assertEqual(choose("ask"), "ask")
        self.assertEqual(choose("full",True),"full")
        self.assertFalse(SessionMetaStore(self.srv.DATA_DIR).remembers_full("neon",cwd,"agy"))
        self.assertEqual(choose("full_saved",True,True),"full_saved")
        reloaded = SessionMetaStore(self.srv.DATA_DIR)
        self.assertTrue(reloaded.remembers_full("neon",cwd,"agy"))
        self.assertFalse(reloaded.remembers_full("neon",cwd+"other","agy"))
        self.assertFalse(reloaded.remembers_full("neon",cwd,"codex"))
        self.assertEqual(self.request(path+"history")["agyAccess"], "full_saved")
        cli = """
import json,sys
def send(**msg):
    print(json.dumps(msg),flush=True)
for line in sys.stdin:
    m=json.loads(line)
    if m.get("method") in ("initialize","session/load"):
        send(id=m["id"],result={})
    elif m.get("method")=="session/prompt":
        current=m["id"]
        send(id="req",method="session/request_permission",params={"sessionId":"neon",
            "toolCall":{"toolCallId":"demo"},
            "options":[{"kind":"allow_always","optionId":"always"},{"kind":"allow_once","optionId":"once"}]})
    elif m.get("id")=="req":
        choice=m["result"]["outcome"]
        send(method="session/update",params={"sessionId":"neon","update":{
          "sessionUpdate":"agent_message_chunk","content":{"text":choice.get("optionId",choice["outcome"])}}})
        send(id=current,result={"stopReason":"end_turn"})
"""
        with patch("app.providers.acp_client._build_cmd",return_value=[sys.executable,"-I","-u","-c",cli]):
            try:
                self.request(path+"prompt",dict(messageId="test-auto-1",text="auto"))
                snap=self.until(path,lambda x:not x["active"] and not x["queue"])
                self.assertTrue(any(e.get("text")=="once" for e in snap["events"]),snap)
                self.assertTrue(any(e.get("autoApproved") and e["id"]=="demo" for e in snap["events"]))
                self.assertFalse(snap["permissions"])
                self.assertEqual(choose("ask"),"ask")
                self.assertFalse(SessionMetaStore(self.srv.DATA_DIR).remembers_full("neon",cwd,"agy"))
                self.request(path+"prompt",dict(messageId="test-ask-2",text="ask"))
                snap=self.until(path,lambda x:x["permissions"])
                with self.assertRaises(urllib.error.HTTPError):
                    choose("full",True)
                self.request(path+"permission",dict(requestId=snap["permissions"][0]["requestId"],allow=False))
                self.until(path,lambda x:not x["active"])
            finally:
                self.srv.ACP_POOL.close_all()

    def test_access_only_for_idle_confirmed_conversation(self):
        from app.providers.native_codex import NativeCodex
        sid="private-test"
        home=self.ws.new_home("codex")
        self.ws.bind_home("codex",sid,home)
        proc=self.srv.ACP_POOL.get("codex",sid)
        proc.native=NativeCodex(proc)
        proc.session_id=sid
        proc.native.model="mock"
        proc.native.models["mock"]=[]
        path="sessions/codex/"+sid+"/config"
        def choose(value,confirmed=False,remember=False):
            req=urllib.request.Request(self.url+path,json.dumps(dict(configId="access",value=value,
                confirmFull=confirmed,rememberFull=remember)).encode(),{"Origin":self.url.removesuffix("/api/"),
                "X-AGY-Token":self.srv.CSRF_TOKEN,"Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=3) as r:
                return json.load(r)["configOptions"][-1]["currentValue"]
        with patch.object(proc,"open_session",return_value={}):
            with self.assertRaises(urllib.error.HTTPError):
                choose("full")
            self.assertEqual(choose("full",True),"full")
            from app.session_meta import SessionMetaStore
            reload_store = lambda: SessionMetaStore(self.srv.DATA_DIR)
            cwd = self.ws.get_session_cwd("codex",sid)
            self.assertFalse(reload_store().remembers_full(sid,cwd))
            with self.assertRaises(urllib.error.HTTPError):
                choose("full_saved",True)
            self.assertEqual(choose("full_saved",True,True),"full_saved")
            with patch.object(self.srv,"META",reload_store()), patch.dict(self.srv._ACCESS,{},clear=True):
                self.assertEqual(self.srv._access_for(sid,cwd),"full_saved")
                self.assertEqual(self.srv._access_for(sid,cwd+"2"),"ask")
                self.assertEqual(self.srv._access_for("other",cwd),"ask")
                from app.providers.acp_client import AcpPool
                with patch.object(self.srv,"ACP_POOL",AcpPool()):
                    restored = self.srv._worker("codex",sid,cwd)
                    self.assertEqual(restored.access,"full_saved")
                    restored.session_id, restored.cwd = sid, cwd
                    restored._alive = False
                    self.assertEqual(self.srv._worker("codex",sid,cwd+"2").access,"ask")
                    self.assertEqual(self.srv._worker("codex",sid,cwd).access,"full_saved")
            box=self.srv.inbox()
            with patch.object(box,"_queue",return_value=["waiting"]):
                with self.assertRaises(urllib.error.HTTPError):
                    choose("ask")
            self.assertEqual(choose("ask"),"ask")
            self.assertFalse(reload_store().remembers_full(sid,cwd))
        with self.assertRaises(urllib.error.HTTPError):
            self.request("sessions/codex/"+sid+"/explain_permission",dict(requestId="no-such-request"))

    def test_activity_changes_only_limit(self):
        self.assertEqual(self.request("activity")["limit"], 3)
        for bad in (True, -1, 5, "2"):
            with self.assertRaises(urllib.error.HTTPError):
                self.request("activity", {"limit":bad})
        self.assertEqual(self.request("activity", {"limit":2})["limit"],2)
        self.assertEqual(self.request("activity")["jobs"],[])

    def test_busy_port_no_recovery_or_takeover(self):
        with self.assertRaises(OSError):
            with self.srv.LocalServer(("127.0.0.1",self.port), self.srv.Handler):
                pass
        self.assertTrue(self.request("health")["ok"])
        self.assertIsNone(self.srv._INBOX)

    def test_strata_truncated_response_is_not_success(self):
        from io import BytesIO
        provider=self.srv.STRATA
        provider._model_cache="mock"
        s=provider.create_session(self.project)
        partial=b'data: {"choices":[{"delta":{"content":"part"}}]}\n\n'
        for tail,expected in [(b"","error"),(b"data: [DONE]\n\n","done")]:
            with patch("app.providers.strata.open_model",return_value=BytesIO(partial+tail)):
                events=list(provider.stream_chat(s["id"],self.project,"question"))
            self.assertEqual([e["type"] for e in events],["sent","text",expected])
        self.assertEqual(len(provider.get_history(s["id"])),2)

    def test_strata_order_is_preserved(self):
        from io import BytesIO
        provider = self.srv.STRATA
        provider._model_cache = "mock"
        sid = provider.create_session(self.project)["id"]
        deltas = [dict(content="一"), dict(reasoning_content="核對"), dict(content="二")]
        lines = ["data: "+json.dumps({"choices":[{"delta":d}]}) for d in deltas]
        with patch("app.providers.strata.open_model", return_value=BytesIO("\n".join(lines+["data: [DONE]"]).encode())):
            events = list(provider.stream_chat(sid, self.project, "test"))
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual([p["field"] for p in provider.get_history(sid)[-1]["parts"]],
                         ["text", "thought", "text"])

    def test_image_upload_and_strata_history(self):
        from io import BytesIO
        from native_smoke import PNG
        rec = self.srv.STRATA.create_session(self.project)
        path = "sessions/strata/" + rec["id"] + "/"
        with self.assertRaises(urllib.error.HTTPError):
            self.request(path+"prompt", dict(messageId="bad-image", text="test",
                                             images=[dict(mimeType="image/png",data="YWJj")]))
        self.srv.STRATA._model_cache = "mock"
        images = [dict(mimeType="image/png", data=PNG)]
        with patch("app.providers.strata.open_model",return_value=BytesIO(b"data: [DONE]\n\n")):
            result = list(self.srv.STRATA.stream_chat(rec["id"],self.project,"image",images=images))
        self.assertEqual(result[-1]["type"],"done")
        self.assertEqual(self.srv.STRATA.get_history(rec["id"])[0]["images"],images)

    def test_project_group_is_not_the_session_home(self):
        sessions = []
        for provider in ("agy","codex","strata"):
            home = self.ws.new_home(provider)
            self.ws.bind_home(provider,"same-id",home,self.project)
            sessions.append(str(home))
        groups = self.request("bootstrap")["workspaces"]
        project = next(g for g in groups if g["path"]==self.project)
        self.assertEqual(len(project["sessions"]),3)
        self.assertEqual({s["cwd"] for s in project["sessions"]},set(sessions))
        self.assertEqual(sum(len(g["sessions"]) for g in groups),3)
        self.assertTrue(all(g["path"] not in sessions for g in groups))
        endpoint = "sessions/agy/same-id/project"
        with self.assertRaises(urllib.error.HTTPError):
            self.request(endpoint,dict(project=sessions[1]))
        self.request(endpoint,dict(project=""))
        independent = next(g for g in self.request("bootstrap")["workspaces"] if g["kind"]=="independent")
        self.assertEqual([s["provider"] for s in independent["sessions"]],["agy"])
        self.request(endpoint,dict(project=self.project))
        self.ws.remove_workspace(self.project)
        independent = next(g for g in self.request("bootstrap")["workspaces"] if g["kind"]=="independent")
        self.assertEqual({s["cwd"] for s in independent["sessions"]},set(sessions))
        self.assertTrue(all(Path(path).is_dir() for path in sessions))

    def test_isolated_strata(self):
        a,b = [self.request("sessions/create",{"provider":"strata","project":self.project})["session"] for _ in range(2)]
        self.assertEqual(len({a["cwd"],b["cwd"],self.project}),3)
        self.assertEqual(self.request("sessions/strata/"+a["id"]+"/history?cwd=ignored")["cwd"],a["cwd"])
        self.assertEqual(self.request("bootstrap")["totalSessions"],2)
        with self.assertRaises(ValueError):
            self.ws.get_session_cwd("codex",a["id"],a["cwd"])

    def test_first_turn_not_required(self):
        with patch.object(self.srv.ACP_POOL,"get") as get:
            get.return_value.open_session.return_value={"sessionId":"newtest"}
            s=self.request("sessions/create",{"provider":"codex"})["session"]
            get.return_value.open_session.assert_called_once_with(s["cwd"],"")
            self.assertTrue((Path(s["cwd"])/"AGENTS.md").is_file())
            self.assertEqual(self.request("bootstrap")["totalSessions"],1)
            self.request("sessions/codex/newtest/attach",{"cwd":self.project})
            get.return_value.open_session.assert_called_with(s["cwd"],"newtest")

    def test_missing_home_stops_attach(self):
        with patch.object(self.srv.ACP_POOL,"get") as get:
            folder=self.ws.new_home("agy")
            self.ws.bind_home("agy","lost",folder)
            folder.rename(folder.with_name("moved"))
            with self.assertRaises(urllib.error.HTTPError) as cm:
                self.request("sessions/agy/lost/attach",{"cwd":self.project})
            self.assertEqual(cm.exception.code,400)
            get.assert_not_called()


    def test_durable_acp_http(self):
        # Real stdio process, no native harness/account. First turn waits for permission.
        cli = """
import json,sys,time
def send(**msg):
    print(json.dumps(msg),flush=True)
for line in sys.stdin:
    m=json.loads(line)
    method=m.get("method")
    if method in ("initialize","session/load"):
        send(id=m['id'],result={})
    elif method=="session/prompt":
        current=m["id"]
        text=m["params"]["prompt"][0]["text"]
        if text=="first":
            send(id="ask",method="session/request_permission",params={"sessionId":"one","options":[{"kind":"allow_once","optionId":"ok"}]})
        else:
            send(method="session/update",params={"sessionId":"one","update":{"sessionUpdate":"agent_message_chunk","content":{"text":text}}})
            send(id=current,result={"stopReason":"end_turn"})
    elif method=="session/cancel":
        time.sleep(.18)
        send(id=current,result={"stopReason":"cancelled"})
"""
        folder=self.ws.new_home("codex")
        self.ws.bind_home("codex","one",folder)
        path="sessions/codex/one/"
        def send(text, **extras):
            return self.request(path+"prompt",dict(messageId="message-"+text,text=text,**extras))
        with patch("app.providers.acp_client._build_cmd",return_value=[sys.executable,"-I","-u","-c",cli]):
            try:
                send("first")
                snap=self.until(path,lambda x:x["permissions"])
                self.assertEqual(snap["permissions"],self.request(path+"turns")["permissions"])
                token=snap["permissions"][0]["requestId"]
                self.request(path+"permission",dict(requestId=token,allow=False))
                self.assertFalse(self.request(path+"turns")["permissions"])
                send("waiting")
                self.assertTrue(send("waiting")["duplicate"])
                with self.assertRaises(urllib.error.HTTPError):
                    self.request(path+"cancel",{"messageId":"stale-id"})
                send("interrupt",interruptId="message-first")
                waiting=self.request(path+"turns")
                self.assertEqual(waiting["active"]["status"],"stopping")
                self.assertEqual(waiting["queue"],["message-interrupt","message-waiting"])
                self.until(path,lambda x:not x["active"] and not x["queue"])
                d=self.request(path+"turns?cursor="+snap["cursor"])
                self.assertEqual([e["status"] for e in d["events"] if e["type"]=="finish"],["stopped","done","done"])
                self.assertEqual([e["text"] for e in d["events"] if e["type"]=="text"],["interrupt","waiting"])
                self.assertEqual(self.request(path+"turns?cursor="+d["cursor"])["events"],[])
                self.assertEqual(send("first")["status"],"stopped")
            finally:
                p=self.srv.ACP_POOL.get("codex","one").proc
                if p:
                    p.stdin.close()
                    p.wait(timeout=5)
                    p.stdout.close()

    def test_disconnect_and_lost_ack(self):
        sess=self.request("sessions/create",{"provider":"strata"})["session"]
        path="sessions/strata/"+sess["id"]+"/"
        gate=threading.Event()
        calls=[]
        def stream(sid,cwd,text,thinking,images):
            calls.append((cwd,text,images))
            yield {"type":"text","text":"part"}
            if text=="one":
                gate.wait(3)
                return
            yield {"type":"done"}
        self.srv.STRATA.stream_chat=stream
        first=dict(text="one",messageId="first-id")
        self.request(path+"prompt",first)
        self.until(path,lambda x:x["active"])
        self.assertTrue(self.request(path+"prompt",first)["duplicate"])
        with self.assertRaises(urllib.error.HTTPError):
            self.request(path+"prompt",dict(first,text="changed"))
        from native_smoke import PNG
        img=[dict(mimeType="image/png",data=PNG)]
        self.request(path+"prompt",dict(messageId="second-id",text="two",images=img))
        gate.set()
        snap=self.until(path,lambda x:x["hold"])
        self.assertEqual(snap["last"]["status"],"unknown")
        self.assertEqual(snap["queue"],["second-id"])
        self.assertEqual(len(calls),1)
        self.request(path+"resume",dict(lastId="first-id"))
        self.until(path,lambda x:x["last"]["id"]=="second-id")
        self.assertEqual(calls[-1],(sess["cwd"],"two",img))
        self.assertEqual(self.request(path+"turns?messageId=first-id")["turn"]["status"],"unknown")

    def test_local_options_queued_and_validated(self):
        sess = self.request("sessions/create", {"provider":"strata"})["session"]
        path = "sessions/strata/" + sess["id"] + "/"
        gate = threading.Event()
        self.addCleanup(gate.set)
        seen = []

        def stream(sid, cwd, text, thinking, images, settings=None):
            seen.append((text, settings))
            yield {"type":"sent"}
            if text == "one":
                gate.wait(3)
            yield {"type":"done","stopReason":"end_turn"}

        self.srv.STRATA.stream_chat = stream
        first = dict(messageId="first-id",text="one",localSettings={"temperature":0,"effort":"low","modelId":"a"})
        for invalid in ({"effort":"unknown"},{"effort":False},{"useWorkspaceRules":1},{"modelId":""},
                        {"max_tokens":32769},{"top_p":0},{"model":"other"},{"temperature":False}):
            with self.assertRaises(urllib.error.HTTPError):
                self.request(path+"prompt",dict(first,localSettings=invalid))
        self.request(path+"prompt",first)
        self.until(path,lambda x:x["active"])
        with self.assertRaises(urllib.error.HTTPError):
            self.request(path+"prompt",dict(first,localSettings={"temperature":1}))
        second = dict(messageId="second-id",text="two",localSettings={"top_p":0.75,"max_tokens":4000,"effort":"high","modelId":"b"})
        self.request(path+"prompt",second)
        self.assertEqual(self.request(path+"turns")["queue"],["second-id"])
        gate.set()
        self.until(path,lambda x:x.get("last") and x["last"]["id"]=="second-id")
        self.assertEqual(seen,[("one",first["localSettings"]),("two",second["localSettings"])])

    def test_six_local_efforts_and_rules(self):
        from io import BytesIO
        provider = self.srv.STRATA
        provider._model_cache = "test"
        (Path(self.project) / "AGENTS.md").write_text("fixture rules", encoding="utf8")
        for index, effort in enumerate(("default", "off", "low", "medium", "high", "xhigh")):
            opts = dict(effort=effort, useWorkspaceRules=index % 2 == 0)
            with patch("app.providers.strata.open_model", return_value=BytesIO(b"data: [DONE]\n\n")) as post:
                list(provider.stream_chat("sample", self.project, "hello", True, settings=opts))
            body = json.loads(post.call_args.args[0].data)
            expect = {} if effort == "default" else {"enable_thinking": effort != "off"}
            if index > 1:
                expect["reasoning_effort"] = effort
            self.assertEqual(body.get("chat_template_kwargs"), expect or None)
            self.assertNotIn("effort", body)
            self.assertNotIn("useWorkspaceRules", body)
            self.assertEqual("fixture rules" in body["messages"][0]["content"], index % 2 == 0)
            self.assertEqual(opts["effort"], effort)

    def test_local_catalog_and_model_selection(self):
        from io import BytesIO
        from app.providers.quota import get_strata_quota
        provider = self.srv.STRATA
        inventory = json.dumps({"data":[{"id":"one"},{"id":"two","meta":{"n_ctx":262144}}]}).encode()
        stream = b'data: {"usage":{"total_tokens":200}}\n\ndata: [DONE]\n\n'
        with patch("app.providers.strata.open_model", side_effect=[BytesIO(inventory), BytesIO(inventory), BytesIO(stream)]) as http:
            self.assertEqual(get_strata_quota(provider)["models"], ["one", "two"])
            events = list(provider.stream_chat("one", self.project, "test", settings={"modelId":"two"}))
        body = json.loads(http.call_args.args[0].data)
        self.assertEqual(body["model"], "two")
        self.assertNotIn("modelId", body)
        self.assertEqual(provider._model_cache, "one")
        self.assertEqual(next(e["stats"]["ctxMax"] for e in events if e["type"]=="usage"), 262144)
        self.assertEqual(provider.get_history("one")[-1]["model"], "two")

    def test_removed_local_model_never_falls_back(self):
        provider = self.srv.STRATA
        with patch.object(provider, "health", return_value={"models":["other"]}), patch("app.providers.strata.open_model") as post:
            events = list(provider.stream_chat("fixture", self.project, "test", settings={"modelId":"gone"}))
        post.assert_not_called()
        self.assertTrue(events[0]["failed"])
        self.assertEqual(provider.get_history("fixture"), [])

    def test_local_history_budget_keeps_old_text(self):
        from io import BytesIO
        local = self.srv.STRATA
        local._model_cache = "mock"
        history = [{"role":role,"text":str(i)+role,"images":[{"data":"HIDDEN"}]}
                   for i in range(20) for role in ("user","assistant")]
        local._session_file("long").write_text(json.dumps(dict(messages=history)),encoding="utf8")
        with patch("app.providers.strata.open_model",return_value=BytesIO(b"data: [DONE]\n\n")) as mock:
            list(local.stream_chat("long",self.project,"today"))
        body=json.loads(mock.call_args.args[0].data)
        self.assertEqual(len(body["messages"]),42)
        self.assertEqual(body["messages"][1]["content"],"0user")
        self.assertNotIn("HIDDEN",str(body))

    def test_briefings_desktop_and_forward(self):
        for route,body in [("briefings",{"action":"list"}),
                            ("sessions/codex/sample/forward",dict(cwd=self.project,text="測試"))]:
            with self.assertRaises(urllib.error.HTTPError):
                self.request(route,body)
            req = urllib.request.Request(self.url+route,json.dumps(body).encode(),
                    {"Origin":f"http://127.0.0.1:{self.port}","X-AGY-Token":self.srv.CSRF_TOKEN,
                     "Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=3) as resp:
                result=json.load(resp)
            if route=="briefings":
                self.assertEqual(result["jobs"],[])
            else:
                self.assertEqual(Path(result["path"]).read_text("utf8"),"測試")

    def test_local_replace_retries_and_preserves_original(self):
        from io import BytesIO
        local=self.srv.STRATA
        local._model_cache="mock"
        fp=local._session_file("busy")
        original=Path.replace
        attempts=[]
        def replace(src,target):
            attempts.append(target)
            if len(attempts)==1:
                raise PermissionError()
            return original(src,target)
        def run():
            with patch("app.providers.strata.open_model",return_value=BytesIO(b"data: [DONE]\n\n")):
                return list(local.stream_chat("busy",self.project,"today"))[-1]
        with patch.object(Path,"replace",replace):
            self.assertEqual(run()["type"],"done")
        self.assertGreaterEqual(len(attempts),2)
        before=fp.read_bytes()
        with patch.object(Path,"replace",side_effect=PermissionError()):
            self.assertTrue(run()["failed"])
        self.assertEqual(before,fp.read_bytes())
        self.assertFalse(list(fp.parent.glob("busy.*.tmp")))

    def test_local_change_during_queue_blocked(self):
        from app.capabilities import update_local_llm_url
        box = self.srv.inbox()
        with box.changed:
            box.db.execute("INSERT INTO turns(id,session,digest,status,priority) VALUES('wait','strata:a','','queued',1)")
            try:
                with self.assertRaisesRegex(ValueError,"排隊"):
                    update_local_llm_url(self.srv.DATA_DIR,self.srv.STRATA,"http://127.0.0.1:1/v1",inbox=box)
            finally:
                box.db.execute("DELETE FROM turns WHERE id='wait'")

    def test_local_options_on_wire(self):
        from io import BytesIO
        local = self.srv.STRATA
        local._model_cache = "mock"
        opts = dict(temperature=0, top_p=.7, max_tokens=1234)
        with patch("app.providers.strata.open_model",return_value=BytesIO(b"data: [DONE]\n\n")) as mock:
            list(local.stream_chat("sample",self.project,"hello",True,settings=opts))
        body = json.loads(mock.call_args.args[0].data)
        self.assertEqual({k:body[k] for k in opts},opts)
        self.assertTrue(body["chat_template_kwargs"]["enable_thinking"])

    def test_console_requires_origin(self):
        body = dict(provider="codex",action="status")
        with patch.object(self.srv,"account_console") as start:
            with self.assertRaises(urllib.error.HTTPError) as exc:
                self.request("account/console",body)
            self.assertEqual(exc.exception.code,403)
            start.assert_not_called()
            req = urllib.request.Request(self.url+"account/console",json.dumps(body).encode(),
                {"Origin":f"http://127.0.0.1:{self.port}","X-AGY-Token":self.srv.CSRF_TOKEN,
                 "Content-Type":"application/json"})
            with urllib.request.urlopen(req,timeout=3) as response:
                self.assertTrue(json.load(response)["started"])
            start.assert_called_once_with("codex","status")

    def test_console_switch_needs_explicit_confirmation(self):
        from app import desktop
        from unittest.mock import call
        with self.assertRaises(ValueError):
            desktop.account_console("codex","invalid")
        with patch("builtins.print"), patch("builtins.input",return_value="no") as answer, \
                patch.object(desktop.subprocess,"call",return_value=0) as run:
            desktop.interactive("codex.exe","switch")
            run.assert_not_called()
            answer.return_value = "SWITCH"
            desktop.interactive("codex.exe","switch")
            self.assertEqual(run.call_args_list,[call(["codex.exe","logout"]),call(["codex.exe","login"])])
            run.reset_mock()
            run.return_value = 1
            desktop.interactive("agy.exe","switch")
            run.assert_called_once_with(["agy.exe","logout"])

    @unittest.skipUnless(sys.platform=="win32","Windows focus")
    def test_launch_only_focuses_tab_with_unique_marker(self):
        from app import desktop
        with patch.object(desktop.webbrowser,"open") as launch, patch.object(desktop.ctypes,"WinDLL") as dll:
            user = dll.return_value
            def get_title(hwnd, buf, size):
                marker = launch.call_args.args[0].split("#launch=")[-1]
                buf.value = ("AGY-unrelated" if hwnd==1 else marker) + " Workspace"
            user.GetWindowTextW.side_effect = get_title
            user.EnumWindows.side_effect = lambda visit, arg: visit(1,arg) and visit(2,arg)
            user.IsIconic.return_value = True
            desktop.open_workspace(self.url)
            user.ShowWindow.assert_called_once_with(2,9)
            user.SetForegroundWindow.assert_called_once_with(2)
