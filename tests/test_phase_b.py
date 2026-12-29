from __future__ import annotations

import json
import pathlib
import tempfile
import os
import unittest
from unittest.mock import patch

from app.btw import run_btw_explain, run_btw_verify
from app.capabilities import detect_capabilities, update_local_llm_url

ROOT = pathlib.Path(__file__).resolve().parent.parent


class _FakeStrata:
    def __init__(self, online: bool = True, reply: str = "這是一段白話說明。\n[SEARCH_HINTS: ACP protocol | SQLite WAL]") -> None:
        self.online = online
        self.reply = reply
        self.base_url = "http://127.0.0.1:8069/v1"
        self._model_cache = "qwen-local-test"

    def health(self, timeout=2.5) -> dict:
        if not self.online:
            return {"online": False, "latencyMs": None, "model": "local:strata"}
        return {"online": True, "latencyMs": 12, "model": self._model_cache}


class PhaseBTests(unittest.TestCase):
    def test_zero_personal_identifiers_in_codebase(self) -> None:
        forbidden = ("chrome-bridge", str(pathlib.Path.home().resolve()) + os.sep) if len(str(pathlib.Path.home())) > 5 else ("chrome-bridge",)
        checked = 0
        for p in ROOT.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(ROOT)
            if rel.parts[0] in ("data", "__pycache__", ".git", "agy_webui") or p.name.startswith("before_"):
                continue
            if p.suffix.lower() not in (".py", ".js", ".mjs", ".css", ".html", ".bat"):
                continue
            if p.name == "test_phase_b.py" or p.name == "test_phase_a.py":
                continue
            txt = p.read_text(encoding="utf-8", errors="ignore")
            for bad in forbidden:
                self.assertNotIn(bad, txt, f"Found {bad!r} in {rel}")
            checked += 1
        self.assertGreaterEqual(checked, 30)

    def test_auto_offline_never_sends_cloud(self):
        with patch("app.btw._cloud_complete") as cloud:
            for mode in ("auto", "", "local", "invalid"):
                result = run_btw_explain(_FakeStrata(False), {"engine":mode, "question":"private"})
                self.assertTrue(result["offline"])
            cloud.assert_not_called()

    def test_btw_local_only_offline_protection(self) -> None:
        fake = _FakeStrata(online=False)
        res = run_btw_explain(fake, {"text": "測試片段", "engine": "local", "mode": "explain"})
        self.assertFalse(res["ok"])
        self.assertTrue(res.get("offline"))

    def test_btw_auto_extracts_search_hints(self) -> None:
        fake = _FakeStrata(online=True)
        with patch("app.btw._local_complete", return_value=(
            "ACP 是統一通訊協定。\n[SEARCH_HINTS: Agent Client Protocol | JSON-RPC]",
            {"model": "qwen-test", "tps": 48.2, "elapsedSec": 0.42, "backend": "local"},
        )):
            res = run_btw_explain(fake, {"text": "ACP JSON-RPC", "engine": "auto", "mode": "explain"})
        self.assertTrue(res["ok"])
        self.assertEqual(res["backend"], "local")
        self.assertTrue(res["needsVerify"])
        self.assertEqual(res["searchHints"], ["Agent Client Protocol", "JSON-RPC"])
        self.assertNotIn("SEARCH_HINTS", res["answer"])

    def test_btw_verification_fails_closed(self):
        with patch("app.btw.wsf.web_search") as search:
            for answer in ("", "unstructured reply", "[QUERIES: NONE]"):
                with patch("app.btw._local_complete", return_value=(answer, {})):
                    with self.assertRaises(ValueError):
                        run_btw_verify(_FakeStrata(True), {"text": "private quotation"})
            search.assert_not_called()

    def test_cloud_question_limits_environment(self):
        from app.btw import _cloud_complete
        with patch.dict(os.environ, {"DEMO_PRIVATE_TOKEN":"sample"}), patch("app.btw.subprocess.run") as run:
            run.return_value.returncode=0
            run.return_value.stdout="ok"
            _cloud_complete(["demo"],"task","test","")
            env=run.call_args.kwargs["env"]
            self.assertNotIn("DEMO_PRIVATE_TOKEN",env)
            self.assertIn("PATH",env)

    def test_btw_verify_two_round_capability(self) -> None:
        fake = _FakeStrata(online=True)
        calls = []

        def fake_complete(_strata, prompt, **kwargs):
            calls.append(prompt)
            if len(calls) == 1:
                return ("初步查證需換詞。\n[RETRY_SEARCH: SQLite WAL mode]", {"model": "qwen", "tps": 40.0, "elapsedSec": 0.3, "backend": "local"})
            return ("最終查證補正完成：WAL 支援讀寫併發。", {"model": "qwen", "tps": 42.0, "elapsedSec": 0.4, "backend": "local"})

        with patch("app.btw._local_complete", side_effect=fake_complete), \
             patch("app.btw.wsf.web_search", return_value={"results": [{"title": "SQLite WAL", "url": "https://sqlite.org/wal.html", "snippet": "Write-Ahead Logging"}]}):
            res = run_btw_verify(fake, {"text": "WAL", "initialAnswer": "WAL 是日誌", "hints": ["WAL"]})
        self.assertTrue(res["ok"])
        self.assertEqual(res["rounds"], 2)
        self.assertIn("WAL 支援讀寫併發", res["verification"])
        self.assertEqual(len(res["sources"]), 1)

    def test_capabilities_and_local_config_persistence(self) -> None:
        fake = _FakeStrata(online=True)

        class _Pool:
            _procs = {}

        cap = detect_capabilities(
            strata=fake,
            acp_pool=_Pool(),
            activity={"jobs": [], "limit": 3},
            build_cmd_fn=lambda prov: [prov],
        )
        self.assertTrue(cap["ok"])
        self.assertTrue(cap["tools"]["agyCli"])
        self.assertTrue(cap["localLlm"]["online"])

        with tempfile.TemporaryDirectory() as td:
            res = update_local_llm_url(pathlib.Path(td), fake, "http://127.0.0.1:18069/v1/")
            self.assertEqual(res["baseUrl"], "http://127.0.0.1:18069/v1")
            saved = json.loads((pathlib.Path(td) / "local_config.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["localLlmUrl"], "http://127.0.0.1:18069/v1")


if __name__ == "__main__":
    unittest.main()
