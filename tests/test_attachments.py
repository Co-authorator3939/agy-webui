"""Exercise actual local-only route and file store against disposable workspaces."""
import concurrent.futures
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse
import urllib.request

from app import attachments
import test_http


class Attachments(unittest.TestCase):
    def setUp(self):
        self.case = test_http.HttpTests()
        self.case.setUp()
        self.addCleanup(self.case.doCleanups)
        self.root = Path(self.case.project)
        self.ws = self.case.ws

    def upload(self, data=b"hello", name="demo.pdf", provider="codex", origin=True, token=True, cwd=None):
        url = self.case.url+"sessions/"+provider+"/trial/attachment?"+urllib.parse.urlencode(
            {"cwd": str(cwd or self.root)})
        headers = {"Content-Type":"application/octet-stream", "X-File-Name":urllib.parse.quote(name)}
        if token:
            headers["X-AGY-Token"] = self.case.srv.CSRF_TOKEN
        if origin:
            headers["Origin"] = self.case.url.split("/api/")[0]
        with urllib.request.urlopen(urllib.request.Request(url,data,headers),timeout=5) as r:
            return json.load(r)

    def test_stream_reuse_and_integrity(self):
        data = b"pdf"*200000
        a = self.upload(data,"../../文件.pdf")
        saved = Path(a["path"])
        self.assertEqual(saved.parent, self.root/attachments.FOLDER)
        self.assertEqual(saved.read_bytes(), data)
        self.assertEqual(saved.suffix, ".pdf")
        b = self.upload(data,"second.PDF","agy")
        self.assertEqual(a["path"],b["path"])
        self.assertTrue(b["reused"])
        saved.write_bytes(b"bad"*200000)
        with self.assertRaises(urllib.error.HTTPError):
            self.upload(data)
        self.assertEqual(saved.read_bytes(), b"bad"*200000)

    def test_access(self):
        for opts in (dict(origin=False),dict(token=False),dict(cwd=self.root.parent),
                     dict(provider="strata"),dict(name="setup.exe"),dict(data=b"")):
            with self.subTest(opts=opts), self.assertRaises(urllib.error.HTTPError):
                self.upload(**opts)
        self.assertFalse((self.root/attachments.FOLDER).exists())

    def test_bound_home(self):
        home = self.ws.new_home("codex")
        self.ws.bind_home("codex","trial",home)
        self.assertEqual(Path(self.upload(name="data.ps1")["path"]).parent, home/attachments.FOLDER)
        self.assertEqual(Path(self.upload(name="data.ps1")["path"]).suffix,".bin")

    def test_quota_and_abort(self):
        with patch.object(attachments,"MAX_STORE",8):
            self.upload()
            with self.assertRaises(urllib.error.HTTPError):
                self.upload(data=b"more")
        for size in (0, 11, attachments.MAX_FILE+1):
            with self.assertRaises(ValueError):
                attachments.save(self.ws,str(self.root),"data.zip",io.BytesIO(b"x"),size)
        self.assertFalse(list((self.root/attachments.FOLDER).glob("*.part")))
        self.assertFalse(attachments._reserved)

    def test_concurrent(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            rows=list(pool.map(lambda _:self.upload(b"x"*90000),range(3)))
        self.assertEqual(sum(row["reused"] for row in rows),2)
        self.assertEqual(len(set(r["path"] for r in rows)),1)

    def test_link_guard(self):
        folder=self.root/attachments.FOLDER
        folder.mkdir()
        with patch.object(attachments,"_is_link",side_effect=lambda p:p==folder):
            with self.assertRaises(urllib.error.HTTPError):
                self.upload()
        self.assertFalse(list(folder.iterdir()))
