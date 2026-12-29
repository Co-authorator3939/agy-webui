import http.client
import json
import ssl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from app import insights, mobile, legacy_pins


class NativeHistory(unittest.TestCase):
    def test_legacy(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(insights.idx,"BRAIN_ROOT",Path(tmp)):
            root=Path(tmp)/"sample"
            f=root/".system_generated/logs/transcript.jsonl"
            f.parent.mkdir(parents=True)
            upload=root/".user_uploaded"
            upload.mkdir()
            image=upload/"a.jpg"
            image.write_bytes(bytes.fromhex("ffd8ff00"))
            outside=root/"outside.jpg"
            outside.write_bytes(image.read_bytes())
            stamp="2026-12-26T16:39:00Z"
            records=[dict(type="USER_INPUT",content="[圖片#1]",created_at=stamp,
                         media=[{"uri":str(x)} for x in (image,outside)]),
                     dict(type="PLANNER_RESPONSE",content="ok",created_at=stamp,
                          input_tokens=10,cache_read_tokens=90,output_tokens=4)]
            f.write_text("".join(json.dumps(x)+"\n" for x in records),encoding="utf8")
            r=insights.agy_calls(0)["rows"][0]
            self.assertEqual((r["slot"],r["input"],r["cached"],r["output"]),("2026-12-27 00",100,90,4))
            t=insights.idx.to_local_str(stamp,"%H:%M")
            pin=legacy_pins.match("sample",[dict(time=t,role="user",preview="[圖片#1]")])[0]
            self.assertEqual(pin["imageCount"],1)
            self.assertTrue(insights.idx.pinned_context("agy","sample",pin["historyId"],pin["historyEnd"],1)["image"])


class PhoneTest(unittest.TestCase):
    def test_https(self):
        try:
            import segno, cryptography
        except ImportError:
            self.skipTest("optional mobile packages")
        from test_http import HttpTests
        case=HttpTests()
        self.addCleanup(case.doCleanups)
        case.setUp()
        srv=case.srv
        def manage(action):
            return mobile.manage(dict(action=action,ip="127.0.0.1",confirm=True),srv.LocalServer,srv.Handler)
        with patch.object(mobile,"addresses",return_value=["127.0.0.1"]):
            server=mobile.SERVER=mobile.start(srv.LocalServer,srv.Handler,"127.0.0.1",0)
            self.addCleanup(manage,"stop")
            self.assertIn("data:image/png",manage("pair")["qr"])
            ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            ctx.check_hostname=False
            ctx.verify_mode=ssl.CERT_NONE
            def request(path,body=None,cookie="",origin=None,site="same-origin"):
                c=http.client.HTTPSConnection("127.0.0.1",server.server_port,context=ctx,timeout=5)
                c.request("GET" if body is None else "POST",path,None if body is None else json.dumps(body),
                          {"Sec-Fetch-Site":site,"Cookie":cookie,"Origin":origin or "https://"+server.host,"X-AGY-Token":srv.CSRF_TOKEN})
                resp=c.getresponse()
                resp.payload = resp.read()
                c.close()
                return resp
            self.assertEqual(request("/").status,401)
            ticket=dict(token=server.ticket)
            self.assertEqual(request("/pair",ticket,origin="https://example.org").status,403)
            self.assertEqual(request("/pair",site="cross-site",origin="null").status,200)
            self.assertEqual(request("/pair",ticket,site="cross-site").status,403)
            cookie=request("/pair",ticket).getheader("Set-Cookie").split(";")[0]
            self.assertEqual(request("/pair",ticket).status,403)
            self.assertEqual(request("/",cookie=cookie).status,200)
            self.assertEqual(request("/api/bootstrap",cookie=cookie,site="cross-site").status,403)
            private = "private@example.invalid"
            with patch.object(srv,"get_agy_quota",return_value=dict(account=private,gemini=dict(week=80))), \
                    patch.object(srv.ATLAS,"sample"):
                quota = request("/api/quota/agy",cookie=cookie)
                self.assertEqual(quota.status,200)
                self.assertNotIn(private.encode(),quota.payload)
                self.assertEqual(json.loads(quota.payload)["account"],"AGY")
            from native_smoke import PNG
            images=[dict(mimeType="image/png",data=PNG)]
            calls=[]
            def fake(sid,cwd,text,thinking,images):
                calls.append((text,images))
                yield {"type":"done"}
            srv.STRATA.stream_chat=fake
            sid=case.request("sessions/create",{"provider":"strata"})["session"]["id"]
            url="sessions/strata/"+sid+"/"
            self.assertEqual(request("/api/"+url+"prompt",dict(messageId="paired-img",text="pic",images=images),cookie).status,202)
            case.until(url,lambda x:calls and not x["active"])
            self.assertEqual(calls,[("pic",images)])
            self.assertEqual(request("/api/"+url+"turns",cookie=cookie).status,200)
            for path in ["/api/mobile","/api/sessions/agy/demo/permission",
                         "/api/sessions/agy/demo/config","/api/sessions/codex/demo/config","/api/system/local_config"]:
                self.assertEqual(request(path,{},cookie).status,403)
            manage("pair")
            request("/pair",dict(token=server.ticket))
            self.assertEqual(request("/",cookie=cookie).status,401)
