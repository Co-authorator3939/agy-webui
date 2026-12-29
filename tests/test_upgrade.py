"""Synthetic 0.14.x fixtures only. No access to the user's old install."""
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from app import upgrade
from app.emojis import EmojiStore
from app.session_meta import SessionMetaStore
from app.providers import sessions_index as idx


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.src = root / "舊 版" / "agy_webui" / "data"
        self.dest = root / "new" / "data"
        (self.src / "codex").mkdir(parents=True)
        paths = patch.multiple(idx, BRAIN_ROOT=root / "brain", CODEX_SESSIONS_ROOT=root / "sessions")
        paths.start()
        self.addCleanup(paths.stop)
        self.write("sessions_meta.json", {
            "titles": {"same": "原名", "../bad": "bad", "arch": "封存", "gone": "刪除"},
            "pinned": ["same", "same", "arch", "gone"], "archived": ["arch"], "deleted": ["gone"],
            "sessionPrefs": {"same": {"mode": "full"}}, "codexFull": {"same": "never copy"}
        })
        self.write("codex/sessions_meta.json", {"titles": {"same": "Codex"}, "pinned": ["same"]})
        self.write("my_emojis.json", {"emojis": ["🐉", "❤️", "🐉", "bad"]})
        self.write("codex/my_emojis.json", {"emojis": ["👀", "🐉"]})
        self.write("claude_chats/keep.json", {"text": "private"})
        self.write("webui_settings.json", {"password": "never copy"})

    def write(self, path, obj):
        fp = self.src / path
        fp.parent.mkdir(exist_ok=True, parents=True)
        fp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8-sig")

    def run_cli(self, *args):
        output = io.StringIO()
        with redirect_stdout(output):
            rc = upgrade.main([str(self.src), *args], self.dest)
        return rc, output.getvalue()

    def test_detect_cancel_and_commit_once(self):
        before = {p: p.read_bytes() for p in self.src.rglob("*") if p.is_file()}
        for base in (self.src, self.src.parent, self.src.parent.parent):
            self.assertEqual(upgrade.source_dir(base, self.dest), self.src)
        rc, preview = self.run_cli()
        self.assertEqual(rc, 0)
        self.assertIn("Claude", preview)
        self.assertNotIn("private", preview)
        with patch("builtins.input", return_value="no"):
            self.assertEqual(self.run_cli("--wizard")[0], 0)
        self.assertFalse(self.dest.exists())
        with patch("builtins.input", return_value="YES"):
            self.assertEqual(self.run_cli("--wizard")[0], 0)
        path = self.dest / upgrade.SNAPSHOT
        saved = path.read_bytes()
        self.assertNotIn(b"never copy", saved)
        self.assertNotIn(b"private", saved)
        plan = upgrade.load(self.dest)
        self.assertEqual(plan["pinned"], ["agy:same", "codex:same"])
        self.assertEqual(plan["titles"], {"agy:same": "原名", "codex:same": "Codex"})
        self.assertEqual(plan["trays"], {"agy": ["🐉", "❤️"], "codex": ["👀", "🐉"]})
        self.assertFalse(upgrade.publish(plan, self.dest))
        self.assertEqual(self.run_cli("--apply")[0], 0)
        self.assertEqual(before, {p: p.read_bytes() for p in self.src.rglob("*") if p.is_file()})
        self.write("my_emojis.json", {"emojis": ["🥺"]})
        self.assertEqual(self.run_cli("--apply")[0], 1)
        self.assertEqual(saved, path.read_bytes())
        self.assertEqual(list(self.dest.iterdir()), [path])

    def test_existing_settings_and_later_edits_win(self):
        store = SessionMetaStore(self.dest)
        store.set_title("codex", "same", "新版")
        store.remember_full("unrelated", "original")
        store.mark_deleted("agy", "hide")
        self.write("sessions_meta.json", {"titles": {"hide": "skip", "same": "old"}, "pinned": ["hide", "same"]})
        EmojiStore(self.dest).change("agy:same", {"action": "seed", "items": ["✅"]})
        before = {p: p.read_bytes() for p in self.dest.iterdir()}
        rc, report = self.run_cli("--apply")
        self.assertEqual(rc, 0, report)
        self.assertIn("AGY 已有新版表情庫", report)
        self.assertEqual(before, {p: p.read_bytes() for p in before})
        plan = upgrade.load(self.dest)
        store = SessionMetaStore(self.dest, plan)
        self.assertTrue(store.remembers_full("unrelated", "original"))
        self.assertFalse(store.remembers_full("same", "never copy"))
        self.assertEqual(store.snapshot()["titles"], {"agy:same": "old", "codex:same": "新版"})
        store.set_title("agy", "same", "")
        store.set_pinned("codex", "same", False)
        snapshot = SessionMetaStore(self.dest, plan).snapshot()
        self.assertNotIn("agy:same", snapshot["titles"])
        self.assertEqual(snapshot["pinned"], {"agy:same"})
        tray = EmojiStore(self.dest, plan)
        self.assertEqual(tray.read("agy:same")["emojis"], ["✅"])
        self.assertEqual(tray.read("codex:same")["emojis"], ["👀", "🐉"])
        tray.change("codex:same", {"action":"remove","items":["👀"]})
        self.assertEqual(EmojiStore(self.dest, plan).read("codex:same")["emojis"], ["🐉"])

    def test_native_matches_across_pages(self):
        stamp = "2026-12-26T16:39:00Z"
        time = idx.to_local_str(stamp, "%H:%M")
        for provider, folder in (("codex", "codex/"), ("agy", "")):
            self.write(folder+"pinned_messages.json", {"sessions": {"same":[
                dict(role="user", preview=t, time=time) for t in ("重複", "唯一", "已遺失")]}})
            if provider == "agy":
                fp = idx.BRAIN_ROOT / "same/.system_generated/logs/transcript.jsonl"
            else:
                fp = idx.CODEX_SESSIONS_ROOT / "rollout-2026-same.jsonl"
            fp.parent.mkdir(parents=True)
            with fp.open("w",encoding="utf8") as f:
                for text in ["重複", "唯一"] + ["其他"]*42 + ["重複"]:
                    obj = (dict(type="USER_INPUT",content=text,created_at=stamp) if provider=="agy"
                           else dict(type="event_msg",timestamp=stamp,payload=dict(type="user_message",message=text)))
                    print(json.dumps(obj),file=f)
        rc, report = self.run_cli("--apply")
        self.assertEqual(rc, 0, report)
        plan = upgrade.load(self.dest)
        for provider in ("agy", "codex"):
            pins = plan["pins"][provider+":same"]
            self.assertEqual([p["snippet"] for p in pins], ["唯一"])
            pin = pins[0]
            page = idx.pinned_context(provider,"same",pin["historyId"],pin["historyEnd"],"","page")
            self.assertEqual(page["messages"][page["focus"]]["text"], "唯一")

    def test_agy_truncated_pin_uses_both_edges_and_utf8_byte_count(self):
        stamp = "2026-12-26T09:59:00Z"
        when = idx.to_local_str(stamp, "%H:%M")
        head, tail = "甲"*682+"ab", "\n  "+"乙"*681+"cd"
        full = head + "文"*438 + tail
        logged = head + "\n<truncated 1314 bytes>\n" + tail
        pin = dict(role="ai", time=when, preview=full)
        self.write("pinned_messages.json", {"sessions": {"same":[pin]}})
        fp = idx.BRAIN_ROOT / "same/.system_generated/logs/transcript.jsonl"
        fp.parent.mkdir(parents=True)

        def check(*texts):
            with fp.open("w", encoding="utf8") as f:
                for text in texts:
                    print(json.dumps(dict(type="USER_INPUT", content="問題", created_at=stamp)),file=f)
                    print(json.dumps(dict(type="PLANNER_RESPONSE", content=text, created_at=stamp)),file=f)
            return upgrade.preview(self.src, self.dest)[1]["pins"].get("agy:same", [])

        self.assertEqual(check(logged.replace("1314", "438"), logged[:-1]+"x", "x"+logged[1:]), [])
        self.assertEqual(check(logged, logged), [])
        self.assertEqual(check(full, logged), [])
        pins = check(logged)
        self.assertEqual(len(pins), 1)
        ref = pins[0]
        page = idx.pinned_context("agy", "same", ref["historyId"], ref["historyEnd"], "", "page")
        self.assertEqual(page["messages"][page["focus"]]["text"], logged)

    def test_bad_source_no_partial_results(self):
        with self.assertRaises(ValueError):
            upgrade.preview(self.src, self.src)
        with self.assertRaises(ValueError):
            upgrade.preview(self.src, self.src / "new")
        for bad in ([], {"pinned": "bad"}, {"titles": ["bad"]}):
            self.write("codex/sessions_meta.json", bad)
            self.assertEqual(self.run_cli("--apply")[0], 1)
            self.assertFalse(self.dest.exists())
        (self.src / "codex/sessions_meta.json").write_bytes(b"{bad")
        self.assertEqual(self.run_cli("--apply")[0], 1)
        self.assertFalse(self.dest.exists())

    def test_publish_failure_cleans_temp(self):
        with patch.object(os, "rename" if os.name == "nt" else "link", side_effect=OSError("busy")):
            self.assertEqual(self.run_cli("--apply")[0], 1)
        self.assertFalse(list(self.dest.iterdir()))

    def test_reject_corrupt_snapshot(self):
        self.dest.mkdir(parents=True)
        fp = self.dest / upgrade.SNAPSHOT
        fp.write_text(json.dumps(dict(schema=1, titles={}, pinned=[{}], trays={}, pins={})))
        with self.assertRaises(ValueError):
            upgrade.load(self.dest)
