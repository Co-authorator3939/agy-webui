"""Offline checks with a disposable loopback server. No CLI, network service or real profile."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.request

from app import briefings, btw, capabilities, workspaces, local_transport, upgrade
from app.providers.strata import StrataProvider


class TestTransport(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.calls = []
        self.status = 200
        self.frame = b'data: ping\n\n: keepalive\n\ndata: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'
        case = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                case.calls.append((self.path, self.headers.get("Authorization"), body))
                self.send_response(case.status)
                if case.status == 302:
                    self.send_header("Location", "/ignored")
                self.end_headers()
                if self.command == "GET":
                    self.wfile.write(b'{"data":[{"id":"fixture"}]}')
                elif body["stream"]:
                    self.wfile.write(case.frame)
                else:
                    self.wfile.write(b'{"choices":[{"message":{"content":"OK"}}]}')

            do_POST = do_GET

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}/v1"
        env = patch.dict(os.environ, AGY_LOCAL_LLM_URL=self.base, http_proxy="http://127.0.0.1:1",
                         no_proxy="", NO_PROXY="")
        env.start()
        self.addCleanup(env.stop)
        self.provider = StrataProvider(self.root, api_key="fixture")

    def test_direct_chat_and_helpers(self):
        p = self.provider
        (self.root / "AGENTS.md").write_text("private rule", encoding="utf8")
        self.assertTrue(p.health()["online"])
        result = list(p.stream_chat("chat", str(self.root), "Hi"))
        self.assertEqual([r["type"] for r in result], ["sent", "text", "done"])
        self.assertEqual(p.explain("question"), "OK")
        self.assertEqual(btw._local_complete(p, "question", system="test")[0], "OK")
        self.assertEqual(len(self.calls), 5)
        for _, header, body in self.calls:
            self.assertEqual(header, "Bearer fixture")
            self.assertNotIn("chat_template_kwargs", body)
            self.assertNotIn("private rule", str(body))
            self.assertNotIn("3090", str(body))

    def test_http_lan_rejects_api_key_before_connect(self):
        base = "http://10.1.2.3/v1"
        with patch("app.local_transport.socket.socket") as connect:
            with self.assertRaisesRegex(ValueError, "HTTPS"):
                with local_transport.open_model(urllib.request.Request(base+"/models"),
                        timeout=1, key="fixture", keyed_base=base):
                    self.fail("unexpected connection")
            connect.assert_not_called()

    def test_length_limit(self):
        self.frame = b'data: {"choices":[{"finish_reason":"length","delta":{}}]}\n\n'
        events = list(self.provider.stream_chat("empty", "", "test"))
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("長度限制", events[-1]["error"])
        self.assertFalse(self.provider._session_file("empty").exists())
        self.frame = self.frame.replace(b'{}', b'{"content":"ok"}')
        events = list(self.provider.stream_chat("cut", "", "test", settings={"max_tokens":8192}))
        self.assertEqual(self.calls[-1][2]["max_tokens"], 8192)
        self.assertEqual(events[-1]["stopReason"], "length")
        self.assertIn("長度限制", self.provider.get_history("cut")[-1]["text"])
        list(self.provider.stream_chat("cut", "", "more"))
        self.assertEqual(self.calls[-1][2]["messages"][-2]["content"], "ok")

    def test_invalid_stream_not_silently_saved(self):
        self.frame = b"data: {bad}\n\ndata: [DONE]\n\n"
        events = list(self.provider.stream_chat("bad", "", "test"))
        self.assertEqual(events[-1]["type"], "error")
        self.assertFalse(self.provider._session_file("bad").exists())

    def test_no_redirect_or_key_reassignment(self):
        self.status = 302
        self.assertFalse(self.provider.health()["online"])
        self.assertEqual(len(self.calls), 1)
        with self.assertRaises(ValueError):
            capabilities.update_local_llm_url(self.root, self.provider, self.base+"/other")
        self.provider.base_url += "/other"
        self.assertFalse(self.provider.health()["online"])
        self.assertEqual(len(self.calls), 1)
        self.assertFalse((self.root/"local_config.json").exists())

    def test_endpoint_policy(self):
        for host in ("127.0.0.1", "10.1.1.1", "192.168.1.2", "172.16.1.2", "[::1]", "[fd00::2]"):
            local_transport.endpoint("http://"+host+"/v1")
        for host in ("169.254.169.254", "metadata.google.internal", "[::ffff:169.254.169.254]",
                     "[fd00:ec2::254]", "0.0.0.0", "[::]", "192.0.2.10", "a:b@localhost", "localhost:0"):
            with self.subTest(host=host), self.assertRaises(ValueError):
                local_transport.endpoint("http://"+host+"/v1")
        records = [(2,1,6,"",(ip,80)) for ip in ("127.0.0.1","192.0.2.10")]
        with patch.object(socket,"getaddrinfo",return_value=records), self.assertRaises(ValueError):
            local_transport.endpoint("http://example.invalid/v1")


class TestFeedProxy(unittest.TestCase):
    def test_proxy_tunnels_numeric_address_and_verifies_feed_name(self):
        feed = briefings.PublicFeed("example.org",timeout=3)
        records = [(2,1,6,"",("1.1.1.1",443))]
        with patch.dict(os.environ,AGY_FEED_PROXY="system"), patch.object(socket,"getaddrinfo",return_value=records), \
                patch.object(urllib.request,"proxy_bypass",return_value=False), \
                patch.object(urllib.request,"getproxies",return_value={"https":"http://localhost:8888"}), \
                patch.object(briefings.http.client,"HTTPConnection") as connection, \
                patch.object(briefings.ssl,"create_default_context") as context:
            raw = connection.return_value.sock
            feed.connect()
            connection.return_value.set_tunnel.assert_called_once_with("1.1.1.1",443)
            context.return_value.wrap_socket.assert_called_once_with(raw,server_hostname="example.org")

    def test_retired_feed_explained(self):
        report = briefings.collect(dict(kind="radar",title="t",sources="r/test",keywords=""),briefings.clock_now())
        self.assertIn("Reddit", report["errors"][0])


class TestStorage(unittest.TestCase):
    def test_protected_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = workspaces.WorkspaceManager(root/"data",root/"work")
            self.assertEqual(ws.list_workspaces(), [])
            cwd = ws.create_workspace("demo")["path"]
            for name in (".env",".ENV.local",".git/config","id_ed25519","cert.key","client.pem",".ssh/config"):
                path = Path(cwd)/name
                path.parent.mkdir(exist_ok=True)
                path.write_text("sample")
                with self.assertRaises(ValueError):
                    ws.read_file(cwd,name)
                with self.assertRaises(ValueError):
                    ws.write_file(cwd,name,"change")
            with self.assertRaises(ValueError):
                ws.create_workspace("share", "//example.invalid/share", "external")
            self.assertNotIn(".env", str(ws.list_tree(cwd)))
            self.assertNotIn("client.pem", str(ws.search_files(cwd,"client")))

    def test_legacy_root_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root/"app/data"
            data.mkdir(parents=True)
            legacy = root/"workspaces"
            (data/"workspaces.json").write_text(json.dumps(dict(sessionBindings={"agy:x":str(legacy/"session_x")})))
            with patch.object(workspaces,"APP_ROOT",root/"app"):
                self.assertEqual(workspaces.WorkspaceManager(data).managed_root,legacy)

    def test_long_pin_list_warns_without_modifying_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp)/"old"
            src.mkdir()
            f = src/"pinned_messages.json"
            original = json.dumps({"sessions":{"demo":[{}]*81}})
            f.write_text(original)
            with patch.object(upgrade.legacy_pins,"match",return_value=[]) as match:
                _,_,notes = upgrade.preview(src,Path(tmp)/"new")
                self.assertEqual(len(match.call_args.args[1]),80)
            self.assertIn("80", str(notes))
            self.assertEqual(f.read_text(),original)
