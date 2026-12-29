"""Exercise the atlas with synthetic metrics in a clean browser and temporary data directory."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from browser_delivery import ROOT, HttpTests, CHROME


def demo():
    end=int(time.time())-2
    snaps=[]
    series=[]
    for i,model in enumerate(["gemini-4-neon-high","gemini-4-hydrogen-high","gemini-4-carbon-medium",
            "claude-opus-5-5-high","gpt-6.3-astra","Strata · 本地模型"]):
        pool=["gemini","gemini","gemini","claude","codex","strata"][i]
        engine="agy" if i<4 else pool
        title=["工作台介面驗收","早報資料整理","模型對照","整合測試","程式碼審閱","社群雷達整理"][i]
        steps,tools,flags=[],[],[]
        for j in range(134):
            t=end-((134-j)*17037+i*1551)
            inputs=32000+j*431+i*201
            cached=int(inputs*(.07 if j%13==1 else .81+i*.024))
            steps.append([t,model,inputs,cached,300+i*59,45,42+(j%8)*2+i*9,2+i*.6])
            flags.append([t,model,"turn"])
            if i!=5:
                tools.append([t,model,["read_file","run_command","edit_file","search","update_steps"][j%5],j%17!=1])
        series.append(dict(key=engine+":demo"+str(i),title=title,parent="demo0" if i==1 else "",flags=flags,tools=tools,steps=steps))
    for i,p in enumerate(["gemini","claude","codex"]):
        for j in range(120):
            t=end-3600*(119-j)
            snaps.append([t,p,100-(j//6)*(1+i*.6),95-(j%5)*(4+i*2),end+86400,t-(j%5)*3600+18000])
    return dict(ok=True,baselines=dict(gemini=[460000,7],claude=[75000,3]),elapsed=183,skipped=0,files=6,sessions=series,snapshots=sorted(snaps),
                memory=dict(active=40,superseded=30),schedule=dict(jobs=10,active=7,today=2,reports=22),
                cycles=[[end-86400*(7*i+6),"第 "+str(8-i)+" 次重置",12,"normal_weekly"] for i in range(7,-1,-1)])


def main():
    case=HttpTests()
    try:
        case.setUp()
        case.srv.ATLAS.report=lambda _:demo()
        case.srv.get_agy_quota=lambda force=False:dict(provider="agy",gemini={},claude={})
        case.srv.get_codex_quota = lambda force=None:dict(provider="codex")
        with tempfile.TemporaryDirectory() as tmp:
            browser=subprocess.Popen([str(CHROME),"--headless","--disable-background-networking",
                "--disable-extensions","--disable-sync","--no-first-run","--no-default-browser-check",
                "--remote-debugging-port=0","--user-data-dir="+tmp,"about:blank"],
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
            try:
                port=Path(tmp)/"DevToolsActivePort"
                for _ in range(100):
                    if port.exists(): break
                    time.sleep(.05)
                node=ROOT/"agy_webui/tools/codex/node.exe"
                script=Path(tmp)/"atlas.mjs"
                driver=(ROOT/"tests/browser_delivery.mjs").read_text("utf8")
                script.write_text(driver[:driver.index('  await until("document.querySelectorAll(\'.sess-card')]+
                    (ROOT/"tests/atlas_check.mjs").read_text("utf8")+driver[driver.rindex("  if(errors.length)"):],"utf8")
                (ROOT/"_previews").mkdir(exist_ok=True)
                subprocess.run([str(node) if node.is_file() else shutil.which("node"),str(script),
                    port.read_text().splitlines()[0],case.url.removesuffix("api/"),str(ROOT/"_previews/atlas-")],check=True,timeout=30)
                browser.wait(timeout=5)
            finally:
                if browser.poll() is None:
                    browser.terminate()
                    browser.wait(timeout=5)
    finally:
        case.doCleanups()

if __name__=="__main__":
    main()
