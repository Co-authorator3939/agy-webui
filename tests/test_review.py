from unittest import TestCase
from unittest.mock import Mock

from app.providers.acp_client import AcpProcess
from app.providers.native_codex import NativeCodex
from app.review import explain_request


class ReviewTests(TestCase):
    def test_turn_settings_are_isolated_and_reversible(self):
        client = AcpProcess("codex")
        client.session_id, client.cwd = "x", "mock"
        n = NativeCodex(client)
        n.model = "example"
        n.models["example"] = []

        def fake(method, params, **kw):
            self.assertEqual(method, "turn/start")
            n.receive({"method": "turn/completed", "params": {
                "threadId":"x", "turn":{"id":"one","status":"completed"}}})
            return {"turn":{"id":"one"}}
        client.rpc = Mock(side_effect=fake)
        for mode, approval, sandbox in (
            ("full_saved","never","dangerFullAccess"), ("full","never","dangerFullAccess"), ("ask","on-request","workspaceWrite"),
            ("read","never","readOnly"), ("workspace","never","workspaceWrite")
        ):
            n.set_config("access",mode)
            n.prompt([{"type":"text","text":"fixture"}],lambda:None)
            params=client.rpc.call_args.args[1]
            self.assertEqual(params["approvalPolicy"],approval)
            self.assertEqual(params["sandboxPolicy"]["type"],sandbox)
            self.assertEqual(NativeCodex(client).access,"ask")
        with self.assertRaises(ValueError):
            n.set_config("access","typo")

    def test_modes_use_native_options(self):
        proc=AcpProcess("agy")
        proc.session_id="a"
        proc.rpc=Mock(return_value={})
        proc._options({"modes":{"currentModeId":"plan","availableModes":[
            {"id":"plan","name":"Plan"},{"id":"auto","name":"Auto"}]}})
        self.assertEqual(proc.set_config("acp_mode","auto")[0]["currentValue"],"auto")
        proc.rpc.assert_called_once_with("session/set_mode",{"sessionId":"a","modeId":"auto"},timeout=15)
        with self.assertRaises(ValueError):
            proc.set_config("acp_mode","other")

    def test_no_raw_command_or_sensitive_content_in_review(self):
        for ok_url in ("http://127.0.0.1:8069/v1", "http://192.168.10.20:8069/v1", "http://10.0.0.8:8069/v1", "http://[::1]:8069/v1"):
            p = Mock(base_url=ok_url)
            p.explain.return_value = "只做測試"
            req = dict(title="python -m unittest SECRET_TEST", reason="PERSONAL_TEXT", cwd="PRIVATE_PATH")
            self.assertEqual(explain_request(p, req), "只做測試")
            prompt = p.explain.call_args.args[0]
            self.assertIn("automated tests", prompt)
            for v in req.values():
                self.assertNotIn(v, prompt)
        for bad_url in ("https://example.com/v1", "http://8.8.8.8:8069/v1", "http://169.254.169.254/v1", "http://0.0.0.0:8069/v1", "ftp://127.0.0.1/v1"):
            p = Mock(base_url=bad_url)
            with self.assertRaises(ValueError):
                explain_request(p, req)
