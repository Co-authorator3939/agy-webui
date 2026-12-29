import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from app import library, agent_history, upgrade
from app.providers import sessions_index as idx
from app.session_meta import SessionMetaStore
from app.workspaces import WorkspaceManager


class LibraryTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.data=self.root/"new/data"

    def test_archive_and_category_survive_reload(self):
        meta=SessionMetaStore(self.data)
        meta.organize("agy","same",dict(category="測試",archived=True))
        meta=SessionMetaStore(self.data)
        self.assertEqual(meta.snapshot()["archived"],{"agy:same"})
        self.assertEqual(meta.snapshot()["categories"],{"agy:same":"測試"})
        with self.assertRaises(ValueError):
            meta.organize("agy","same",dict(category="a"*41))
        meta.organize("agy","same",dict(archived=False))
        snapshot=SessionMetaStore(self.data).snapshot()
        self.assertFalse(snapshot["archived"])
        self.assertIn("agy:same",snapshot["restored"])
        meta.set_pinned("codex","same",True)
        meta.set_pinned("agy","same",True)
        meta.order_pins(["codex:same","agy:same"])
        self.assertEqual(SessionMetaStore(self.data).snapshot()["pinOrder"],["codex:same","agy:same"])

    def test_archived_metadata_and_order_import(self):
        old=self.root/"old"
        old.mkdir()
        (old/"sessions_meta.json").write_text(json.dumps(dict(archived=["old1","gone"],
            titles={"old1":"Original"}, deleted=["gone"], customOrder={"group:docs":["old1","gone","two"]})))
        plan=upgrade.preview(old,self.data)[1]
        upgrade.publish(plan,self.data)
        meta=SessionMetaStore(self.data,upgrade.load(self.data))
        self.assertEqual(meta.snapshot()["archived"],{"agy:old1"})
        self.assertEqual(meta.snapshot()["titles"]["agy:old1"],"Original")
        self.assertEqual(meta.snapshot()["customOrder"]["docs"],["agy:old1","agy:two"])
        meta.organize("agy","old1",dict(archived=False))
        self.assertFalse(SessionMetaStore(self.data,plan).snapshot()["archived"])

    def test_local_chats_preview_retry_and_image(self):
        old=self.root/"old"
        folder=old/"local_chats"
        media=folder/"local_test_media"
        media.mkdir(parents=True)
        (media/"img_123.png").write_bytes(b"\x89PNG\r\n\x1a\n"+bytes(32))
        src=folder/"local_test.json"
        src.write_text(json.dumps(dict(cwd="outside",model="private",messages=[
            dict(role="user",text="hi",images=[dict(file="img_123.png"),dict(file="../../outside")]),
            dict(role="assistant",text="ok",tools=["private"]),dict(role="system",text="private") ])))
        before=src.read_bytes()
        args=[str(old),"--local-chats"]
        self.assertEqual(upgrade.main(args,self.data),0)
        self.assertFalse(self.data.exists())
        self.assertEqual(upgrade.main(args+["--apply"],self.data),0)
        out,=list((self.data/"strata_sessions").glob("*.json"))
        data=out.read_text("utf8")
        self.assertNotIn("private",data)
        row=json.loads(data)
        self.assertEqual(len(row["messages"][0]["images"]),1)
        self.assertEqual(row["cwd"],WorkspaceManager(self.data,self.root/"new/workspaces").get_session_cwd("strata",row["id"]))
        out.write_text("edited")
        self.assertEqual(upgrade.main(args+["--apply"],self.data),0)
        self.assertEqual(out.read_text(),"edited")
        self.assertEqual(src.read_bytes(),before)

    def test_skill_inventory_is_metadata_only(self):
        folder=self.root/".agents/skills/hello"
        folder.mkdir(parents=True)
        (folder/"SKILL.md").write_text("---\nname: hello\ndescription: example\n---\nprivate")
        with patch.object(Path,"home",return_value=self.root),patch.multiple(idx,ANTIGRAVITY_ROOT=self.root,CODEX_SESSIONS_ROOT=self.root/"sessions"):
            self.assertEqual(library.skills(),[dict(source="共用",description="example",name="hello")])

    def test_pin_persist_and_isolate(self):
        def act(op,key="agy:same",**kw):
            return library.pin_action(self.data,key,dict(op=op,fp="../../bad",**kw))
        text="line\r\n"*1200
        act("save",text=text,pin=dict(role="user",snippet="line"))
        self.assertEqual(act("read")["text"],text)
        self.assertFalse(act("list","codex:same")["pins"])
        self.assertEqual(len(list((self.data/"pinned").glob("*/*.md"))),1)
        act("remove")
        self.assertFalse(act("list")["pins"])

    def test_older_codex_chat_retained(self):
        with patch.object(idx,"CODEX_SESSIONS_ROOT",self.root):
            for i in range(65):
                sid="session-"+str(i)
                (self.root/("rollout-2026-"+sid+".jsonl")).write_text(
                    json.dumps(dict(type="session_meta",payload=dict(id=sid))))
            recent={s["id"] for s in idx.list_codex_sessions()}
            older=next("session-"+str(i) for i in range(65) if "session-"+str(i) not in recent)
            self.assertIn(older,{s["id"] for s in idx.list_codex_sessions(keep={older})})

    def test_child_metadata_and_events(self):
        dbpath=self.root/"jobs.db"
        db=sqlite3.connect(dbpath)
        db.execute("CREATE TABLE conversation_summaries(conversation_id,title,preview,step_count,last_modified_time,workspace_uris,parent_conversation_id,nesting_depth)")
        db.executemany("INSERT INTO conversation_summaries VALUES (?,?, '',4, '', '',?,?)",
                       [("parent1","example","",0),("child1","","parent1",1)])
        db.commit()
        db.close()
        with patch.multiple(idx,BRAIN_ROOT=self.root/"brain",SUMMARIES_DB=dbpath):
            for sid,records in [("parent1",[
                dict(type="PLANNER_RESPONSE",tool_calls=[dict(name="invoke_subagent",args=dict(Role="Illustrator",Prompt="demo"))]),
                dict(type="GENERIC",content="conversationId: child1")]),
                ("child1",[dict(type="GENERIC",status="ERROR",error="Bearer confidential"),
                           dict(type="PLANNER_RESPONSE",input_tokens=10,cache_read_tokens=20,output_tokens=3,content="ok")])]:
                path=idx.agy_transcript(sid)
                path.parent.mkdir(parents=True)
                path.write_text("\n".join(map(json.dumps,records)))
            sessions=idx.list_agy_sessions()
            self.assertEqual([(s["id"],s["childCount"]) for s in sessions],[("parent1",1)])
            row,=agent_history.inspect("parent1","child1")
            self.assertEqual((row["title"],row["prompt"],row["errors"],row["cached"]),("Illustrator","demo",1,20))
            self.assertNotIn("confidential",str(row))
            with self.assertRaises(ValueError):
                agent_history.inspect("parent1","wrong")

    def test_agent_excerpts_mask_credentials(self):
        for value in ["Cookie: private-sample", "ghp_"+"private-sample"*3,
                      "-----BEGIN "+"PRIVATE KEY-----\nprivate-sample",
                      "Authorization: Bearer private-sample"]:
            self.assertNotIn("private-sample", agent_history.clean(value))
        for key in ("AIza"+"a"*35, "AKIA"+"Z"*16, "ya29."+"x"*30, "d"*24+"."+"a"*6+"."+"z"*28):
            self.assertNotIn(key,agent_history.clean(key))
        self.assertEqual(agent_history.clean("12 tokens"), "12 tokens")

    def test_background_job_markers(self):
        self.assertTrue(idx._is_internal("你是測試的早報值班編輯"))
        self.assertTrue(idx._is_internal("你是 💡 4A 測試（Gemini 4 Argon）"))
        for title in ("你是早報編輯嗎？", "請整理早報", "【測試聊天室】", "你是友善精練的編輯"):
            self.assertFalse(idx._is_internal(title))

    def test_distribution_filters(self):
        from scripts import build_release as release
        samples = [b"ghp_"+b"x"*32, b"sk-"+b"f"*40,
                   b"https://%s@%s/" % (b"user:test", b"service.invalid"),
                   b"C:"+b"/Us"+b"ers/"+b"sample/project", b"/home"+b"/sample/project"]
        for data in samples:
            self.assertIsNotNone(release.SENSITIVE.search(data))
        with patch.object(release, "ROOT", self.root):
            sample = self.root / "sample.txt"
            sample.write_bytes(b"person@" + b"mail.invalid")
            with self.assertRaises(ValueError):
                release.release_data(sample.name)
            sample.write_bytes(b"plain text")
            self.assertEqual(release.release_data(sample.name), b"plain text")
        self.assertTrue(all(p in {".gitignore",".gitattributes",".github/workflows/ci.yml"}
                            or p.startswith(("tests/","scripts/")) for p in release.SOURCE_ONLY))
