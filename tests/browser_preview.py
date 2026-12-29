"""Isolated end-to-end check of the extracted archive using the loopback fixture."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from contextlib import contextmanager
from browser_smoke import CHROME
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from test_preview2 import TestTransport

from scripts.build_release import NAME
TEST = """
  await until("window.AgyV2 && document.querySelector('#newChatBtn')");
  await run("document.querySelector('#newChatBtn').click()");
  await run("document.querySelector('[data-eng=strata]').click();document.querySelector('#mGo').click()");
  await until("document.querySelector('#localEffort')?.value==='default' && document.querySelector('#localRules').value==='skip'");
  await send("preview-local-only", "sendBtn");
  await until("document.querySelector('.msg.assistant')?.innerText.includes('OK')");
  await call("Page.reload",{ignoreCache:true});
  await until("document.querySelector('.msg.assistant')?.innerText.includes('OK')");
  console.log("PASS blank installation / private local endpoint / first turn / history");
"""


@contextmanager
def child(args, **kwargs):
    with subprocess.Popen(args, creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0), **kwargs) as process:
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)


def exercise(root, case):
    with zipfile.ZipFile(ROOT/"_previews"/(NAME+".zip")) as archive:
        archive.extractall(root)
    env = {k:v for k,v in os.environ.items() if k.upper() in
           ("SYSTEMROOT","WINDIR","SYSTEMDRIVE","COMSPEC","PATHEXT")}
    for k in ("PATH","TEMP","TMP","HOME","USERPROFILE","APPDATA","LOCALAPPDATA","CODEX_HOME"):
        env[k] = str(root)
    env.update(AGY_LOCAL_LLM_URL=case.base, AGY_LOCAL_LLM_API_KEY="fixture", http_proxy="http://127.0.0.1:1")
    code = ("from app import server as s; srv=s.LocalServer(('127.0.0.1',0),s.Handler); "
            "print(srv.server_port,flush=True); srv.serve_forever()")
    with child([sys.executable,"-B","-S","-X","utf8","-c",code],cwd=root/NAME,
               env=env,stdout=subprocess.PIPE) as app:
        url = "http://127.0.0.1:%d/" % int(app.stdout.readline())
        profile = root/"profile"
        driver = (ROOT/"tests/browser_delivery.mjs").read_text("utf8")
        script = root/"test.mjs"
        script.write_text(driver[:driver.index('  await until("document.querySelectorAll(\'.sess-card')]+
                          TEST+driver[driver.rindex("  if(errors.length)"):],"utf8")
        with child([str(CHROME),"--headless","--disable-background-networking","--no-first-run",
            "--disable-extensions","--disable-sync","--no-default-browser-check","--remote-debugging-port=0",
            "--user-data-dir="+str(profile),"about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL) as chrome:
            port = profile/"DevToolsActivePort"
            for _ in range(100):
                if port.exists():
                    break
                time.sleep(.05)
            node = ROOT/"agy_webui/tools/codex/node.exe"
            subprocess.run([str(node) if node.exists() else shutil.which("node"),str(script),
                            port.read_text().splitlines()[0],url],check=True,timeout=25)
            chrome.wait(timeout=5)
        calls = [c for c in case.calls if c[2]]
        assert len(calls) == 1 and calls[0][1] == "Bearer fixture"
        assert "chat_template_kwargs" not in calls[0][2] and "AGENTS.md" not in json.dumps(calls[0][2])
        assert not (root/"workspaces").exists()
        assert len(list((root/NAME/"workspaces").glob("session_*"))) == 1
        assert "fixture" not in (root/NAME/"data"/"workspaces.json").read_text("utf8")


if __name__ == "__main__":
    case = TestTransport()
    try:
        case.setUp()
        with tempfile.TemporaryDirectory() as folder:
            exercise(Path(folder),case)
    finally:
        case.doCleanups()
