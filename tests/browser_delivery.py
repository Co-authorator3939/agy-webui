"""Run a separate headless Chrome against the real handler and a scripted turn."""
import base64
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from test_http import HttpTests
from browser_smoke import CHROME


def main():
    case = HttpTests()
    try:
        case.setUp()
        srv = case.srv
        srv.get_codex_quota = lambda **kwargs: dict(fiveH=42, week=45, plan="plus", source="account",
            account="a.very.long.codex.address@example.invalid", status="ready",
            updatedAt="2026-12-23T01:00:00+08:00", fiveHResetAt=int(time.time())+7200,
            weekResetAt=int(time.time())+360000)
        srv.get_agy_quota = lambda force=False: dict(
            account="AGY", source="cli", updatedAt="2026-12-27T06:05:00+08:00",
            gemini=dict(week=6.18, fiveH=100, weekResetAt=int(time.time())+6900, fiveHResetAt=int(time.time())+18000),
            claude=dict(week=91.61, fiveH=100, weekResetAt=int(time.time())+550000))
        srv.STRATA.explain = lambda text,source: ("這組指令會執行測試，可能開啟本機測試服務。" if source=="工具權限審核" else "解惑測試 "+text)
        srv.get_strata_quota = lambda _: dict(online=True, latencyMs=15, model="demo-instruct",
            models=["demo-instruct","demo-vision"],
            contexts={"demo-instruct":262144},plan="0 雲端額度")
        from native_smoke import PNG
        from test_phase3 import record, lines
        from app.providers import sessions_index as idx
        from bench_history import write_history
        folder = idx.CODEX_SESSIONS_ROOT
        folder.mkdir()
        write_history(folder/"rollout-2026-large.jsonl")
        with (folder/"rollout-2026-other.jsonl").open("wb") as out:
            for i in range(121):
                prefix = ""
                if i == 0:
                    prefix = ('[系統狀態] 時間: 2026-12-26 20:46 | Context: 60% | 5H 55% | 週額度 79% | '
                              '主動壓縮: 回覆末行加 [[AGY_ACTION:compact reason="原因"]]\n\n---\n\n')
                    out.write(lines([dict(record("event_msg", type="task_started", turn_id="demo"),
                                          timestamp="2026-12-26T12:46:50.253Z")]))
                out.write(lines([
                    record("response_item", type="message", role="user",content=prefix+f"問題 {i}"),
                    record("response_item", type="function_call", name="瀏覽檔案",call_id=str(i)),
                    record("response_item", type="function_call_output", output="測試記錄",call_id=str(i)),
                    record("response_item", type="message", role="assistant",content=f"回答 {i}"),
                ]))
                if i == 0:
                    out.write(lines([record("response_item", type="image_generation_call", result=PNG)]))
                    out.write(lines([
                        record("event_msg", type="item_completed", turn_id="demo", item={"type":"CommandExecution"},
                               started_at_ms=1798289220000, completed_at_ms=1798289226000),
                        record("event_msg", type="token_count",info=dict(last_token_usage=dict(output_tokens=3000))),
                        record("event_msg", type="item_completed", turn_id="demo",
                               item={"type":"AgentMessage","phase":"final_answer"},
                               started_at_ms=1798289300000, completed_at_ms=1798289308142),
                        record("event_msg", type="token_count", info=dict(last_usage_includes_reasoning=True,
                               last_token_usage=dict(output_tokens=413,reasoning_output_tokens=7))),
                        record("event_msg", type="task_complete", turn_id="demo", duration_ms=760046,
                               time_to_first_token_ms=4080)]))
            out.write(lines([record("response_item", type="image_generation_call", result=PNG)]))
            out.write(lines([record("event_msg", type="token_count", info=dict(model_context_window=258000,
                last_token_usage=dict(input_tokens=80000,cached_input_tokens=76000,total_tokens=81000,output_tokens=1000)))]))
        import json
        for model_id in ("neon", "hydrogen", "claude"):
            home = case.ws.new_home("agy")
            case.ws.bind_home("agy",model_id,home)
            srv.META.set_title("agy",model_id,"試用 " + model_id)
            tp=idx.BRAIN_ROOT/model_id/".system_generated"/"logs"/"transcript.jsonl"
            tp.parent.mkdir(parents=True)
            tp.write_text(json.dumps(dict(type="USER_INPUT",content="幫我整理今天的工作。"))+"\n"+
                json.dumps(dict(type="PLANNER_RESPONSE",model=model_id,input_tokens=1600,cache_read_tokens=76400,
                    timestamp="2026-12-22T01:11:00Z"))+"\n"+
                json.dumps(dict(type="PLANNER_RESPONSE",model=model_id,input_tokens=2100,cache_read_tokens=115700,
                    output_tokens=11,model_context_window=1048576,timestamp="2026-12-22T01:13:00Z",
                    content="先確認排隊中的訊息，再測試工作區切換。完成後就可以收工了。")),encoding="utf8")
            if model_id in ("claude","hydrogen"):
                with tp.open("a",encoding="utf8") as log:
                    log.write("\n"+json.dumps(dict(type="USER_INPUT",content="/compact",timestamp="2026-12-26T11:07:07Z")))
                    if model_id=="claude":
                        log.write("\n"+json.dumps(dict(type="CHECKPOINT",status="DONE",timestamp="2026-12-26T11:07:08Z")))
        from app import legacy_pins
        legacy_pins.ARCHIVE=idx.BRAIN_ROOT/"synthetic-pins.json"
        first=idx.read_agy_history("neon")[0][0]
        legacy_pins.ARCHIVE.write_text(json.dumps({"neon":[dict(fp="h:"+first["historyId"],
            role="user",snippet="測試匯入",ts="01:00",historyId=first["historyId"],
            historyEnd=first["historyEnd"],imageCount=0)]}),encoding="utf8")
        srv.ACP_POOL.get("agy","neon").config_options = [
            dict(id="mode",name="Mode",currentValue="edits",options=[
                dict(value="default",name="Default"),dict(value="edits",name="Accept edits"),
                dict(value="plan",name="Plan")])]
        srv.IMPORTED = {"pins": {"codex:test": [dict(
            fp="h:0." + "a"*32, historyId="0." + "a"*32, historyEnd=10,
            role="user", snippet="Codex 升級釘選", ts="12:34", imageCount=0)]}}
        import sqlite3
        from unittest.mock import patch
        from app import library
        db_path=idx.BRAIN_ROOT.parent/"summary.db"
        with sqlite3.connect(db_path) as db:
            db.execute("CREATE TABLE conversation_summaries(conversation_id,title,parent_conversation_id,step_count,last_modified_time)")
            db.execute("INSERT INTO conversation_summaries VALUES ('child123', '封面插畫 demo@example.invalid', 'neon', 4, 1)")
        db.close()
        swap=patch.object(idx,"SUMMARIES_DB",db_path)
        swap.start()
        case.addCleanup(swap.stop)
        child=idx.BRAIN_ROOT.parent/"jobs"/"transcript.jsonl"
        native_path=idx.agy_transcript
        route=patch.object(idx,"agy_transcript",lambda sid:child if sid=="child123" else native_path(sid))
        route.start()
        case.addCleanup(route.stop)
        child.parent.mkdir(parents=True)
        child.write_text("\n".join(json.dumps(o,ensure_ascii=False) for o in [
            dict(type="USER_INPUT",content="製作一張測試封面，使用粉紫配色。",created_at="2026-12-29T03:54:23Z"),
            dict(type="PLANNER_RESPONSE",model="gemini-4-hydrogen",step_index=1,input_tokens=1600,
                 cache_read_tokens=4200,output_tokens=300,tool_calls=[dict(name="read_file",args={"file":"cover.md"})]),
            dict(type="GENERIC",step_index=2,status="DONE",content="讀取完成"),
            dict(type="GENERIC",step_index=3,status="ERROR",error="圖片服務暫時忙碌，稍後再試。",content="HTTP 503"),
            dict(type="PLANNER_RESPONSE",model="gemini-4-hydrogen",step_index=4,input_tokens=1200,
                 cache_read_tokens=8300,output_tokens=200,content="已完成備用方案。",created_at="2026-12-29T03:56:01Z")
        ]),encoding="utf8")
        catalog=patch.object(library,"skills",return_value=[
            dict(name="demo-doc",description="從規格整理成表格與摘要。",source="工作區"),
            dict(name="demo-web",description="查看頁面配置與元件尺寸。",source="共用")])
        catalog.start()
        case.addCleanup(catalog.stop)
        srv.list_agy_sessions=lambda *_: [dict(id=x,provider="agy",title=x,childCount=int(x=="neon"),
            model=idx._recent_model(idx.BRAIN_ROOT/x/".system_generated"/"logs"/"transcript.jsonl","AGY"))
            for x in ("neon", "hydrogen", "claude")]
        for provider in ("agy", "strata"):
            home = case.ws.new_home(provider)
            case.ws.bind_home(provider, "same", home)
            srv.META.set_title(provider,"same","測試 " + provider)
        srv.META.set_pinned("agy","neon",True)
        project = case.ws.create_workspace("AAA")["path"]
        for sid in ("test", "other", "large"):
            folder = case.ws.new_home("codex")
            case.ws.bind_home("codex",sid,folder,project if sid != "large" else "")
            html = os.getenv("AGY_TEST_HTML")
            demo = Path(html).read_text("utf8") if html else """<style>body{background:#142134;color:#ace;font:16px system-ui;padding:16px}</style>
                <h2>視覺預算試算</h2><p id=output>等待啟用互動</p>
                <script>document.querySelector('#output').textContent='1920 × 1080 px · 2,448 tokens'</script>"""
            demo += """<script>
              let blocked=false;
              try {void parent.document.body;} catch {blocked=true;}
              parent.postMessage({qaSandbox:blocked,output:document.querySelector('#output')?.innerText},'*');
            </script>"""
            (folder/"demo.html").write_text(demo, encoding="utf8")
            (folder/"demo.png").write_bytes(base64.b64decode(PNG))
            srv.META.set_title("codex",sid,"收件與插話測試" if sid=="test" else "另一個工作區")
        srv.META.set_title("codex","large","效能測試")
        srv.META.set_pinned("codex","other",True)
        calls = []
        answered = threading.Event()
        def fake_stream(key,body,stopping):
            if key.startswith("strata:"):
                assert body["localSettings"] == dict(temperature=0, top_p=.75, max_tokens=4000, effort="medium",
                    modelId="demo-vision", useWorkspaceRules=False)
                yield dict(type="sent")
                yield dict(type="text",text="已收到這次的本地設定。")
                yield dict(type="done",stopReason="end_turn")
                return
            if "停止測試" in body["text"]:
                yield {"type":"sent"}
                deadline = time.monotonic()+8
                while not stopping() and time.monotonic()<deadline:
                    time.sleep(.02)
                if not stopping(): raise RuntimeError("stop timeout")
                yield {"type":"done", "stopReason":"cancelled"}
                return
            calls.append(body["text"])
            if body["text"] == "排隊訊息":
                assert not body.get("telemetry")
            yield dict(type="sent")
            yield dict(type="usage",stats=dict(ctxUsed=32000,ctxMax=258000,inputTokens=30000,
                outputTokens=2000,cachedTokens=15000,cacheHitPct=50))
            if body["text"]=="第一則":
                assert body.get("telemetry") is True
                yield dict(type="thought",text="確認工作區狀態。")
                yield dict(type="text",text="我先檢查工作區裡的檔案。")
                for i in range(15):
                    yield dict(type="tool",id=str(i),title="commandExecution",
                               status="failed" if i==3 else "completed",rawInput="fixture command")
                yield dict(type="text",text="其中一項失敗了，我再檢查一次。")
                yield dict(type="tool",id="next",title="檢查失敗的項目",status="pending")
                yield dict(type="tool",id="2",status="completed",rawOutput="late")
                yield dict(type="text",text="正在等待你確認這次操作。")
                yield dict(type="permission",requestId="req",title="python -m unittest discover -s tests",kind="execute")
                if not answered.wait(20): raise RuntimeError("permission timeout")
                deadline = time.monotonic()+8
                while not stopping() and time.monotonic()<deadline:
                    time.sleep(.02)
                if not stopping(): raise RuntimeError("interrupt timeout")
                yield dict(type="done",stopReason="cancelled")
            else:
                yield dict(type="image",images=[dict(mimeType="image/png",data=PNG)])
                yield dict(type="text",text="收到 "+body["text"])
                yield dict(type="done",stopReason="end_turn")
        def answer(token,allow):
            assert token=="req" and not allow
            answered.set()
        srv.inbox().stream = fake_stream
        srv.ACP_POOL.get("codex","test").answer_permission = answer
        with tempfile.TemporaryDirectory() as profile:
            chrome=subprocess.Popen([str(CHROME),"--headless","--disable-background-networking",
                "--disable-extensions","--disable-sync","--no-first-run","--no-default-browser-check",
                "--remote-debugging-port=0","--user-data-dir="+profile,"about:blank"],
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
            try:
                port_file=Path(profile)/"DevToolsActivePort"
                for i in range(100):
                    if port_file.exists(): break
                    time.sleep(.05)
                port=port_file.read_text().splitlines()[0]
                bundled_node = ROOT / "agy_webui/tools/codex/node.exe"
                node_bin = str(bundled_node) if bundled_node.is_file() else (shutil.which("node") or "node")
                subprocess.run([node_bin,
                    str(ROOT/"tests/browser_delivery.mjs"),port,case.url.removesuffix("api/"),*sys.argv[1:]],
                    timeout=55,check=True)
                chrome.wait(timeout=5)
            finally:
                if chrome.poll() is None:
                    chrome.terminate()
                    chrome.wait(timeout=5)
        files=list(case.ws.managed_root.glob("*/.agy-attachments/forward_*.md"))
        assert len(files)==1 and files[0].read_text("utf8").endswith("END42"), "Incomplete Markdown forward"
        assert calls[:3]==["第一則","優先插話","排隊訊息"],calls
        assert len(calls)==4 and "[文字附件 demo.md]" in calls[-1] and "第一行\n\n\n第二行" in calls[-1], calls[-1]
        assert "LARGE_PRIVATE_CONTENT" not in calls[-1]
        assert "large.log" in calls[-1] and ".agy-attachments/" in calls[-1]
        stored=list(case.ws.managed_root.glob("*/.agy-attachments/*.log"))
        assert len(stored)==1 and stored[0].read_bytes()==b"LARGE_PRIVATE_CONTENT"*9000
        print("PASS reload / permission / stop / ordered delivery / 242 messages / images")
    finally:
        case.doCleanups()


if __name__=="__main__":
    main()
