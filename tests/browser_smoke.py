"""Isolated Chrome, synthetic fetch and static web assets. No model or user profile."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
import threading

WEB = Path(__file__).resolve().parents[1]/"web"


def _find_chrome() -> Path:
    candidates = [
        os.environ.get("AGY_CHROME", ""),
        str(Path(os.environ.get("ProgramW6432", "C:/Program Files")) / "Google/Chrome/Application/chrome.exe"),
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        str(Path(os.environ.get("PROGRAMFILES", "C:/Program Files")) / "Google/Chrome/Application/chrome.exe"),
        str(Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/Application/chrome.exe") if os.environ.get("LOCALAPPDATA") else "",
        shutil.which("chrome") or "",
    ]
    for raw in candidates:
        if raw and Path(raw).is_file():
            return Path(raw)
    return Path("C:/Program Files/Google/Chrome/Application/chrome.exe")


CHROME = _find_chrome()

SCRIPT = r"""
<script type="module">
import { state, getRun } from "/web/js/api.js";
import { openSession, initChat, sendOrQueue } from "/web/js/chat.js";
import { renderMarkdown, wireMarkdownInteractions } from "/web/js/markdown.js";
import { initWorkspacePane } from "/web/js/workspace_pane.js";
import { openNewChatModal } from "/web/js/modals.js";
const result = document.createElement("output");
document.body.prepend(result);
const assert = (test, msg) => { if (!test) throw Error(msg); };
const el = id => document.getElementById(id);
let releaseQuota, release, answer, promptCalls = 0, stops = 0;
const json = x => new Response(JSON.stringify(x));
const a = {provider:"codex",id:"one",cwd:"A",title:"A"};
const b = {provider:"agy",id:"two",cwd:"B",title:"B"};
let active=null, last=null, permissions=[], events=[], queue=[], hold="", releaseAck, lost=null;
function start(id,text) {
  active={id,status:"running"};
  events.push({type:"start",id,text,images:[]});
}
function finish(status) {
  last={...active,status};
  events.push({type:"finish",...last});
  active=null; permissions=[];
}
window.confirm = () => true;
window.fetch = async (url, options={}) => {
  if(url.includes("/failed/history")) throw Error("offline");
  if(url.includes("/one/history") && !release) return new Promise(resolve=>{
    release=()=>resolve(json({messages:[{role:"user",text:"OLD"}],cwd:"stale"}));
  });
  if(url.includes("/history")) return json({messages:[{role:"user",text:"ready"}]});
  if(url.includes("/tree")) return json({entries:[]});
  if(url.includes("/quota/codex") && !releaseQuota) return new Promise(resolve=>{
    releaseQuota=()=>resolve(json({plan:"old",account:"stale",week:87}));
  });
  if(url.includes("/quota")) return json({groups:[]});
  if(url.includes("/turns?")) {
    const qs=new URL(url,location.origin).searchParams;
    if (qs.get("messageId")) return json({turn:active?.id===qs.get("messageId") ? active : null});
    const pos=Number(qs.get("cursor") || 0);
    return json({cursor:String(events.length),events:events.slice(pos),active,last,permissions,queue,hold,reset:!pos});
  }
  if(url.endsWith("/prompt")){
    const body=JSON.parse(options.body);
    promptCalls++;
    if (body.text === "draft A") {
      await new Promise(resolve=>releaseAck=resolve);
      start(body.messageId,body.text);
      events.push({type:"tool",id:"x",title:"example"});
      permissions.push({type:"permission",requestId:"r",title:"verify"});
    } else if(body.interruptId) {
      stops++; active.status="stopping"; queue.unshift(body.messageId);
    } else if(body.text==="missing ACK") {
      start(body.messageId,body.text);
      throw Error("lost reply");
    } else if(body.text==="lost" && !lost) {
      lost=body.messageId;
      throw Error("network");
    } else if (active) queue.push(body.messageId);
    else start(body.messageId,body.text);
    return json({id:body.messageId,status:"queued"});
  }
  if(url.endsWith("/permission")){
    answer=JSON.parse(options.body);
    events.push({type:"text",text:"done"});
    finish("done");
    return json({ok:true});
  }
  throw Error(url);
};
try {
  initWorkspacePane(); initChat();
  const late=openSession(a);
  el("promptInput").textContent="draft A";
  await openSession(b);
  assert(!el("promptInput").textContent,"draft leaked into B");
  release(); releaseQuota(); await late;
  await new Promise(r=>setTimeout(r,10));
  assert(!el("quotaCard").textContent.includes("stale") && el("quotaBody").textContent.includes("尚無 AGY"), "stale quota");
  assert(state.activeWsCwd==="B" && state.activeSession.cwd==="B","stale cwd");
  assert(el("messages").textContent.includes("ready"),"stale history");
  el("promptInput").textContent="draft B";
  await openSession(a);
  assert(el("promptInput").textContent==="draft A","draft not restored");
  el("promptInput").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,isComposing:true}));
  assert(!promptCalls,"IME triggered send");
  const pending=sendOrQueue();
  assert(el("promptInput").textContent==="draft A","cleared before ack");
  await sendOrQueue();
  assert(promptCalls===1,"double send");
  el("promptInput").textContent="new draft";
  releaseAck(); await pending;
  assert(el("promptInput").textContent==="new draft","ack cleared edits");
  assert(!answer && el("permissionBanner").querySelectorAll("button").length===2,"permission not waiting");
  const old = el("messages").firstElementChild;
  el("messages").querySelector(".live-tools details").open=true;
  events.push({type:"tool",id:"x",status:"completed",rawOutput:"<b>literal</b>"});
  await new Promise(r=>setTimeout(r,100));
  assert(el("messages").querySelector(".live-tools details summary")?.textContent.includes("已完成"),"tool patch missing");
  assert(old === el("messages").firstElementChild,"old messages replaced");
  el("permissionBanner").querySelectorAll("button")[1].click();
  await new Promise(r=>setTimeout(r,60));
  assert(answer?.requestId==="r" && answer.allow && !getRun("codex:one").streaming,"approval failure");
  assert(el("messages").querySelector(".assistant:last-child details")?.open &&
         el("messages").textContent.includes("<b>literal</b>"), "tool fold closed or unsafe markup");
  el("promptInput").textContent="turn 2";
  await sendOrQueue();
  await new Promise(r=>setTimeout(r,20));
  el("promptInput").textContent="urgent";
  await sendOrQueue("interrupt");
  assert(stops===1 && promptCalls===3 && getRun("codex:one").queue.length===1,"early interrupt");
  assert(el("stopBtn").disabled && el("queueBanner").textContent.includes("等引擎"),"false confirmation");
  finish("stopped"); start(queue.shift(),"urgent");
  await new Promise(r=>setTimeout(r,100));
  assert(promptCalls===3 && el("messages").textContent.includes("urgent"),"queued turn missing");
  el("promptInput").textContent="hold";
  await sendOrQueue("queue");
  hold="未知"; finish("unknown");
  await new Promise(r=>setTimeout(r,100));
  assert(promptCalls===4 && getRun("codex:one").queue.length===1 && el("queueBtn").disabled,"unknown terminal dispatched");
  hold="";queue=[];
  await new Promise(r=>setTimeout(r,100));
  el("promptInput").textContent="lost";
  await sendOrQueue();
  assert(el("promptInput").textContent==="lost" && el("sendBtn").disabled,"lost ack not held");
  el("queueBanner").querySelector("button").click();
  await new Promise(r=>setTimeout(r,100));
  assert(active?.id===lost && !el("promptInput").textContent,"retry did not use original id");
  finish("done");
  await new Promise(r=>setTimeout(r,100));
  const before=promptCalls;
  el("promptInput").textContent="missing ACK";
  await sendOrQueue();
  assert(promptCalls===before+1 && !getRun("codex:one").pending && !el("promptInput").textContent && !el("queueBtn").disabled,"receipt lookup failed");
  await openSession({...b,id:"failed"});
  el("promptInput").textContent="do not send";
  await sendOrQueue();
  assert(promptCalls===before+1 && el("sendBtn").disabled && el("messages").querySelector("button"),"blind send after failure");
  openNewChatModal();
  assert(el("mWsSelect").value==="" && el("mGo"),"bad new session dialog");
  const badMd = renderMarkdown("[連結](file:///C:/demo/%ZZ%USERPROFILE%/a.md)\n```js\nconst x = 1;\n```");
  assert(badMd.includes("data-file-path") && badMd.includes("data-copy-code"), "malformed percent URI broke markdown");
  let clickedPath = "";
  const probe = document.createElement("div");
  probe.innerHTML = badMd;
  wireMarkdownInteractions(probe, p => { clickedPath = p; });
  probe.querySelector(".file-link").click();
  assert(clickedPath.includes("%ZZ%USERPROFILE%"), "file-link interaction not wired");
  const {renderUserContent,renderMessages} = await import("/web/js/chat.js");
  const nav = await import("/web/js/bubble_nav.js");
  const {bus} = await import("/web/js/api.js");
  const sample = document.createElement("div");
  const raw = "> 【轉發對話片段 · 來源：Demo】\n> \n> 使用者：\n> <b>hello</b>\n\n[↩ 批註｜Agent]\n> test\n---\nOK\n[/↩]\n> two\n批註：done\n\n[文字附件 sample.txt]\n~~~\n> literal\n~~~";
  renderUserContent(sample,{text:raw});
  assert(sample.querySelectorAll(".sent-quote").length===3 && !sample.querySelector("b") &&
    sample.querySelector(".forwarded").textContent.includes("<b>hello</b>") &&
    sample.querySelector(".quote-note").textContent.includes("OK") &&
    sample.querySelector(".sent-text-body").textContent==="> literal","quote display");
  nav.initBubbleNav();
  const stream = {provider:"agy",id:"scroll",cwd:"test"};
  state.activeSession=stream;
  state.messagesMap.set("agy:scroll",[{role:"user",text:"row\n".repeat(90)}]);
  renderMessages();
  const area=el("messages");
  const feed = events => bus.emit("delivery:events",{s:stream,events});
  feed([{type:"start",id:"live",text:"go",images:[]}]);
  const delta = () => feed([{type:"text",id:"live",text:"\nnew line\n"}]);
  assert(area.scrollTop>100,"history must overflow");
  area.dispatchEvent(new WheelEvent("wheel",{deltaY:-18}));
  assert(!nav.autoFollow,"wheel must pause before scroll");
  area.scrollTop-=18;
  area.dispatchEvent(new Event("scroll"));
  const top=area.scrollTop, height=area.scrollHeight;
  for(let i=0;i<10;i++) delta();
  await new Promise(r=>setTimeout(r,75));
  delta();
  nav.refreshChatNavigation();
  assert(area.scrollHeight>height && !nav.autoFollow && Math.abs(area.scrollTop-top)<2,"stream stole scroll");
  document.querySelector(".jump-bottom-btn").click();
  delta();
  await new Promise(r=>setTimeout(r,75));
  delta();
  assert(nav.autoFollow && area.scrollHeight-area.scrollTop-area.clientHeight<3,"follow did not resume");
  sessionStorage.setItem("agy.pending.agy:scroll","draft");
  bus.emit("session:removed",stream);
  assert(!sessionStorage.getItem("agy.pending.agy:scroll"),"pending draft left behind");
  result.textContent="PASS";
} catch(e) { result.textContent="FAIL "+e.stack; }
</script>
"""

class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/":
            html = (WEB/"index.html").read_text(encoding="utf8").split('<script type="module"')[0]
            self.send_response(200)
            self.send_header("Content-Type","text/html;charset=utf-8")
            self.end_headers()
            self.wfile.write((html+SCRIPT+"</body></html>").encode())
        elif self.path.startswith("/web/"):
            self.path = self.path[4:]
            super().do_GET()
        else:
            self.send_error(404)

    def guess_type(self, path):
        return "application/javascript" if path.endswith(".js") else super().guess_type(path)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1",0),partial(Static,directory=str(WEB))) as http:
        thread = threading.Thread(target=http.serve_forever,daemon=True)
        thread.start()
        try:
            result = subprocess.run([str(CHROME),"--headless","--disable-background-networking","--no-first-run",
                "--no-default-browser-check","--disable-extensions","--disable-sync","--window-size=1920,1080",
                f"--user-data-dir={temp}","--virtual-time-budget=3000","--dump-dom",
                f"http://127.0.0.1:{http.server_port}/"],capture_output=True,timeout=25)
            out = result.stdout.decode("utf8",errors="replace")
            status = out.partition("<output>")[2].partition("</output>")[0]
            print(status or result.stderr.decode(errors="replace")[-500:])
            assert status == "PASS"
        finally:
            http.shutdown()
            thread.join()
