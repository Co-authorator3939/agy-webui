"""Opt-in real CLI check, isolated CODEX_HOME, fake loopback Responses service."""
from contextlib import contextmanager
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.providers.acp_client import AcpProcess
from app.providers import sessions_index as idx

PNG = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwBfXqrYwiiH8OITBAtxmnf11wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYB3xYR8GJglSgAAAAASUVORK5CYII="


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.received.set()
        if self.server.delay:
            self.server.release.wait(timeout=8)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        msg = dict(type="message", id="msg_fixture", role="assistant",
                   content=[dict(type="output_text", text="MOCK_OK")], status="completed")
        for ev in [
            dict(type="response.created", response={"id":"res_1"}),
            dict(type="response.output_item.added", item={**msg,"content":[],"status":"in_progress"}),
            dict(type="response.output_text.delta", item_id=msg["id"], delta="MOCK_OK"),
            dict(type="response.output_item.done", item=msg),
            dict(type="response.completed", response={"id":"res_1","status":"completed","output":[msg],
                "usage":dict(input_tokens=1200,output_tokens=40,total_tokens=1240,
                             input_tokens_details=dict(cached_tokens=900),output_tokens_details=dict(reasoning_tokens=0))}),
        ]:
            self.wfile.write(("event: "+ev["type"]+"\ndata: "+json.dumps(ev)+"\n\n").encode())


@contextmanager
def native():
    proc = AcpProcess("codex")
    try:
        yield proc
    finally:
        if proc.proc:
            proc.proc.stdin.close()
            try:
                proc.proc.wait(4)
            except subprocess.TimeoutExpired:
                proc.proc.terminate()
                proc.proc.wait(5)
            proc.proc.stdout.close()


def main(root, fixture):
    port = fixture.server_port
    env = {k:v for k,v in os.environ.items()
           if k.upper() in ("SYSTEMROOT","WINDIR","PATH","PATHEXT","COMSPEC","SYSTEMDRIVE")}
    env.update({k:str(root) for k in ("HOME","CODEX_HOME","USERPROFILE","LOCALAPPDATA","APPDATA","TEMP","TMP")})
    env.update(AGY_V2_CODEX_TRANSPORT="native", HTTP_PROXY="http://127.0.0.1:1",
               HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1")
    (root / "config.toml").write_text(f'''model="offline-test"
model_provider="offline"
check_for_update_on_startup=false
[analytics]
enabled=false
[model_providers.offline]
name="offline"
base_url="http://127.0.0.1:{port}/v1"
wire_api="responses"
''', encoding="utf8")
    home = root / "test space 測試"
    home.mkdir()
    cwd = str(home)
    with patch.dict(os.environ, env, clear=True), patch.object(idx, "CODEX_SESSIONS_ROOT", root/"sessions"):
        assert shutil.which("codex")
        with native() as p:
            sid = p.open_session(cwd)["sessionId"]
            assert p.native and p.native.model == "offline-test"
            q = p.stream_prompt(cwd, sid, [dict(type="text",text="TEST_INPUT"),
                                           dict(type="image",mimeType="image/png",data=PNG)])
            events = []
            while True:
                event = q.get(timeout=15)
                events.append(event)
                if event["type"] in ("error","done"):
                    break
            assert event.get("stopReason") == "end_turn", event
            assert "".join(e["text"] for e in events if e["type"] == "text") == "MOCK_OK"
            usage = [e["stats"] for e in events if e["type"] == "usage"]
            assert usage and usage[-1]["cacheHitPct"] == 75 and usage[-1]["ctxUsed"] == 1240, usage
            turn = next(e["turnId"] for e in events if e["type"] == "native_turn")
        messages, stats = idx.read_codex_history(sid)
        assert stats["cacheHitPct"] == 75 and stats["ctxUsed"] == 1240, stats
        assert [m["text"] for m in messages] == ["TEST_INPUT", "MOCK_OK"]
        assert len(messages[0]["images"]) == 1
        assert messages[0]["nativeTurnId"] == turn
        with native() as p:
            assert p.open_session(cwd, sid)["sessionId"] == sid
            q = p.stream_prompt(cwd, sid, [dict(type="text",text="/compact")])
            compact_seen = False
            while True:
                event = q.get(timeout=15)
                compact_seen |= event["type"] == "compacted"
                if event["type"] in ("error","done"):
                    break
            assert event.get("stopReason") == "end_turn", event
            assert compact_seen, "native compaction event missing"
            fixture.received.clear()
            fixture.delay = True
            q = p.stream_prompt(cwd, sid, [dict(type="text",text="TEST_STOP")])
            try:
                assert fixture.received.wait(5)
                p.cancel()
                while True:
                    event = q.get(timeout=5)
                    if event["type"] in ("error","done"):
                        break
                assert event.get("stopReason") == "cancelled", event
            finally:
                fixture.release.set()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=".") as temp, http.server.ThreadingHTTPServer(("127.0.0.1",0), Fixture) as server:
        server.received = threading.Event()
        server.delay = False
        server.release = threading.Event()
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        try:
            main(Path(temp).resolve(), server)
            assert server.received.is_set()
        finally:
            server.shutdown()
    print("PASS native Codex / loopback fixture / PNG / UTF-8 cwd / stream / history / resume / compact / interrupt")
