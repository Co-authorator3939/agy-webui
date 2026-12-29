import json
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from app import briefings as br
from app.providers.acp_client import AcpProcess
from app.workspaces import WorkspaceManager


NOW = datetime(2026,12,28,8,0,tzinfo=br.TZ)
NOTE = dict(kind="note",title="準備",enabled=True,keywords="早餐")
HOOK = "https://discord.com/api/webhooks/"+"1"*18+"/"+"x"*48
URL = "https://example.org/feed.xml"


class FeedTests(unittest.TestCase):
    def test_parse_and_collect(self):
        xml = """<rss><channel>
         <item><title>今日 CLI</title><link>/new#item</link><pubDate>Mon, 28 Dec 2026 07:45:00 +0800</pubDate></item>
         <item><title>昨日 CLI</title><link>/old</link><pubDate>Fri, 25 Dec 2026 07:45:00 +0800</pubDate></item>
         <item><title>其他</title><link>/skip</link></item>
        </channel></rss>"""
        feed = """<feed xmlns="http://www.w3.org/2005/Atom">
         <entry><title>開發</title><link href="/new"/><updated>2026-12-27T23:40:00Z</updated></entry>
         <entry><title>開發</title><link href="/unknown"/></entry>
        </feed>"""
        def fetch(src):
            if src=="https://example.org/error":
                raise ValueError("HTTP 429")
            return br.parse_feed((xml if src==URL else feed).encode(),URL)
        self.assertEqual(fetch("https://example.org/atom")[0]["at"], NOW.timestamp()-1200)
        spec=br.normalize(dict(kind="digest",title="測試",sources=URL+"\nhttps://example.org/atom\nhttps://example.org/error",keywords="cli，開發"))
        report=br.collect(spec,NOW,fetch)
        self.assertEqual([x["url"] for x in report["items"]],["https://example.org/new","https://example.org/unknown"])
        self.assertIn("HTTP 429",report["text"])
        self.assertIn("時間未知",report["text"])
        for old in ("r/test", "https://www.reddit.com/r/test/new/.rss"):
            with self.assertRaisesRegex(ValueError, "Reddit"):
                br.feed_url(old)

    def test_reject_invalid_sources(self):
        for raw in (b"<!DOCTYPE root><rss/>",b"x"*(br.MAX_FEED+1),b"<html/>"):
            with self.assertRaises(ValueError):
                br.parse_feed(raw,URL)
        for bad in ("http://example.org","https://a:b@example.org","https://example.org:80","r/../../x"):
            with self.assertRaises(ValueError):
                br.feed_url(bad)
        with patch.object(br.socket,"getaddrinfo",return_value=[(2,1,0,None,("127.0.0.1",443))]),patch.object(br.socket,"create_connection") as connect:
            with self.assertRaises(ValueError):
                br.PublicFeed("example.org").connect()
            connect.assert_not_called()

    def test_discord_wire(self):
        self.assertIsNone(br.webhook(HOOK.replace("discord.com","discord.com.example.org")))
        with patch.object(br.http.client,"HTTPSConnection") as https:
            conn=https.return_value
            conn.getresponse.return_value.__enter__.return_value.status=200
            br.send_discord(dict(text="@everyone"+"🐉"*2100),br.webhook(HOOK))
            method,path,body,_=conn.request.call_args.args
            data=json.loads(body)
            self.assertEqual(method,"POST")
            self.assertTrue(path.endswith("?wait=true"))
            self.assertLess(len(data["content"].encode("utf-16-le")),4000)
            self.assertEqual(data["allowed_mentions"],{"parse":[]})
            self.assertEqual(data["flags"],4)


