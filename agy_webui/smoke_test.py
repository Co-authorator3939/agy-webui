#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AGY WebUI 5-Second Zero-Token Smoke Test & Regression Guard.

Pure Python 3.10+ stdlib. Run anytime after code edits:
    python agy_webui/smoke_test.py

Checks:
1. Syntax compilation (py_compile) of every .py module
2. AST module import graph cycle check (must be 0 cycles)
3. SWR & Lock deadlock stress test (Telemetry.get_quota & LocalOpenAIEngine)
4. Profile loader & OpsEngine portability test (both custom & empty data_dir)
5. Win10 safe-emoji guard (forbids >= U+1FA70 across source files)
6. Source-code privacy & environment hardcode guard (no user path / LAN IP / secrets)
"""

from __future__ import annotations

import ast
import json
import py_compile
import re
import sys
import tempfile
import threading
import time
from collections import defaultdict
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))


def iter_source_files() -> list[Path]:
    out: list[Path] = []
    for p in sorted(APP_DIR.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(APP_DIR)
        if rel.parts[0] in ("data", "__pycache__", "uploads"):
            continue
        if p.suffix.lower() in (".py", ".js", ".html", ".css"):
            out.append(p)
    cdp_dir = APP_DIR.parent / "cdp_core"
    if cdp_dir.is_dir():
        for p in sorted(cdp_dir.glob("*.py")):
            if p.is_file():
                out.append(p)
    return out


def check_py_compile() -> tuple[bool, str]:
    py_files = sorted(APP_DIR.glob("*.py"))
    cdp_dir = APP_DIR.parent / "cdp_core"
    if cdp_dir.is_dir():
        py_files.extend(sorted(cdp_dir.glob("*.py")))
    for p in py_files:
        py_compile.compile(str(p), doraise=True)
        ast.parse(p.read_text(encoding="utf-8"), filename=str(p), feature_version=(3, 10))
    return True, f"Compiled {len(py_files)} Python modules cleanly (Py3.10+ AST OK)"


def check_import_cycles() -> tuple[bool, str]:
    py_files = sorted(APP_DIR.glob("*.py"))
    py_names = {p.stem for p in py_files}
    graph: dict[str, set[str]] = defaultdict(set)
    for p in py_files:
        tree = ast.parse(p.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    top = a.name.split(".")[0]
                    if top in py_names and top != p.stem:
                        graph[p.stem].add(top)
            elif isinstance(node, ast.ImportFrom) and node.module:
                top = node.module.split(".")[0]
                if top in py_names and top != p.stem:
                    graph[p.stem].add(top)

    visited: set[str] = set()
    stack: list[str] = []
    cycles: list[list[str]] = []

    def dfs(u: str) -> None:
        visited.add(u)
        stack.append(u)
        for v in sorted(graph.get(u, ())):
            if v in stack:
                cycles.append(stack[stack.index(v) :] + [v])
            elif v not in visited:
                dfs(v)
        stack.pop()

    for n in sorted(py_names):
        if n not in visited:
            dfs(n)
    if cycles:
        return False, f"Circular imports detected: {cycles}"
    return True, f"DAG verified across {len(py_names)} modules (0 cycles)"


def check_swr_deadlock() -> tuple[bool, str]:
    import openai_client
    import telemetry

    # 1. Telemetry.get_quota() stale-while-revalidate 8-thread stress test
    t = telemetry.Telemetry(lambda: "agy")
    t._quota_cache = {"ok": True, "groups": [], "fetchedAt": "2026-11-24T00:00:00Z"}
    t._quota_cache_at = time.time() - 120.0  # force stale branch (> 45s)

    orig_run = telemetry.subprocess.run

    class _FakeProc:
        stdout = json.dumps({"command": {"data": {"groups": []}}})
        stderr = ""

    def _fake_run(*_a, **_kw):
        time.sleep(0.08)
        return _FakeProc()

    telemetry.subprocess.run = _fake_run
    try:
        t0 = time.perf_counter()
        res = t.get_quota(force=False)
        dt_ms = (time.perf_counter() - t0) * 1000
        if not res.get("stale") or dt_ms > 100:
            return False, f"Expected fast stale return, got {dt_ms:.1f}ms {res}"

        errs: list[Exception] = []

        def _worker(idx: int) -> None:
            try:
                r = t.get_quota(force=False)
                if not r.get("ok"):
                    errs.append(RuntimeError(f"bad quota response: {r}"))
                if idx == 3:
                    t.invalidate_quota_cache()
            except Exception as exc:
                errs.append(exc)

        ths = [threading.Thread(target=_worker, args=(i,)) for i in range(8)]
        for th in ths:
            th.start()
        for th in ths:
            th.join(timeout=3.0)
        if any(th.is_alive() for th in ths):
            return False, "DEADLOCK detected in Telemetry.get_quota()!"
        if errs:
            return False, f"Telemetry stress errors: {errs}"
        time.sleep(0.15)
    finally:
        telemetry.subprocess.run = orig_run

    # 2. LocalOpenAIEngine.get_cached_status() non-blocking & local_status event check
    with tempfile.TemporaryDirectory() as td:
        events: list[str] = []
        eng = openai_client.LocalOpenAIEngine(Path(td), broadcast_fn=lambda ev, _p: events.append(ev))
        eng._status_cache = {"ok": True, "online": False, "enabled": True}
        eng._status_cache_at = time.time() - 120.0
        eng.probe_status = lambda force=False: {"ok": True, "online": False, "enabled": True}  # type: ignore[method-assign]
        t0 = time.perf_counter()
        _ = eng.get_cached_status()
        dt2 = (time.perf_counter() - t0) * 1000
        time.sleep(0.1)
        if dt2 > 100:
            return False, f"LocalOpenAIEngine.get_cached_status blocked {dt2:.1f}ms"
        if "local_status" not in events:
            return False, f"Expected 'local_status' broadcast, got {events}"

    return True, f"SWR non-blocking verified (quota={dt_ms:.2f}ms, local={dt2:.2f}ms, 0 deadlocks)"


def check_profile_portability() -> tuple[bool, str]:
    import ops_engine
    import profile_loader

    with tempfile.TemporaryDirectory() as td:
        empty_prof = profile_loader.load_profile(td)
        if empty_prof.get("dshBridgeUrl") != "" or empty_prof.get("blackoutWindows") != []:
            return False, f"Default profile not neutral: {empty_prof}"
        if empty_prof.get("uiTheme") != "neutral" or empty_prof.get("modules", {}).get("localLlm") is not False:
            return False, f"Default UI modules not minimal/neutral: {empty_prof}"
        saved = profile_loader.save_profile_ui({"uiTheme": "cat_studio", "modules": {"ops": True}}, td)
        if saved.get("uiTheme") != "cat_studio" or saved.get("modules", {}).get("ops") is not True:
            return False, f"save_profile_ui failed: {saved}"
        ops = ops_engine.OpsEngine(Path(td), Path(td))
        node = ops._probe_dsh_bridge()
        if node.get("state") != "idle" or node.get("endpoint") != "未設定":
            return False, f"Unexpected neutral bridge node: {node}"
        blk = ops._blackout_status()
        if blk.get("active") is not None:
            return False, f"Unexpected blackout in empty profile: {blk}"

    # Verify host data/profile.json if present
    host_prof = profile_loader.load_profile(APP_DIR / "data")
    wins = profile_loader.normalize_blackout_windows(host_prof.get("blackoutWindows"))
    return True, f"Neutral default OK; host profile windows={len(wins)}"


def check_win10_emojis() -> tuple[bool, str]:
    bad: list[str] = []
    for p in iter_source_files():
        txt = p.read_text(encoding="utf-8", errors="ignore")
        for i, ln in enumerate(txt.splitlines(), 1):
            for ch in ln:
                if ord(ch) >= 0x1FA70:
                    bad.append(f"{p.relative_to(APP_DIR)}:{i} U+{ord(ch):X}")
                    if len(bad) >= 8:
                        break
    if bad:
        return False, f"Win10-unsafe emoji(>=U+1FA70): {', '.join(bad)}"
    return True, "All source files Win10-emoji safe (< U+1FA70)"


def check_source_privacy() -> tuple[bool, str]:
    # Skip export_shell.py & smoke_test.py (contain regex pattern literals for leak scanning)
    skip_names = {"export_shell.py", "smoke_test.py"}
    rules = [
        ("lan_ip", re.compile(r"\b192\.168\.\d+\.\d+\b")),
        ("gmail_addr", re.compile(r"[A-Za-z0-9._%+-]+@gmail\.com", re.I)),
        ("oauth_or_key", re.compile(r"\b(ya29\.[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|AKIA[0-9A-Z]{16}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})")),
        ("discord_token", re.compile(r"\b[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{5,10}\.[A-Za-z0-9_-]{25,60}\b")),
        ("webhook_url", re.compile(r"https://(?:discord(?:app)?\.com/api/webhooks|hooks\.slack\.com/services)/[A-Za-z0-9/_-]{10,}", re.I)),
        ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ]
    home_user = Path.home().name
    if len(home_user) >= 3:
        # Match full path prefix (C:\Users\<name>\, C:/Users/<name>/, /home/<name>/, /Users/<name>/)
        rules.insert(
            0,
            (
                "username_path",
                re.compile(
                    r"(?:[A-Za-z]:[\\/]Users[\\/]|/home/|/Users/)" + re.escape(home_user) + r"(?:[\\/\"'\s]|$)",
                    re.I,
                ),
            ),
        )
    scan_exts = {".py", ".js", ".html", ".css", ".json", ".md", ".bat", ".sh", ".txt", ".yml", ".yaml", ".env"}
    candidates: list[Path] = []
    for p in sorted(APP_DIR.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(APP_DIR)
        if rel.parts[0] in ("data", "__pycache__", "uploads", "tools"):
            continue
        if p.name == ".env" or p.name.startswith(".env.") or p.suffix.lower() in scan_exts:
            candidates.append(p)
    # Also scan cdp_core/ and top-level release files when present
    repo_root = APP_DIR.parent
    cdp_dir = repo_root / "cdp_core"
    if cdp_dir.is_dir():
        for p in sorted(cdp_dir.glob("*.py")):
            if p.is_file():
                candidates.append(p)
    if (repo_root / "VERSION.json").is_file():
        for top_name in ("README.md", "README.zh-TW.md", "CHANGELOG.md", "SECURITY.md", "UPGRADE_GUIDE.md", "AGENT_HANDOFF.md", "VERSION.json", "start_webui.bat", "start_webui.sh", ".env"):
            tp = repo_root / top_name
            if tp.is_file():
                candidates.append(tp)

    hits: list[str] = []
    for p in candidates:
        if p.name in skip_names:
            continue
        if p.name == ".env" or p.name.startswith(".env."):
            hits.append(f"dotenv_file@{p.name}")
            continue
        txt = p.read_text(encoding="utf-8", errors="ignore")
        rel_lbl = str(p.relative_to(repo_root)) if p.is_relative_to(repo_root) else p.name
        for i, ln in enumerate(txt.splitlines(), 1):
            for rname, rx in rules:
                if rx.search(ln):
                    hits.append(f"{rname}@{rel_lbl}:{i}")
    if hits:
        return False, f"Privacy/hardcode leak in source: {', '.join(hits[:10])}"
    return True, f"Zero hardcoded username / LAN IP / email / secret across {len(candidates)} files"


def check_allow_host_validation() -> tuple[bool, str]:
    import server as srv

    valid_cases = [
        ("Example.COM", "example.com"),
        ("https://App.Example.com:443", "app.example.com"),
        ("http://app.example.com:80/", "app.example.com"),
        ("https://app.example.com:8443", "app.example.com:8443"),
        ("app.example.com:8443", "app.example.com:8443"),
        ("::1", "[::1]"),
        ("[::1]:8765", "[::1]:8765"),
    ]
    for raw, want in valid_cases:
        got = srv._normalize_allowed_host(raw)
        if got != want:
            return False, f"valid case {raw!r}: got {got!r}, want {want!r}"

    invalid_cases = [
        "",
        "*",
        "*.example.com",
        "user@example.com",
        "https://user:pass@example.com",
        "ftp://example.com",
        "https://example.com/foo?x=1#bar",
        "https://example.com/path",
        "https://example.com?x=1",
        "https://example.com#frag",
        "https://example.com:",
        "example.com:",
        "https://example.com\x00",
        "example.com\\evil",
        "example.com:99999",
    ]
    for raw in invalid_cases:
        got = srv._normalize_allowed_host(raw)
        if got != "":
            return False, f"invalid case {raw!r} should be rejected, got {got!r}"

    base_hosts = srv._build_allowed_hosts("127.0.0.1", 8765)
    if base_hosts != {"127.0.0.1:8765", "localhost:8765", "[::1]:8765"}:
        return False, f"unexpected default loopback hosts: {base_hosts}"

    merged = srv._build_allowed_hosts(
        "127.0.0.1",
        8765,
        ["https://agy.example.com:443, https://bad.example.com/path, agy2.example.com:8443"],
    )
    if "agy.example.com" not in merged or "agy2.example.com:8443" not in merged or "bad.example.com" in merged:
        return False, f"unexpected merged hosts: {merged}"

    return True, f"Validated {len(valid_cases)} valid + {len(invalid_cases)} rejected host cases & loopback default"


def check_acp_cli_flags() -> tuple[bool, str]:
    """Validate AGY v1.6.0+ ACP extra-dir sanitization and flag detection safety."""
    import server as srv  # noqa: PLC0415
    import acp_pool  # noqa: PLC0415

    got = srv.AcpBridge._sanitize_extra_dirs('  "/tmp/a"\n/tmp/b\n/tmp/a\n\nbad\x00path\n')
    if got != ["/tmp/a", "/tmp/b"]:
        return False, f"unexpected _sanitize_extra_dirs string result: {got}"
    capped = srv.AcpBridge._sanitize_extra_dirs([f"/dir/{i}" for i in range(12)])
    if len(capped) != 8:
        return False, f"expected max 8 extra dirs, got {len(capped)}"
    empty_flags = acp_pool.detect_acp_flags("")
    if empty_flags != frozenset():
        return False, f"empty binary should yield empty flags, got {empty_flags}"
    return True, "Validated _sanitize_extra_dirs dedup/cap/ctrl-char rejection & detect_acp_flags safety"


def check_claude_code_engine() -> tuple[bool, str]:
    """Validate Claude Code workbench engine safety, env hygiene, peek_only quota, and CRUD."""
    import os  # noqa: PLC0415
    import tempfile  # noqa: PLC0415
    import claude_code_engine as cce  # noqa: PLC0415

    # 1. Env allowlist excludes secrets/nested guard
    prev_tok = os.environ.get("AGY_DISCORD_BOT_TOKEN")
    prev_cc = os.environ.get("CLAUDECODE")
    try:
        os.environ["AGY_DISCORD_BOT_TOKEN"] = "dummy-test-value"
        os.environ["CLAUDECODE"] = "1"
        child_env = cce._build_claude_env()
        if "AGY_DISCORD_BOT_TOKEN" in child_env or "CLAUDECODE" in child_env:
            return False, "excluded env vars leaked into _build_claude_env()"
    finally:
        if prev_tok is None:
            os.environ.pop("AGY_DISCORD_BOT_TOKEN", None)
        else:
            os.environ["AGY_DISCORD_BOT_TOKEN"] = prev_tok
        if prev_cc is None:
            os.environ.pop("CLAUDECODE", None)
        else:
            os.environ["CLAUDECODE"] = prev_cc

    # 2. Session CRUD + flag-injection defense + peek_only non-blocking quota
    with tempfile.TemporaryDirectory(prefix="agy_claude_smoke_") as td:
        eng = cce.ClaudeCodeEngine(Path(td), claude_projects_dir=Path(td) / "no_cli_projects")
        t0 = time.perf_counter()
        q_peek = eng.get_quota(force=False, peek_only=True)
        dt_ms = (time.perf_counter() - t0) * 1000
        if q_peek.get("loading") or dt_ms > 200:
            return False, f"peek_only quota should not spawn/block (loading={q_peek.get('loading')}, {dt_ms:.1f}ms)"

        sess = eng.create_session(title="Smoke Test", model="sonnet")
        sid = sess["sessionId"]
        if not cce.is_claude_session_id(sid):
            return False, f"invalid generated sessionId: {sid}"
        # Path traversal rejection
        try:
            eng._session_path("claude_../escape")
            return False, "path traversal sessionId was not rejected"
        except ValueError:
            pass
        # Flag-injection claudeSessionId defense + bypassPermissions opt-in guard
        bad_cmd = eng._build_command(
            "claude",
            {"claudeSessionId": "--dangerously-skip-permissions", "started": True, "permissionMode": "bypassPermissions"},
        )
        if "--dangerously-skip-permissions" in bad_cmd or "--resume" in bad_cmd:
            return False, f"unsafe claudeSessionId leaked into command: {bad_cmd}"
        if "bypassPermissions" in bad_cmd and os.environ.get("AGY_CLAUDE_ALLOW_BYPASS") != "1":
            return False, f"bypassPermissions allowed without opt-in env var: {bad_cmd}"

        eng.rename_session(sid, "Renamed Smoke")
        listed = eng.list_sessions()
        if not listed or listed[0]["title"] != "Renamed Smoke":
            return False, f"rename/list mismatch: {listed}"
        eng.delete_session(sid)
        if eng.get_session(sid) is not None:
            return False, "deleted session still readable"

    # 3. OAuth bucket parser bounds check
    buckets = cce._parse_oauth_usage_buckets({"five_hour": {"utilization": 35.5, "resets_at": "2026-12-19T12:00:00Z"}})
    if len(buckets) != 1 or buckets[0]["remainingPct"] != 64.5:
        return False, f"unexpected quota buckets: {buckets}"

    return True, "Validated ClaudeCodeEngine env hygiene, path/flag injection guards, peek_only SWR & CRUD"


def main() -> int:
    checks = [
        ("1. py_compile", check_py_compile),
        ("2. import_dag", check_import_cycles),
        ("3. swr_deadlock", check_swr_deadlock),
        ("4. profile_portability", check_profile_portability),
        ("5. win10_emojis", check_win10_emojis),
        ("6. source_privacy", check_source_privacy),
        ("7. allow_host_check", check_allow_host_validation),
        ("8. acp_cli_flags", check_acp_cli_flags),
        ("9. claude_code_engine", check_claude_code_engine),
    ]
    t_all = time.perf_counter()
    failed = 0
    for title, fn in checks:
        t0 = time.perf_counter()
        try:
            ok, msg = fn()
        except Exception as exc:
            ok, msg = False, f"{type(exc).__name__}: {exc}"
        dt = (time.perf_counter() - t0) * 1000
        status = "PASS" if ok else "FAIL"
        print(f"[{status}] {title:22s} ({dt:5.0f}ms) - {msg}")
        if not ok:
            failed += 1
    tot = (time.perf_counter() - t_all) * 1000
    print(f"\nSummary: {len(checks) - failed}/{len(checks)} passed in {tot:.0f}ms")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