class BriefingTests(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root=Path(t.name)
        self.s=br.Briefings(self.root,HOOK)
        self.addCleanup(self.s.shutdown.set)

    def wait_for(self,check):
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            reports=self.s.action({})["reports"]
            if check(reports):
                return reports
            time.sleep(.02)
        self.fail(str(reports))

    def test_revisions_and_board(self):
        job=self.s.action(dict(action="save",task=NOTE))["jobs"][0]
        params=dict(id=job["id"],revision=job["revision"])
        updated=self.s.action(dict(action="save",task=dict(NOTE,enabled=False),**params))["jobs"][0]
        with self.assertRaises(ValueError):
            self.s.action(dict(action="delete",**params))
        self.s.tick(NOW)
        self.assertEqual(self.s.action({})["reports"],[])
        self.assertFalse(self.s.action(dict(action="delete",id=job["id"],revision=updated["revision"]))["jobs"])
        item=self.s.action(dict(action="board",title="做早餐"))["board"][0]
        self.assertTrue(self.s.action(dict(action="board",id=item["id"],done=True))["board"][0]["done"])

    @patch("app.briefings.send_discord")
    def test_manual_is_local_and_send_once(self,send):
        spec=dict(NOTE,notify=True)
        with self.assertRaises(ValueError):
            self.s.action(dict(action="save",task=spec))
        rid=self.s.action(dict(action="run",task=spec))["id"]
        send.assert_not_called()
        with self.assertRaises(ValueError):
            self.s.action(dict(action="send",id=rid))
        self.assertEqual(self.s.action(dict(action="send",id=rid,confirm=True))["status"],"已推送")
        with self.assertRaises(ValueError):
            self.s.action(dict(action="send",id=rid,confirm=True))
        self.assertNotIn(HOOK,json.dumps(self.s.action({})))
        send.assert_called_once()

    @patch("app.briefings.send_discord")
    def test_radar_restart_same_slot_and_next_day(self,send):
        job=dict(kind="radar",title="訂閱",sources=URL,enabled=True,notify=True)
        self.s.action(dict(action="save",task=job,confirm=True))
        with patch.object(br,"collect",side_effect=lambda *a:dict(items=[dict(url=URL,title="post")],text="1",errors=[])) as fetch:
            self.s.tick(NOW)
            self.s.tick(NOW)
            first=self.wait_for(lambda a:a and a[0]["delivery"]=="已推送")[0]
            self.s.action(dict(action="forget",id=first["id"]))
            br.Briefings(self.root,HOOK).tick(NOW)
            self.s.tick(NOW+timedelta(days=1))
            r=self.wait_for(lambda a:a and not a[0]["pending"])[0]
            self.assertIn("新增 0 則",self.s.action(dict(action="report",id=r["id"]))["text"])
            send.assert_called_once()
            self.assertEqual(fetch.call_count,2)

    @patch("app.briefings.send_discord")
    def test_no_silent_change_of_destination(self,send):
        self.s.action(dict(action="save",task=dict(NOTE,notify=True),confirm=True))
        other=br.Briefings(self.root,HOOK+"2")
        self.assertTrue(other.action({})["jobs"][0]["needsConfirmation"])
        other.tick(NOW)
        self.wait_for(lambda a:a and "已變更" in a[0]["delivery"])
        send.assert_not_called()

    def test_longer_digest_without_missed_push_replay(self):
        job=dict(kind="digest",title="digest",sources=URL,enabled=True)
        self.s.action(dict(action="save",task=job))
        def result(spec, now):
            return dict(items=[],text=str(spec.get("_window",86400)),errors=[])
        with patch.object(br,"collect",side_effect=result) as collect:
            self.s.tick(NOW)
            self.wait_for(lambda r:r and not r[0]["pending"])
            self.s.tick(NOW+timedelta(days=3))
            reports=self.wait_for(lambda r:len(r)==2 and not r[0]["pending"])
            self.assertEqual(collect.call_count,2)
            self.assertEqual(self.s.action(dict(action="report",id=reports[0]["id"]))["text"],str(3*86400))

    def test_no_skipped_slots_at_capacity(self):
        for i in range(6):
            self.s.action(dict(action="save",task=dict(NOTE,title=str(i),days=[0])))
        self.s.tick(NOW+timedelta(days=1))
        self.assertFalse(self.s.action({})["reports"])
        with self.s.running,self.s.running,self.s.running:
            self.s.tick(NOW)
            self.s.tick(NOW)
            self.assertEqual(len(self.s.action({})["reports"]),6)
        self.wait_for(lambda a:len(a)==6 and all(not r["pending"] for r in a))

    def test_media_and_partial_preview(self):
        w=WorkspaceManager(self.root/"data",self.root/"homes")
        folder=Path(w.create_workspace("demo")["path"])
        (folder/"demo.gif").write_bytes(b"GIF89a"+b"\0"*140000)
        image=w.read_file(str(folder),"demo.gif")
        self.assertTrue(image["preview"].startswith("data:image/gif;base64,"))
        self.assertFalse(image["truncated"])
        (folder/"large.txt").write_bytes(b"a"*140000)
        text=w.read_file(str(folder),"large.txt")
        self.assertTrue(text["truncated"])
        self.assertEqual(len(text["content"]),131072)

    def test_file_forward(self):
        w=WorkspaceManager(self.root/"data",self.root/"homes")
        root=w.create_workspace("demo")["path"]
        text="🐉"*8000+" END"
        one=w.save_forward(root,text)
        two=w.save_forward(root,text)
        self.assertNotEqual(one,two)
        self.assertEqual(one.parent,Path(root)/".agy-attachments")
        self.assertFalse(list(Path(root).glob("forward_*.md")))
        ignore=one.parent/".gitignore"
        self.assertEqual(ignore.read_text().strip(),"*")
        ignore.write_text("!*.md")
        with self.assertRaises(ValueError):
            w.save_forward(root,text)
        self.assertEqual(ignore.read_text(),"!*.md")
        self.assertEqual(len(list(one.parent.glob("forward_*.md"))),2)
        self.assertEqual(one.read_text("utf8"),text)
        with self.assertRaises(ValueError):
            w.save_forward(root,"a"*(4*1024*1024+1))

    def test_questions_no_secret_or_replay(self):
        acp=AcpProcess("codex")
        with patch.object(acp,"_emit") as event,patch.object(acp,"_send_raw") as raw:
            acp._ask_user(7,[dict(id="choice")])
            token=event.call_args.args[0]["requestId"]
            with self.assertRaises(ValueError):
                acp.answer_permission(token,True,[])
            acp.answer_permission(token,True,[" 第一項 "])
            raw.assert_called_once_with({"id":7,"result":{"answers":{"choice":{"answers":["第一項"]}}}})
            with self.assertRaises(ValueError):
                acp.answer_permission(token,True,["again"])
            acp._ask_user(8,[dict(id="pass",isSecret=True)])
            self.assertEqual(event.call_count,1)
            self.assertEqual(raw.call_args.args[0]["result"],{"answers":{}})
