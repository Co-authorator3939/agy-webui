import { writeFileSync } from "node:fs";
const [, , port, url, screenshot] = process.argv;
const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
const tab = pages.find(x => x.type === "page" && x.url === "about:blank");
const ws = new WebSocket(tab.webSocketDebuggerUrl);
const waiting = new Map(), errors = [];
let seq = 0;
await new Promise(resolve => ws.onopen = resolve);
ws.onmessage = event => {
  const m = JSON.parse(event.data);
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description);
  if (!m.id) return;
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
};
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, m => m.error ? reject(Error(m.error.message)) : resolve(m.result));
    ws.send(JSON.stringify({id, method, params}));
  });
}
async function run(expression) {
  const d = await call("Runtime.evaluate",{expression, awaitPromise:true,returnByValue:true});
  if(d.exceptionDetails) throw Error(d.exceptionDetails.exception?.description);
  return d.result.value;
}
async function until(expr) {
  for(let i=0; i<90; i++) {
    if(await run(expr)) return;
    await new Promise(r=>setTimeout(r,50));
  }
  throw Error(expr + " / " + await run("document.body.innerText.slice(-650)"));
}
async function send(text, button) {
  await until("!document.getElementById('" +button+"').disabled");
  await run("document.querySelector('#promptInput').textContent='" + text + "';document.getElementById('"+button+"').click()");
  await until("document.querySelector('#promptInput').textContent===''");
}
try {
  await call("Runtime.enable");
  await call("Page.enable");
  await call("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await call("Page.navigate",{url});
  await until("document.querySelectorAll('.sess-card').length===8");
  await run("[...document.querySelectorAll('.sess-card')].find(c=>c.innerText.includes('收件與插話測試')).click()");
  await until("window.AgyV2.state.activeSession.id==='test'");
  if (!await run("(async()=>{const api=await import('/web/js/api.js');try{await api.mutationResult(new Response('<html>',{status:413}))}catch(e){return e.status===413 && e.message.includes('HTTP 413')}})()"))
    throw Error("HTML 413 handling");
  await until("document.querySelector('#quotaAccount').title==='a.very.long.codex.address@example.invalid'");
  await run(`{
    const el=document.querySelector("#quotaAccount"), head=el.closest(".quota-head");
    if(el.textContent!==el.title || document.querySelector("#quotaPlan").textContent!=="plus" ||
      head.scrollWidth>head.clientWidth+1) throw Error("Codex account overflow");
    document.querySelector("#quotaMaskBtn").click();
    if(el.title || el.textContent.includes("@")) throw Error("masked address");
    document.querySelector("#quotaMaskBtn").click();
    document.querySelector("#quotaRefreshBtn").click();
  }`);
  await until("performance.getEntriesByType('resource').some(e=>e.name.endsWith('/api/quota/codex?force=1')) && document.querySelector('#quotaBody').textContent.includes('CLI 查詢')");
  console.log("PASS Codex identity / privacy / forced refresh");
  await until("localStorage.getItem('agy_v2_upgrade014_pins:codex:test')==='1'");
  await run("document.querySelector('#pinTopBtn').click()");
  await until("document.body.innerText.includes('Codex 升級釘選')");
  await run("document.querySelector('.remove-pin').click()");
  await until("document.querySelector('#pinTopBtn').classList.contains('hidden')");
  console.log("PASS Codex upgrade pin / remove");
  const checkOrder = async () => {
    const order = await run(`Array.from(document.querySelectorAll('.msg.assistant:last-child > :not(.msg-meta,.msg-hover-rail,.msg-reactions)'),
      e=>e.matches("details")?"摘要":e.matches(".live-tools")?"工具":"正文").join(",")`);
    if(order!=="摘要,正文,工具,正文,工具,正文") throw Error("timeline " + order);
  };
  await run(`const group=document.querySelector(".sess-card.active").closest(".ws-group");
    const project=window.AgyV2.state.workspaces.find(w=>w.name==="AAA");
    if(group.querySelector(".ws-group-name").innerText!=="AAA" || group.querySelectorAll(".sess-card").length!==1 ||
       project.sessions.length!==2 || !project.sessions.some(s=>s.id==="other" && s.pinned) ||
       document.querySelector(".ws-group .ws-group-name").innerText!=="置頂對話")
      throw Error("project membership");
    document.querySelector("#newChatBtn").click();
    if(!document.querySelector("#mWsSelect").selectedOptions[0].text.includes("AAA")) throw Error("wrong project");
    document.querySelector("#mCancel").click();`);
  await send("第一則","sendBtn");
  await until("document.querySelector('#permissionBanner button')");
  await checkOrder();
  await run("document.getElementById('telemetry').click()");
  await send("排隊訊息","queueBtn");
  await until("document.querySelector('#queueBanner').textContent.includes('排隊 1')");
  await run(`[...document.querySelectorAll("#queueBanner button")].find(b=>b.textContent==="撤回編輯").click()`);
  await until("document.querySelector('#promptInput').textContent==='排隊訊息'");
  await run("window.wasHere=true");
  await call("Page.reload",{ignoreCache:true});
  await until("!window.wasHere && document.querySelectorAll('#permissionBanner button').length===2 && document.querySelector('#promptInput').textContent==='排隊訊息'");
  await until("document.querySelector('.sess-card.active').getBoundingClientRect().bottom <= document.getElementById('wsTree').getBoundingClientRect().bottom + 1");
  if(await run("window.AgyV2.state.runs.get('codex:test').queue.length")) throw Error("withdrawn prompt resent");
  if(screenshot) {
    await run(`document.querySelectorAll('button,span,div').forEach(el=>{
      if(!el.children.length && /AppData|Users/i.test(el.textContent)) el.textContent='E:/test/workspaces/session_123';
    })`);
    writeFileSync(screenshot.replace(/\.png$/, "-recall.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await send("排隊訊息","queueBtn");
  await until("document.querySelector('#queueBanner').textContent.includes('排隊 1')");
  if(!await run("window.AgyV2.state.activeSession.id==='test' && document.querySelectorAll('.msg.user').length===1")) throw Error("reload duplicated or switched");
  if(await run("document.getElementById('telemetry').checked")) throw Error("telemetry preference lost");
  await run("document.getElementById('telemetry').click()");
  await until("document.querySelector('.review-help')?.textContent.includes('這組指令')");
  await checkOrder();
  await run(`const g=document.querySelector(".live-tools .tool-group");
    if(!g || g.open || !g.textContent.includes("15") || !g.textContent.includes("失敗或停止 1")) throw Error('tool summary');
    g.open=true;`);
  await until("document.querySelectorAll('.live-tools .tool-list details').length===15");
  if(!await run("document.querySelectorAll('.live-tools .tool-list details')[2].textContent.includes('late')")) throw Error("lost tool update");
  await run(`(async()=>{
    const {renderUserContent}=await import("/web/js/chat.js");
    const {renderToolSegment}=await import("/web/js/tool_cards.js");
    const pane=document.createElement("dialog");
    pane.id="toolExample";
    pane.style="width:850px;max-width:90vw;background:#171e29;color:#eee;border:1px solid #364459;border-radius:12px";
    document.body.append(pane);pane.showModal();
    const bubble=document.createElement("div");
    bubble.className="msg user";
    pane.append(bubble);
    const canvas=document.createElement("canvas");
    canvas.width=120;canvas.height=48;
    const images=["teal","purple"].map(color=>{
      const ctx=canvas.getContext("2d");ctx.fillStyle=color;ctx.fillRect(0,0,120,48);
      return {mimeType:"image/png",data:canvas.toDataURL().split(",")[1]};
    });
    renderUserContent(bubble,{text:"開始[圖片#2]中間[圖片#1]結束",images});
    const nodes=bubble.firstChild.childNodes;
    if(nodes.length!==5||nodes[2].textContent!=="中間"||!nodes[1].querySelector("img").src.endsWith(images[1].data)
      ||!nodes[3].querySelector("img").src.endsWith(images[0].data)) throw Error("image order");
    const tools=[
      {title:"commandExecution",rawInput:"Get-Content app/server.py",_t0:0,_tEnd:2000},
      {title:"exec_command",rawInput:{cmd:"apply_patch web/main.js"},_t0:1000,_tEnd:3000},
      {title:"run_command",rawInput:{IsDaemon:true,CommandLine:"python app/service.py"},_t0:5000,_tEnd:5500},
      {title:"create_file",rawInput:{Path:"tests/demo.py"},_t0:5200,_tEnd:5300}
    ].map(t=>({...t,status:"completed"}));
    const box=document.createElement("div");pane.append(box);
    renderToolSegment(box,{tools,toolsOpen:true,activeTab:-1});
    if(!box.querySelector(".tool-tab-pill").textContent.includes("總計 3.5s"))throw Error("overlap");
    const names=[...box.querySelectorAll(".tc-title")].map(t=>t.textContent);
    if(!["讀取","編輯","啟動常駐背景","建立"].every((x,i)=>names[i].includes(x)))throw Error(names);
  })()`);
  if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-tool-labels.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.getElementById('toolExample').remove()");
  await run("document.querySelector('.live-tools .tool-group').open=false");
  if(screenshot) await run(`document.querySelectorAll('button,span,div').forEach(el=>{
    if(el.children.length===0 && el.textContent.includes('AppData')) el.textContent='E:/test/workspaces/session_123';
  })`);
  if(screenshot) writeFileSync(screenshot,Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await until("document.querySelector('#statsBar').textContent.includes('50%') && document.querySelector('#quotaBody').textContent.includes('後重置')");
  await run("document.querySelector('#permissionBanner button').click()");
  await until("!document.querySelector('#permissionBanner button')");
  await send("優先插話","interruptBtn");
  await until("document.querySelector('#queueBanner').textContent.includes('已完成') && document.querySelectorAll('.msg.user').length===3");
  await until("document.querySelector('.msg.assistant:last-child img')?.naturalWidth===64");
  await run(`window.selectChat = name => [...document.querySelectorAll('.sess-card')].find(c=>c.innerText.includes(name)).click();
    selectChat('另一個工作區')`);
  await until("document.querySelectorAll('.msg').length===36 && document.querySelector('.msg.assistant:last-child img')?.naturalWidth===64");
  if(!await run(`document.querySelector(".msg.assistant:last-child .past-tools + .msg-bubble .reply-text")?.textContent.includes("回答 120")`)) throw Error("history order");
  await run(`document.querySelector('.msg.assistant:last-child img').click()`);
  await until("document.querySelector('.modal-backdrop img')?.naturalWidth===64");
  await run(`document.querySelector('.modal-backdrop img').click();window.area=document.querySelector('#messages');
    area.scrollTop=0; window.fold=area.querySelector('details'); fold.open=true;
    window.anchor=area.querySelector('article'); window.y0=anchor.getBoundingClientRect().top;
    area.querySelector('.history-more').click()`);
  await until("area.querySelectorAll('article').length===72");
  if(!await run("fold.isConnected && fold.open && Math.abs(anchor.getBoundingClientRect().top-y0)<2"))
    throw Error("lost page anchor/fold " + await run("anchor.getBoundingClientRect().top-y0"));
  for(const target of [108,144,180,216,242]){
    await run("area.scrollTop=0;area.querySelector('.history-more').click()");
    await until("area.querySelectorAll('article').length==="+target);
  }
  if(!await run("!area.querySelector('.history-more') && [...area.querySelectorAll('.user .msg-bubble')].every((m,i)=>m.innerText==='問題 '+i)"))
    throw Error("page gaps");
  if (!await run("area.querySelector('.turn-dur-pill')?.textContent.includes('12m 40s') && area.querySelector('.msg-full-time')?.textContent.endsWith(':46:50') && area.querySelector('.turn-bottom-stats')?.textContent.includes('未分類')"))
    throw Error("history timing");
  if(!await run("area.querySelector('.tbs-speed')?.textContent.includes('49.9 t/s')")) throw Error("reply rate");
  if(screenshot) {
    await run("area.querySelector('.tbs-speed').scrollIntoView({block:'center',behavior:'instant'});new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    const clip=await run("(()=>{const r=area.querySelector('.tbs-speed').parentElement.getBoundingClientRect();return {x:r.x-6,y:r.y-4,width:r.width+12,height:r.height+8,scale:2}})()");
    writeFileSync(screenshot.replace(/\.png$/, "-speed.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png",clip})).data,"base64"));
  }
  await run("area.querySelector('.turn-dur-pill').click()");
  await until("document.querySelectorAll('.ttp-row').length===5 && document.querySelector('.turn-timing-popover').innerText.includes('406 token / 8.142')");
  await run("area.querySelector('.turn-dur-pill').click()");
  await call("Emulation.setDeviceMetricsOverride",{width:375,height:812,deviceScaleFactor:1,mobile:true});
  await until("innerWidth===375 && document.getElementById('mobileChats').offsetWidth>0");
  if(!await run(`(()=>{const badge=area.querySelector('.tbs-speed');
    const box=badge.getBoundingClientRect(), row=badge.closest('.turn-bottom-stats');
    return box.width>0 && box.left>=0 && box.right<=innerWidth && row.scrollWidth<=row.clientWidth+1})()`))
    throw Error("reply rate mobile overflow");
  await call("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await until("innerWidth===1440 && !document.getElementById('mobileChats').offsetWidth");
  console.log("PASS reply speed / details / 375px");
  await run(`area.querySelector('article.assistant [data-act="more"]').click();
    [...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes("釘選訊息")).click();`);
  await until("document.querySelector('#compactBtn + #pinTopBtn b')?.textContent==='1'");
  await run("document.querySelector('#pinTopBtn').click()");
  await until("document.querySelector('.pin-pictures')");
  await run(`(async()=>{
    area.scrollTop=321;window.savedTop=area.scrollTop;
    const file = new File([await (await fetch(document.querySelector('#messages img').src)).blob()],"demo.png",{type:"image/png"});
    const dt=new DataTransfer();dt.items.add(file);
    dt.items.add(new File(["第一行\\n\\n\\n第二行\\n<img src=x>"],"demo.md",{type:"text/markdown"}));
    document.querySelector('#promptInput').dispatchEvent(new DragEvent('drop',{dataTransfer:dt}));
    selectChat('收件與插話測試');
  })()`);
  await until("window.AgyV2.state.activeSession.id==='test' && !document.querySelector('#sendBtn').disabled");
  if(await run("!!document.querySelector('#promptInput .inline-img-chip')")) throw Error("image crossed session");
  await run("selectChat('另一個工作區')");
  await until("document.querySelector('#promptInput img')?.naturalWidth===64 && area.querySelectorAll('article').length===242 && document.querySelector('#promptInput .text-file')");
  if(!await run("fold.isConnected && fold.open && Math.abs(area.scrollTop-savedTop)<2 && document.querySelector('#statsBar').textContent.includes('95%')"))
    throw Error("cached switch lost tools/scroll/stats " +await run("JSON.stringify([fold.isConnected,fold.open,savedTop,area.scrollTop,document.querySelector('#statsBar').textContent])"));
  if(!await run("document.querySelector('.text-file .attachment-label').textContent.includes('待送')")) throw Error('unclear text attachment');
  await run("document.querySelector('.text-file .attachment-label').click()");
  if(!await run("document.querySelector('dialog pre').textContent.includes('<img src=x>') && !document.querySelector('dialog img')"))
    throw Error("preview rendered markup");
  await run("document.querySelector('dialog.text-preview[open] button').click()");
  await until("!document.querySelector('dialog[open]')");
  await run("area.scrollTop=area.scrollHeight");
  if(!await run(`[...document.querySelectorAll('.quota-bar-lbl')].every(row=>{
    const [a,b]=[...row.children].map(el=>el.getBoundingClientRect());
    return (a.right<=b.left || a.bottom<=b.top) && row.scrollWidth<=row.clientWidth+1;
  }) && document.querySelector('.ctx-meter-fill').getBoundingClientRect().width>0 &&
    document.querySelector('.inline-img-chip').getBoundingClientRect().right <
    document.querySelector('.text-file').getBoundingClientRect().left`)) throw Error('overlap or missing meter');
  await run("document.querySelector('#toggleWsBtn').click()");
  await until("document.querySelector('#wsPane').offsetWidth>0 && document.querySelector('#wsRulesBar button')");
  const ruleGap=await run("document.querySelector('#wsSearchInput').getBoundingClientRect().top-document.querySelector('#wsRulesBar').getBoundingClientRect().bottom");
  if (ruleGap<=0) throw Error('rules and search overlap');
  console.log("rules / search gap (px)",ruleGap);
  if(screenshot) {
    await run(`document.querySelectorAll('button,span,div').forEach(el=>{
      if(el.children.length===0 && (el.textContent.includes('AppData') || el.textContent.includes('Users'))) el.textContent='E:/test/workspaces/session_123';
    })`);
    writeFileSync(screenshot.replace(/\.png$/, "-history.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await until("!document.querySelector('#sendBtn').disabled");
  await run(`(()=>{
    const dt=new DataTransfer();
    dt.items.add(new File(["LARGE_PRIVATE_CONTENT".repeat(9000)],"large.log"));
    document.querySelector("#promptInput").dispatchEvent(new DragEvent("drop",{dataTransfer:dt}));
  })()`);
  await until("document.querySelector('#promptInput').textContent.includes('large.log')");
  await run("document.querySelector('#sendBtn').click()");
  await until("document.querySelector('#promptInput').textContent==='' && area.querySelectorAll('article').length===244");
  await run(`window.rejected=[];window.alert=message=>rejected.push(message);
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([255,255])],"invalid.md"));
    transfer.items.add(new File([new Uint8Array(131073)],"big.txt"));
    transfer.items.add(new File(["hello"],"binary.exe"));
    document.querySelector('#promptInput').dispatchEvent(new DragEvent('drop',{dataTransfer:transfer}));`);
  await until("rejected.length===3 && !document.querySelector('#promptInput .inline-img-chip') && !document.querySelector('#sendBtn').disabled");
  await (await import("./attachment_check.mjs")).checkAttachments({run,until,call});
  const timings = await run(`(async()=>{
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    async function measure(name, ready) {
      const start = performance.now();
      selectChat(name);
      while (!ready()) {
        if(performance.now()-start>3500) throw Error('timeout '+name);
        await frame();
      }
      await frame();
      return Math.round(performance.now()-start);
    }
    const large = () => area.querySelectorAll('article').length===36 && area.lastElementChild.innerText.includes("299") &&
      !document.querySelector('#sendBtn').disabled;
    const first = await measure('效能測試',large);
    const node = area.firstElementChild.nextElementSibling;
    const switches = [];
    for(const engine of ['strata','agy','strata']) {
      await measure('測試 '+engine,()=>AgyV2.state.activeSession.provider===engine && !!area.querySelector('.empty-state h2') &&
        !document.querySelector('#sendBtn').disabled && !document.querySelector('#statsBar').textContent.includes('95%'));
      if (engine==='strata') {
        const check=document.querySelector('#localEffort');
        if(switches.length && check.value!=="medium") throw Error("thinking preference lost");
        check.value="medium";
        check.dispatchEvent(new Event("change"));
        document.querySelector('#promptInput').textContent='local only';
      } else if(document.querySelector('#promptInput').textContent || document.querySelector('#localEffort'))
        throw Error('provider isolation');
      switches.push(await measure('效能測試',large));
      if(!node.isConnected || document.querySelector('#promptInput').textContent) throw Error("cache miss or cross-session draft");
    }
    return {first,switches};
  })()`);
  console.log("300 MiB Chrome click to usable + frame (ms)",timings);
  await run(`window.byId=id=>document.getElementById(id);
    const colors = ["neon", "hydrogen", "claude"].map(name => {
      const card=[...document.querySelectorAll('.sess-card')].find(c=>c.innerText.includes("試用 "+name));
      return getComputedStyle(card.querySelector('.sess-dot')).backgroundColor;
    });
    if(new Set(colors).size!==3) throw Error("model colors");
    byId("privacyBtn").click();
    if(byId("wsPane").offsetWidth || byId("chatCwdBtn").textContent || getComputedStyle(byId("chatCwdBtn")).fontSize!=="0px" ||
      document.querySelector(".ws-group-head").title || byId("quotaAccount").textContent!=="••••••••") throw Error("privacy");
    byId("quotaMaskBtn").click();
    byId("screenBtn").click();
    if(!byId("privacyScreen").open) throw Error("privacy screen");
    byId("privacyScreen").querySelector("button").click();
    byId("accountBtn").click();
    if(document.querySelectorAll('dialog[open] [data-action]').length!==3) throw Error('account actions');
    document.querySelector('dialog.day-dialog[open] header button').click();
    if(document.querySelector("dialog[open]")) throw Error("account dialog still open");
    byId("emojiBtn").click();
    const heart=[...document.querySelectorAll("#epGrid button")].find(b=>b.textContent==="❤️");
    heart.click(); heart.click();
    if(!byId("promptInput").textContent.includes("❤️❤️") || !heart.isConnected || !document.querySelector(".emoji-menu:popover-open")) throw Error("multi pick");
    byId("epAdd").value="🐉👩‍💻👍🏽🐉";
    byId("epAdd").dispatchEvent(new Event("input"));
    if([...byId("epGrid").children].slice(0,3).map(b=>b.textContent).join("")!=="🐉👩‍💻👍🏽") throw Error("graphemes");
    byId("epClose").click();
    if(!byId("promptInput").textContent.includes("❤")) throw Error("emoji");
    byId("promptInput").replaceChildren();
    window.beforeBtwFetch=window.fetch;
    window.verifyCalls=[];
    window.fetch=async(url,init)=>{
      if(String(url).endsWith("/api/btw/explain"))
        return Response.json({...await (await beforeBtwFetch(url,init)).json(),needsVerify:true,searchHints:["example"]});
      if(String(url).endsWith("/api/btw/verify")){
        verifyCalls.push(JSON.parse(init.body));
        return Response.json({ok:true,verification:"fixture"});
      }
      return beforeBtwFetch(url,init);
    };
    byId("btwBtn").click();
    document.querySelector(".explain-panel textarea").value="hello";
    document.querySelector(".explain-panel footer button:last-child").click()`);
  await until("document.querySelector('.explain-panel .md-body').textContent.includes('解惑測試 hello')");
  await run(`{const verify=document.querySelector(".btw-verify-btn");
    if(verifyCalls.length || !verify.textContent.includes("建議")) throw Error("automatic web query");
    const oldConfirm=window.confirm;
    window.confirm=()=>false;
    verify.click();
    if(verifyCalls.length)throw Error("cancelled web query");
    window.confirm=msg=>msg.includes("example");
    verify.click();
    window.confirm=oldConfirm;
    if(verifyCalls.length!==1 || verifyCalls[0].webConfirmed!==true)throw Error("missing approval");
    window.fetch=beforeBtwFetch;}
    document.querySelector(".explain-panel header button").click();
    window.prompt=()=> "hello.md";
    byId("wsFileList").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
    document.querySelector(".file-menu button").click()`);
  await until("byId('wsEditorName').textContent==='hello.md' && byId('wsEditorArea').offsetHeight>0");
  await run(`byId('wsEditorArea').value="sample";
    byId('wsSaveBtn').click()`);
  await until("byId('wsEditorStatus').textContent.includes('已儲存')");
  await run(`byId('wsEditorCloseBtn').click(); window.prompt=()=>"folder";
    byId("wsFileList").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
    document.querySelectorAll(".file-menu button")[1].click()`);
  await until("byId('wsFileList').textContent.includes('folder')");
  await run(`const row=[...document.querySelectorAll('.file-row')].find(x=>x.innerText.includes("hello.md"));
    row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
    document.querySelectorAll(".file-menu button")[1].click()`);
  await until("byId('wsEditorArea').offsetHeight && byId('wsEditorArea').value==='sample'");
  await run(`byId("wsCloseBtn").click();
    document.querySelector("[data-filter=strata]").click();
    if(document.querySelectorAll(".sess-card").length!==1) throw Error("engine filter");
    selectChat('測試 strata')`);
  await until("byId('localSettings').offsetWidth && !byId('sendBtn').disabled");
  await until("byId('localModel').options.length===3");
  await run(`window.changeSetting=(id,v)=>{const el=byId(id); el.value=v; el.dispatchEvent(new Event("change"));};
    if([...byId("localEffort").options].map(o=>o.value).join(",")!=="default,off,low,medium,high,xhigh") throw Error("six levels");
    changeSetting("localEffort","high");
    if(byId("localEffort").value!=="high" || !byId("localEffort").title.includes("chat_template_kwargs")) throw Error("effort hint");
    changeSetting("localEffort","medium");
    changeSetting("localModel","demo-vision");
    changeSetting("localRules","skip");
    byId("localSettings").click();
    const form=document.querySelector("dialog[open] form");
    form.elements.temperature.value="0";
    form.elements.top_p.value="0.75";
    form.elements.max_tokens.value="4000";
    form.requestSubmit();
    if(document.querySelector("dialog[open]")) throw Error("settings form still open");
    if(JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith("agy.local.")))).temperature!==0) throw Error("settings not stored");
    if(byId("accountBtn").offsetWidth || !byId("accountBtn").hidden) throw Error("local account button");
    byId("localSettings").click();
    if(document.querySelector("dialog[open] [name=temperature]").value!=="0") throw Error("temperature lost");
    document.querySelector("dialog[open]").close();
    byId("engineTabs").firstElementChild.click();
    byId("askLocal").click();
    if(!document.querySelector(".explain-panel").offsetHeight) throw Error("scratchpad");
    document.querySelector(".explain-panel header button").click();
    byId("privacyBtn").click();
    byId("localSettings").click()`);
  if(await run("document.querySelectorAll('dialog[open]').length")!==1) throw Error("unexpected dialogs");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-local.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.querySelector('dialog[open]').close(); byId('promptInput').replaceChildren()");
  await send("測試本地設定","sendBtn");
  await until("byId('messages').textContent.includes('已收到這次的本地設定')");
  await run(`changeSetting("localModel",""); changeSetting("localRules","auto");`);
  for(const width of [1280,1920]) {
    await call("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:false});
    await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    if(!await run("['localModel','localEffort','localRules','controlStrip'].every(id=>byId(id).getBoundingClientRect().right<=innerWidth && byId(id).offsetWidth)")) throw Error("local toolbar overflow");
    if(!await run(`[...document.querySelectorAll('.tb-right button,#localSettings')].filter(b=>b.offsetWidth).every((b,i,all)=>{
      const r=b.getBoundingClientRect();
      return b.scrollWidth<=b.clientWidth+1 && r.right<=innerWidth && all.slice(i+1).every(a=>{
        const t=a.getBoundingClientRect();
        return r.right<=t.left || t.right<=r.left || r.bottom<=t.top || t.bottom<=r.top;
      });
    })`)) throw Error("overlapping or clipped header");
    if(screenshot && width===1920) writeFileSync(screenshot.replace(/\.png$/, "-toolbar.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await run("byId('privacyBtn').click(); document.querySelector('[data-filter=agy]').click(); selectChat('試用 neon')");
  await until("document.body.innerText.includes('先確認排隊中的訊息') && !document.querySelector('dialog[open]')");
  await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
  if(screenshot) {
    await run("document.querySelectorAll('button,span,div,code').forEach(el=>{ if(!el.children.length && /AppData|Users/i.test(el.textContent)) el.textContent='E:/test/workspaces/session_123';})");
    writeFileSync(screenshot.replace(/\.png$/, "-models.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await until("byId('quotaDetails')?.innerText.includes('91.6%') && byId('accountBtn').offsetWidth");
  for(const [width,height] of [[375,812],[1280,740],[1920,900]]) {
    await call("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    if (width === 375) {
      // Let the responsive breakpoint's change handler reset the drawer before clicking.
      await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
      await run("byId('mobileChats').click()");
    }
    if(width===1280) await run("document.documentElement.style.setProperty('--sb-w','210px')");
    await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    const box=await run(`(()=>{
      const c=byId("quotaCard"), b=c.querySelector("[data-usage=agy]");
      c.scrollTop=c.scrollHeight;
      return [c.clientWidth,c.scrollWidth,b.getBoundingClientRect().bottom,innerHeight,c.querySelector(".quota-head").scrollWidth];
    })()`);
    if(!box[0] || box[1]>box[0]+1 || box[2]>box[3] || box[4]>box[0])
      throw Error("quota clipped "+JSON.stringify(box));
    if(width===375) await run("byId('dismissChats').click()");
    if(width===1280) await run("document.documentElement.style.removeProperty('--sb-w')");
  }
  await run(`(()=>{
    const summary=byId('quotaSummary').innerText, card=byId('quotaCard');
    if(!summary.includes("6% / 100%") || !summary.includes("92% / 100%") ||
      !byId("quotaDetails").innerText.includes("6.2%") ||
      card.scrollWidth>card.clientWidth+1 || card.scrollHeight>card.clientHeight+1)
      throw Error("quota layout "+JSON.stringify([summary,card.clientHeight,card.scrollHeight]));
    byId("quotaToggle").click();
    if(!byId("quotaDetails").hidden || !byId("quotaSummary").offsetHeight) throw Error("fold summary");
    byId("quotaRefreshBtn").click();
  })()`);
  await until("performance.getEntriesByType('resource').some(e=>e.name.endsWith('/api/quota/agy?force=1'))");
  await run(`if(!byId('quotaDetails').hidden) throw Error('quota fold lost');
    byId("quotaToggle").click();document.querySelector('[data-usage=agy]').click()`);
  // Fixed historical fixtures can fall outside the rolling seven-day window.
  await until("document.querySelector('.ins-controls select')");
  await run("(()=>{const days=document.querySelector('.ins-controls select');days.value='0';days.onchange();})()");
  await until("document.querySelector('.ins-cards')?.innerText.includes('587,400')");
  await run("document.querySelector('.insights').close()");
  console.log("PASS AGY quota pools / forced refresh / fold / native usage");
  await run('window.agyMode=()=>document.querySelector("select[data-agy-mode]")');
  await until("agyMode()?.value==='edits'");
  await run('window.confirm=()=>false; agyMode().value="__agy_full";agyMode().dispatchEvent(new Event("change"))');
  if (!await run("agyMode().value==='edits' && agyMode().options.length===5")) throw Error("AGY consent");
  await run('window.confirm=()=>true; agyMode().value="__agy_full_saved";agyMode().dispatchEvent(new Event("change"))');
  await until("agyMode()?.dataset.access==='full_saved' && !agyMode().disabled");
  if(screenshot) {
    const clip = await run("(()=>{const r=agyMode().getBoundingClientRect();return {x:r.left-10,y:r.top-8,width:r.width+20,height:r.height+16,scale:2}})()");
    writeFileSync(screenshot.replace(/\.png$/, "-agy-mode.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png",clip})).data,"base64"));
  }
  await run("selectChat('試用 hydrogen')");
  await until("byId('chatTitle').innerText.includes('hydrogen') && agyMode()?.value==='ask'");
  await run("selectChat('試用 neon')");
  await until("agyMode()?.value==='__agy_full_saved'");
  await run('agyMode().value="edits";agyMode().dispatchEvent(new Event("change"))');
  await until("agyMode()?.value==='edits' && !agyMode().disabled && !agyMode().dataset.access");
  console.log("PASS AGY Mode / cancel / remember / isolate / return to native");

  await until("byId('pinTopBtn').innerText.includes('1')");
  await run("byId('pinTopBtn').click()");
  await until("document.body.innerText.includes('測試匯入')");
  await run("byId('pinTopBtn').click()");
  await run("import('/web/js/settings_hub.js').then(m=>m.openSettingsModal())");
  await until("byId('phonePair')");
  await call("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:false});
  await until("document.querySelectorAll('.cap-pill').length===5");
  await run("const settingsBody=byId('setCapBadges').closest('.modal-body')");
  await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
  const settingsBounds = await run('(()=>{const b=settingsBody.getBoundingClientRect(), m=byId("mCloseFoot").getBoundingClientRect(), p=byId("setCapBadges").lastElementChild.getBoundingClientRect();return [b.bottom,p.bottom,m.bottom,settingsBody.clientWidth,settingsBody.scrollWidth]})()');
  const [bodyBottom,pillBottom,footerBottom,width,contentWidth] = settingsBounds;
  if(pillBottom>bodyBottom+1 || footerBottom>844 || contentWidth>width+1)
    throw Error("settings clipped "+JSON.stringify(settingsBounds));
  console.log("PASS settings at 390px", settingsBounds);
  await run(`(async()=>{
    const api = await import("/web/js/api.js");
    const token = document.querySelector('meta[name="agy-csrf"]');
    const original = token.content;
    token.content = "stale";
    try {
      await api.apiPost("/api/briefings",{action:"list"});
      throw Error("unexpected automatic replay");
    } catch (err) {
      if (err.status !== 403 || token.content !== original) throw err;
    }
    if (!(await api.apiPost("/api/briefings",{action:"list"})).ok) throw Error("CSRF recovery failed");
    if (byId("localUrls").options.length !== 4) throw Error("missing presets");
  })()`);
  console.log("PASS CSRF recovery without replay / local presets");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-settings390.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await call("Emulation.setDeviceMetricsOverride",{width:1920,height:900,deviceScaleFactor:1,mobile:false});
  await run("byId('phonePair').click()");
  await until("document.querySelector('dialog[open] [role=status]')?.textContent.includes('入口已關閉')");
  if(screenshot) {
    await run("document.querySelector('dialog[open] select').options[0] && (document.querySelector('dialog[open] select').options[0].text='192.168.0.20')");
    writeFileSync(screenshot.replace(/\.png$/, "-phone.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await run("document.querySelector('dialog[open]').close();byId('mClose').click()");
  await run("byId('analyticsBtn').click()");
  await until("document.querySelectorAll('.ins-heat i').length===168");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-ledger.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("(()=>{const days=document.querySelector('.ins-controls select');days.value='0';days.onchange();const engine=document.querySelectorAll('.ins-controls select')[1];engine.value='agy';engine.onchange();})()");
  await until("document.querySelector('.ins-cards')?.innerText.includes('模型回覆') && document.querySelector('.ins-cards').innerText.includes('587,400')");
  for (const type of ["keyDown","keyUp"]) {
    await call("Input.dispatchKeyEvent", {type, key:"Escape", code:"Escape", windowsVirtualKeyCode:27});
  }
  await until("!document.querySelector('dialog.insights')");
  console.log("PASS analytics Escape");
  await run("document.querySelector('[data-panel=context]').click()");
  await until("document.querySelector('.monitor[data-kind=context]')?.innerText.includes('1,048,576')");
  if (!await run("document.querySelector('[data-panel=context]').innerText.includes('512K (23.0%)') && document.querySelectorAll('.ctx-part').length>=5 && byId('fileInput').closest('label').textContent.includes('📎 選檔案 / 圖片')")) throw Error('AGY gauge or file button');
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-agygauge.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  if(!await run("document.querySelector('.xray-open-btn').getBoundingClientRect().bottom<=byId('monitors').getBoundingClientRect().bottom")) throw Error("AGY panel clipped");
  await run("document.querySelector('.ctx-detail summary').click()");
  await until("document.querySelector('.ctx-detail').innerText.includes('117,800')");
  await run("document.querySelector('.xray-open-btn').click()");
  await until("document.querySelector('.inspect .ins-cards')");
  await run("document.querySelectorAll('.inspect .ins-controls button')[2].click()");
  await until("document.querySelector('.inspect input')");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-inspect.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.querySelectorAll('.inspect .ins-controls button')[1].click();document.querySelectorAll('.inspect .ins-controls button')[3].click();document.querySelector('.inspect').close()");
  await run(`if(byId('adviceBtn')||document.querySelectorAll('[data-panel=cache]').length!==1 ||
       !document.querySelector('[data-panel=cache] #cacheTtlChip') || !document.querySelector('[data-panel=cache]').innerText.includes('%'))
       throw Error('split controls');
    document.querySelector('[data-panel=cache]').click()`);
  const xy=await run("(()=>{const r=byId('compactBtn').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",...xy});
  await until("document.querySelector('.monitor[data-kind=advice]') && document.querySelector('.monitor[data-kind=cache]')");
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",x:2,y:2});
  await until("!document.querySelector('.monitor[data-kind=advice]') && document.querySelector('.monitor[data-kind=cache]')");
  await run("document.querySelector('[data-panel=cache]').click()");
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",...xy});
  await until("document.querySelector('.monitor[data-kind=advice]')");
  if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-advice.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",x:2,y:2});
  await until("byId('monitors').hidden");
  await run("byId('overview').click()");
  await until("byId('monitors').innerText.includes('近 7 天用量') && byId('monitors').innerText.includes('輪有輸入統計')");
  await until("document.querySelectorAll('.monitor').length===4 && document.querySelector('.monitor-buttons')");
  await run(`if(!byId('monitors').innerText.includes('117,800') || !byId('monitors').innerText.includes('高命中')) throw Error('measurements');
    document.querySelector('.monitor-buttons button:nth-of-type(2)').click()`);
  await until("byId('activityBtn').textContent.includes('/2')");
  for(const width of [1920, 1280]) {
    await call("Emulation.setDeviceMetricsOverride",{width,height:960,deviceScaleFactor:1,mobile:false});
    await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    if(!await run("Array.from(document.querySelectorAll('.monitor')).every(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth)")) throw Error('card overflow');
    if(!await run(`[...document.querySelectorAll('.monitor')].every((a,i,all)=>{
      const r=a.getBoundingClientRect();
      return all.slice(i+1).every(b=>{
        const t=b.getBoundingClientRect();
        return r.right<=t.left || t.right<=r.left || r.bottom<=t.top || t.bottom<=r.top;
      });
    })`)) throw Error('monitor overlap');
    if(screenshot && width===1920) writeFileSync(screenshot.replace(/\.png$/, "-monitors.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await run(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
    if(!byId('monitors').hidden) throw Error('dismiss');
    document.querySelector('[data-panel=context]').click();
    if(document.querySelectorAll('.monitor').length!==1) throw Error('single panel');
    selectChat('試用 hydrogen')`);
  await until("byId('monitors').hidden && byId('chatTitle').textContent.includes('hydrogen')");
  await run(`selectChat('試用 claude')`);
  await until("byId('statsBar').textContent.includes('原 118K') && document.querySelector('.msg.system') && document.querySelector('.mm-divider')");
  await run("document.querySelector('.mm-divider').previousElementSibling.focus()");
  await until("document.querySelector('.mm-tip-q')?.textContent==='/compact' && document.querySelector('.mm-tip-num').textContent.includes('#2 ')");
  await run("document.querySelector('.mm-divider').focus()");
  await until("document.querySelector('.mm-tip-q')?.textContent.includes('上下文已壓縮') && !document.querySelector('.mm-tip-a') && document.querySelector('.mm-tip-num').textContent==='#3'");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-agyticks.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.querySelector('.mm-divider').click()");
  await run(`(async()=>{
    const {state,bus,contextGauge}=await import('/web/js/api.js');
    const s=state.activeSession;
    const sample={model:"gemini-4-neon-high",ctxUsed:98851,ctxMax:1048576};
    if(contextGauge(sample,"agy").pct.toFixed(1)!=="19.3" || contextGauge(sample,"codex").limit!==1048576 ||
      contextGauge({...sample,ctxMax:100000},"agy").limit!==100000) throw Error("window source");
    bus.emit("delivery:events",{s,initial:true,events:[
      {type:"start",text:"/compact",id:"test-replay"},{type:"finish",status:"done"}
    ]});
    if(document.querySelectorAll(".mm-divider").length!==1 || !document.querySelector(".mm-divider").getAttribute("aria-label").includes("上下文已壓縮"))
      throw Error("checkpoint lost on replay");
  })()`);
  console.log("PASS AGY context gauge / compact divider / replay / attachment label");
  await run("selectChat('試用 hydrogen')");
  await until("byId('statsBar').textContent.includes('壓縮待確認') && !document.querySelector('.ctx-meter')");
  await run("document.querySelector('#engineTabs button').click();selectChat('另一個工作區')");
  await until("document.querySelector('select[data-access]')?.value==='ask' && !document.querySelector('select[data-access]').disabled");
  await run(`window.confirm=()=>false;
    const access=document.querySelector("select[data-access]");
    access.value="full";access.dispatchEvent(new Event("change"));
    if(access.value!=="ask") throw Error("full access consent");
    if(!access.innerText.includes("全部放行")) throw Error("missing full access")`);
  await run(`(async()=>{
    const {state,bus,sessKey}=await import('/web/js/api.js');
    const s=state.activeSession, key=sessKey(s);
    const select=document.querySelector("select[data-access]");
    select.value="full_saved";
    if(select.value!=="full_saved") throw Error("missing persistent access");
    select.dispatchEvent(new Event("change"));
    if(select.value!=="ask") throw Error("remember consent");
    const cfg=state.configMap.get(key);
    const option=cfg.find(o=>o.id==="access");
    for(const [current,old] of [["full_saved","ask"],["full","ask"],["ask","full_saved"]]){
      state.configMap.set(key,[{...option,currentValue:current}]);
      bus.emit("delivery:events",{s,initial:true,events:[{type:"meta",configOptions:[{...option,currentValue:old}]}]});
      if(document.querySelector("select[data-access]").value!==current) throw Error("replay changed access");
    }
    state.configMap.set(key,cfg);
  })()`);
  console.log("PASS saved permission consent and stale metadata replay");
  await run(`(async()=>{
    const {state,bus,sessKey}=await import('/web/js/api.js');
    const s=state.activeSession, key=sessKey(s), cfg=state.configMap.get(key);
    const model=currentValue=>({id:"model",currentValue,options:[{value:currentValue}]});
    const emit=ev=>bus.emit("delivery:events",{s,events:[ev]});
    const author=()=>byId("messages").lastElementChild.querySelector(".msg-author").textContent;
    state.configMap.set(key,[model("selected-model")]);
    emit({type:"start",id:"live-model",text:"model test"});
    if(author()!=="selected-model") throw Error("live model");
    emit({type:"meta",configOptions:[model("reported-model")]});
    if(author()!=="reported-model") throw Error("reported model");
    emit({type:"done",stopReason:"end_turn"});
    state.configMap.set(key,cfg);
  })()`);
  console.log("PASS live model selection and metadata");
  await run("selectChat('測試 strata')");
  await until("document.getElementById('localEffort')?.value==='medium'");
  await run("document.querySelector('#promptInput').textContent='保留跨重整草稿';window.beforeLocalReload=true");
  await call("Page.reload",{ignoreCache:true});
  await until("!window.beforeLocalReload && document.getElementById('localEffort')?.value==='medium' && document.getElementById('localModel').options.length===3");
  await until("document.querySelector('#promptInput').textContent==='保留跨重整草稿'");
  await run("document.querySelector('#promptInput').replaceChildren()");
  console.log("PASS plain draft after reload");
  await run(`[...document.querySelectorAll(".sess-card")].find(c=>c.innerText.includes("收件與插話測試")).click()`);
  await until("window.AgyV2.state.activeSession.id==='test' && !document.querySelector('#sendBtn').disabled");
  await run(`(async()=>{
    const ed=window.ed=document.querySelector("#promptInput");
    ed.textContent="停止測試";
    const dt=new DataTransfer();
    const img=document.querySelector(".msg.assistant img");
    dt.items.add(new File([await (await fetch(img.src)).blob()],"draft.png",{type:"image/png"}));
    ed.dispatchEvent(new DragEvent("drop",{dataTransfer:dt}));
  })()`);
  await until("ed.querySelector('img')?.naturalWidth===64 && !document.querySelector('#sendBtn').disabled");
  await run("document.querySelector('#sendBtn').click()");
  await until("!ed.textContent && !document.querySelector('#stopBtn').classList.contains('hidden')");
  await run("document.querySelector('#stopBtn').click()");
  await until("ed.textContent.includes('停止測試') && ed.querySelector('img')?.naturalWidth===64");
  await run(`window.confirm=()=>true;
    [...document.querySelectorAll("#queueBanner button")].find(b=>b.textContent==="移除備份").click()`);
  await until("!document.querySelector('#queueBanner').textContent.includes('撤回稿')");
  if(!await run("ed.textContent.includes('停止測試') && !!ed.querySelector('img')")) throw Error("discard removed editor");
  await send("停止測試二","sendBtn");
  await until("!document.querySelector('#queueBtn').classList.contains('hidden')");
  await send("原稿","queueBtn");
  await until("document.querySelector('#queueBanner').textContent.includes('撤回編輯')");
  await run(`ed.textContent="新草稿";[...document.querySelectorAll("#queueBanner button")].find(b=>b.textContent==="撤回編輯").click()`);
  await until("document.querySelector('#queueBanner').textContent.includes('取回編輯')");
  if(!await run("ed.textContent==='新草稿'")) throw Error("overwrote unsent edits");
  await run("document.querySelector('#stopBtn').click()");
  await until("document.querySelector('#queueBanner').textContent.includes('已撤回 2 則')");
  await run(`window.oldHome=AgyV2.state.activeSession.cwd;
    document.querySelector('.sess-card.active .sess-menu-btn').click();
    [...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes("關聯專案")).click();
    document.querySelector("#mWsSelect").value="";
    document.querySelector('#mGo').click()`);
  await until("document.querySelector('.sess-card.active').closest('.ws-group').querySelector('.ws-group-name').innerText==='獨立對話'");
  if(!await run("AgyV2.state.activeSession.cwd===window.oldHome && ed.textContent==='新草稿'")) throw Error("relink changed home or draft");
  await run(`window.prompt=()=>"取消";
    window.eraseHome=()=>{
      document.querySelector('.sess-card.active .sess-menu-btn').click();
      [...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes('刪除專屬工作區')).click();
    };
    eraseHome();
    if(!AgyV2.state.activeSession || ed.textContent!=="新草稿") throw Error("cancel lost draft");
    window.prompt=()=>"刪除"; eraseHome();`);
  await until("!AgyV2.state.activeSession && !ed.textContent && !document.getElementById('messages').childElementCount");
  await call("Page.reload",{ignoreCache:true});
  await until("[...document.querySelectorAll('.sess-card')].some(el=>el.innerText.includes('另一個工作區'))");
  await run(`[...document.querySelectorAll('.sess-card')].find(c=>c.innerText.includes("另一個工作區")).click()`);
  await until("document.querySelector('#compactBtn + #pinTopBtn b')?.textContent==='1'");
  await run("document.querySelector('#pinTopBtn').click()");
  await until("document.querySelector('.pin-pictures') && document.querySelectorAll('#messages article').length===38");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-list.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run(`window.mainArea=document.querySelector('#messages');window.at=mainArea.scrollTop;
    document.querySelector('.pin-pictures').click()`);
  await until("document.querySelector('.pin-view img')?.naturalWidth===64");
  await run("document.querySelector('.pin-view nav button').click()");
  await until("document.querySelector('.pin-view .focus p')?.textContent==='回答 0'");
  await run(`document.querySelectorAll('button,span,div,input').forEach(el=>{
      if(el.children.length===0 && /AppData|Users/.test(el.textContent)) el.textContent="E:/test/workspaces/session_123";
      if(el.tagName==="INPUT" && /AppData|Users/.test(el.value)) el.value="E:/test/workspaces/session_123";
    });`);
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-pin.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.querySelector('.pin-view header button').click()");
  await until("!document.querySelector('.pin-view')");
  if(!await run("mainArea.querySelectorAll('article').length===38 && Math.abs(at-mainArea.scrollTop)<2")) throw Error("pin moved main view");
  await run("document.querySelector('#pinTopBtn').click();document.querySelector('.pin-cap-jump').click()");
  await until("mainArea.querySelector('.pin-history-page .pin-flash img')?.naturalWidth===64 && !document.querySelector('.pin-view')");
  if(!await run("mainArea.querySelector('.pin-flash').innerText.includes('回答 0') && mainArea.querySelector('.pin-flash').getBoundingClientRect().bottom>mainArea.getBoundingClientRect().top")) throw Error("missed pinned row");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-jump.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("mainArea.querySelector('.pin-return').click()");
  await until("mainArea.querySelectorAll('article').length===38 && Math.abs(at-mainArea.scrollTop)<2");
  await run("document.querySelector('#pinTopBtn').click();document.querySelector('.pin-context').click()");
  await until("document.querySelector('.pin-view .focus img')?.naturalWidth===64");
  await until("document.querySelector('.pin-view .focus p')?.textContent==='回答 0'");
  console.log("PASS jump + return + independent preview");
  await run(`document.querySelector('.pin-view header button').click();
    document.querySelector('#privacyBtn[aria-pressed="false"]')?.click();
    document.querySelectorAll('button,span,div,input').forEach(el=>{
      if(el.children.length===0 && /AppData|Users/.test(el.textContent)) el.textContent='E:/test/workspaces/session_123';
      if(el.tagName==="INPUT" && /AppData|Users/.test(el.value)) el.value="E:/test/workspaces/session_123";
    });`);
  for (const width of [375,780]) {
    await call("Emulation.setDeviceMetricsOverride",{width,height:812,deviceScaleFactor:1,mobile:true});
    await run("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
    await until("document.getElementById('mobileChats').offsetWidth>0 && !document.getElementById('controlStrip').offsetWidth");
    await run("document.getElementById('mobileChats').click()");
    await until("document.getElementById('sidebar').offsetWidth>0");
    await run("document.getElementById('dismissChats').click();document.getElementById('mobileTools').click()");
    await until("document.getElementById('controlStrip').offsetWidth>0 && !document.getElementById('sidebar').offsetWidth");
    await run("document.getElementById('mobileTools').click()");
    if(!await run("mainArea.clientWidth>=innerWidth-2 && mainArea.scrollWidth<=mainArea.clientWidth+1 && !document.getElementById('viewHost').inert")) throw Error("mobile overflow");
    await run("mainArea.scrollTop=mainArea.scrollHeight");
    await until("document.querySelector('.pin-list-panel').classList.contains('hidden')");
    if(screenshot && width===375) writeFileSync(screenshot.replace(/\.png$/, "-mobile.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await call("Emulation.setDeviceMetricsOverride",{width:1280,height:960,deviceScaleFactor:1,mobile:false});
  await until("!document.getElementById('mobileChats').offsetWidth && document.getElementById('sidebar').offsetWidth>0");
  await until(`['#bgTasksOrb'].every(q=>document.querySelector(q).getBoundingClientRect().top>=document.querySelector('.topbar').getBoundingClientRect().bottom)`);
  console.log("PASS mobile controls, drawer and desktop resize");
  await run(`(async()=>{
    const {state,sessKey} = await import('/web/js/api.js');
    const {renderMessages} = await import('/web/js/chat.js');
    const key=sessKey(state.activeSession);
    const reply={role:"assistant",model:"gpt-6.3-astra",nativeTurnId:"demo",ts:"20:46"};
    state.messagesMap.set(key,[
      {role:"user",text:"幫我檢查新版的歷史回放。"},
      {...reply,text:"我會先核對原始時間，再測試長對話裡的釘選位置。",tools:[
        {title:"讀取時間",status:"returned",rawInput:"時間紀錄",_t0:1000,_tEnd:2000},
        {title:"比對釘選",status:"returned",rawInput:"測試對話",_t0:2000,_tEnd:4800}]},
      {role:"system",text:"上下文已壓縮",ts:"20:48"},
      {...reply,text:"位置正確，重新載入後也能回到原訊息。",turnStats:{totalMs:7000,buckets:{tool:3800,output:3200}}}
    ]);
    renderMessages();
    renderMessages();
  })()`);
  await until("document.querySelector('.turn-continues .tool-tab-pill.active')");
  if(!await run(`(()=>{
    const a=document.querySelector('.turn-continues'), b=a.nextElementSibling, c=b.nextElementSibling;
    return !a.querySelector(".msg-actions") && !c.querySelector(".msg-actions") && c.querySelector(".msg-hover-bar") && a.querySelectorAll('.turn-dur-pill').length===1 && c.querySelector('.turn-bottom-stats') &&
      getComputedStyle(a.querySelector('.msg-bubble')).borderTopWidth==='0px' &&
      a.getBoundingClientRect().bottom===b.getBoundingClientRect().top &&
      b.getBoundingClientRect().bottom===c.getBoundingClientRect().top;
  })()`)) throw Error("turn frame");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-frame.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run(`(async()=>{
    const {state,sessKey,bus}=await import('/web/js/api.js');
    const {attachReactions}=await import('/web/js/emojis.js');
    const s=state.activeSession,key=sessKey(s);
    const react=document.querySelector('#messages [data-act=react]');
    react.click();
    document.querySelector('.react-picker button').click();
    const p={text:'test'};
    attachReactions(key,p);
    if(!p.reactionBlock?.includes('❤️') || !document.getElementById('epPending').children.length) throw Error('missing pending');
    const other={text:'other'};
    attachReactions('agy:different',other);
    if(other.reactionBlock) throw Error('cross session');
    document.getElementById('epPending').querySelector('button').click();
    if(document.getElementById('epPending').children.length) throw Error('cancel pending');
    react.click();
    document.querySelector('.react-picker button').click();
    bus.emit("delivery:accepted",{s,payload:p});
    if(!document.getElementById('epPending').children.length) throw Error('lost new reaction');
    const q={text:'test'};
    attachReactions(key,q);
    bus.emit("delivery:accepted",{s,payload:q});
    if(document.getElementById('epPending').children.length) throw Error('pending acceptance');
    bus.emit("composer:quote",{text:"example"});
    const note=document.getElementById('promptInput').querySelector('.iqc-note-input');
    note.value='AB';note.focus();note.setSelectionRange(1,1);
    document.getElementById('emojiBtn').click();
    const b=document.getElementById('epGrid').firstElementChild;
    b.click();b.click();
    if(note.value!=='A'+b.textContent.repeat(2)+'B') throw Error('note cursor '+JSON.stringify([note.value,b.textContent,document.activeElement.className,note.isConnected]));
    document.getElementById('epAdd').value='📋❤️🚀👀💡🎉✨🌟🔧🔎😆😢🍀❓🎶🐾😴😍😂👍💎🐈☕✅🔥🛡️📌';
    document.getElementById('epAdd').dispatchEvent(new Event('input'));
  })()`);
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-emoji.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.getElementById('epClose').click();document.getElementById('promptInput').replaceChildren()");
  await run(`(async()=>{
    const {state,sessKey} = await import('/web/js/api.js');
    const {renderMessages} = await import('/web/js/chat.js');
    const plan=(title,status)=>({title:"update_plan",rawInput:JSON.stringify({plan:[{step:title,status}]})});
    state.messagesMap.set(sessKey(state.activeSession),[
      {role:"user",text:"請確認測試進度",ts:"00:43"},
      {role:"assistant",streaming:true,tools:[plan("核對","completed"),plan("測試","pending"),plan("測試","in_progress")]}]);
    renderMessages();
    document.querySelector('#liveSteps').open=true;
    document.querySelector('#stepsTopBtn').click();
  })()`);
  await until("document.querySelectorAll('.steps-top-popover details').length===2 && document.querySelector('#liveSteps').getBoundingClientRect().top>0");
  if(screenshot) writeFileSync(screenshot.replace(/\.png$/, "-steps.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await run("document.querySelectorAll('.steps-top-popover button')[1].click()");
  await until("document.querySelectorAll('.steps-top-popover details').length===1");
  await run("document.querySelector('.stp-group button').click()");
  await until("!document.querySelector('.steps-top-popover')");
  await run(`(async()=>{
    const {sendOrQueue}=await import('/web/js/chat.js');
    const ed=document.getElementById('promptInput'), pending=document.getElementById('epPending');
    document.querySelector('#messages [data-act=react]').click();
    document.querySelector('.react-picker button:nth-child(4)').click();
    ed.textContent='🧩';
    const original=window.fetch, bodies=[];
    window.fetch=async(url,opts)=>{
      if(!String(url).endsWith('/prompt')) return original(url,opts);
      const body=JSON.parse(opts.body);
      bodies.push(body);
      return Response.json({id:body.messageId,status:"accepted"},{status:bodies.length===1?400:200});
    };
    try {
      await sendOrQueue();
      if(!pending.children.length || ed.textContent!=='🧩') throw Error('rejected reaction lost');
      await sendOrQueue();
      if(pending.children.length || ed.textContent || bodies.length!==2 ||
        bodies.some(b=>b.text.split('[☺ 表情反應]').length!==2 || !b.text.includes('🎉') || !b.text.endsWith('🧩') || b.reactionIds))
        throw Error('reaction wire payload');
    } finally { window.fetch=original; }
  })()`);
  await until("JSON.parse(localStorage.getItem('agy.tray.codex'))[0]==='🧩'");
  console.log("PASS emoji tray / quote cursor / reaction cancel, isolation, rejection and retry");
  await call("Emulation.setDeviceMetricsOverride",{width:1540,height:940,deviceScaleFactor:1,mobile:false});
  await run(`(async()=>{
    const {state,sessKey}=await import('/web/js/api.js');
    const {renderMessages}=await import('/web/js/chat.js');
    state.messagesMap.set(sessKey(state.activeSession),[
      {role:"user",text:"第一個問題",ts:"04:01"},{role:"assistant",text:"第一個回答",ts:"04:01"},
      {role:"user",text:"最新的問題",ts:"04:03"},{role:"assistant",text:"最新的回答",ts:"04:03"}
    ]);
    renderMessages();
  })()`);
  const visibleBars="Array.from(document.querySelectorAll('#messages .msg-hover-bar'),e=>getComputedStyle(e).opacity).join('')";
  await until(visibleBars+"==='0011'");
  const blank=await run("(()=>{const el=document.querySelector('#messages .msg.user'),r=el.getBoundingClientRect();if(el.querySelector('.msg-hover-bar').getBoundingClientRect().top<el.querySelector('.msg-bubble').getBoundingClientRect().bottom)throw Error('user toolbar position');return {x:r.left+80,y:r.bottom-40}})()");
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",...blank});
  await until(visibleBars+"==='1011'");
  if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-hover.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await call("Input.dispatchMouseEvent",{type:"mouseMoved",x:2,y:2});
  await until(visibleBars+"==='0011'");
  console.log("PASS compact hover / pinned cache / latest controls / full row hover");
  await run(`(()=>{
    window.byId=id=>document.getElementById(id);
    window.pickForward=i=>{
      document.querySelectorAll('#messages .msg.assistant [data-act=more]')[i].click();
      [...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes('轉發')).click();
    };
    pickForward(0);
    if (!byId("fwdPreview").textContent.includes("第一個問題")) throw Error("missing pair");
    byId("fwdPair").click();
    if (byId("fwdPreview").textContent.includes("第一個問題")) throw Error("pair toggle");
    byId("fwdPair").click();
    byId("fwdSearch").value="not-a-real-target";
    byId("fwdSearch").oninput();
    if(!byId("mGo").disabled) throw Error("missing target");
    byId("fwdSearch").value="neon";
    byId("fwdSearch").oninput();
    if(byId("fwdTarget").value!=="agy:neon") throw Error("target search");
    byId("fwdSearch").value="";
    byId("fwdSearch").oninput();
  })()`);
  for(const [width,height] of [[390,760],[1540,940]]){
    await call("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    if(!await run("(()=>{const d=document.querySelector('.forward-modal'), b=d.querySelector('.modal-body');return d.getBoundingClientRect().bottom<=innerHeight && b.scrollWidth<=b.clientWidth+1})()")) throw Error("forward overflow");
    if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-picker"+width+".png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await run(`(async()=>{
    const {bus}=await import('/web/js/api.js');
    const ed=byId("promptInput");
    ed.textContent="原房私稿";
    bus.emit("composer:quote",{text:"原房引文"});
    byId("fwdNote").value="測試批註";
    byId("fwdCollect").click();
    pickForward(1);
    byId("fwdCollect").click();
    if(byId("shelfItems").children.length!==2) throw Error("missing cards");
  })()`);
  if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-cards.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  const dragCard=async(from,to,fraction=.8)=>{
    const [a,b]=await run(`[${JSON.stringify(from)},${JSON.stringify(to)}].map((selector,i)=>{
      const r=document.querySelector(selector).getBoundingClientRect();
      if(i && ${fraction}===-1) {
        const caret=document.createRange();
        caret.setStart(document.querySelector(selector).firstChild,2);
        caret.collapse(true);
        const point=caret.getBoundingClientRect();
        return {x:point.left,y:point.top+point.height/2};
      }
      return {x:r.left+r.width*(i?${fraction}:.5),y:r.top+r.height*.5};
    })`);
    await call("Input.dispatchMouseEvent",{type:"mouseMoved",...a});
    await call("Input.dispatchMouseEvent",{type:"mousePressed",...a,button:"left",clickCount:1});
    for(let i=1;i<=6;i++) await call("Input.dispatchMouseEvent",{type:"mouseMoved",x:a.x+(b.x-a.x)*i/6,y:a.y+(b.y-a.y)*i/6,buttons:1,button:"left"});
    await call("Input.dispatchMouseEvent",{type:"mouseReleased",...b,button:"left",clickCount:1});
  };
  await call("Emulation.setDeviceMetricsOverride",{width:390,height:800,deviceScaleFactor:1,mobile:true});
  if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-tray390.png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await call("Emulation.setDeviceMetricsOverride",{width:1540,height:940,deviceScaleFactor:1,mobile:false});
  await dragCard("#shelfItems .card-grip","#shelfItems > :last-child");
  await run(`(async()=>{
    const {state,sessKey,bus}=await import('/web/js/api.js');
    const src=state.activeSession, ed=byId("promptInput");
    const target=state.workspaces.flatMap(w=>w.sessions||[]).find(x=>sessKey(x)==="agy:neon");
    if(!byId("shelfItems").lastChild.dataset.quote?.includes("第一個問題")) throw Error("shelf reorder");
    bus.emit("session:select",target);
    if(ed.textContent.includes("原房") || ed.textContent.includes("第一個問題")) throw Error("draft crossed rooms");
    ed.textContent="目標私稿";
    window.forwardSrc=src;
  })()`);
  await until("!window.AgyV2.state.runs.get('agy:neon').loading");
  await dragCard("#shelfItems > :last-child .card-grip","#promptInput",-1);
  await run(`(async()=>{
    const {bus}=await import('/web/js/api.js');
    const {sendOrQueue}=await import('/web/js/chat.js');
    const saved=window.fetch, sent=[];
    window.fetch=async(url,opts)=>{
      if(!String(url).endsWith("/prompt")) return saved(url,opts);
      const b=JSON.parse(opts.body);
      sent.push(b.text);
      return Response.json({id:b.messageId,status:"accepted"});
    };
    try { await sendOrQueue(); } finally {window.fetch=saved;}
    if(sent.length!==1 || !sent[0].includes("測試批註") || !sent[0].includes("第一個回答") || !sent[0].includes("第一個問題") || !sent[0].startsWith("目標") || !sent[0].endsWith("私稿") || /原房|最新的回答/.test(sent[0]) || byId("promptInput").textContent) throw Error("bad forward payload "+sent);
    bus.emit("session:select",window.forwardSrc);
    if(!byId("promptInput").textContent.includes("原房私稿") || !byId("promptInput").textContent.includes("原房引文") || byId("shelfItems").children.length!==1) throw Error("draft not restored");
    byId("shelfItems").querySelector(".iqc-del").click();
    byId("shelfClose").click();
    byId("promptInput").replaceChildren();
  })()`);
  await until("!window.AgyV2.state.runs.get(window.forwardSrc.provider+':'+window.forwardSrc.id).loading");
  console.log("PASS pair preview / search / mobile / two forwards / isolated drafts / drag, remove and send");
  await run(`(async()=>{
    const {bus}=await import('/web/js/api.js');
    const canvas=document.createElement("canvas");
    canvas.width=62; canvas.height=36;
    canvas.getContext("2d").fillRect(0,0,40,20);
    const png=await new Promise(resolve=>canvas.toBlob(resolve));
    bus.emit("composer:addFile",new File([png],"sample.png",{type:"image/png"}));
    bus.emit("composer:addFile",new File(["檔案內容"],"sample.txt",{type:"text/plain"}));
    const dt=new DataTransfer();
    dt.setData("text/plain","長文".repeat(3200));
    byId("promptInput").dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt}));
  })()`);
  await until("document.querySelectorAll('#promptInput .card-grip').length===3");
  await dragCard("#promptInput .paste-card .card-grip","#promptInput .inline-img-chip",.15);
  await run(`(()=>{
    const ed=byId("promptInput");
    if(!ed.firstElementChild.matches(".paste-card")) throw Error("mixed card ordering");
    ed.prepend("這句留在原房");
    byId("shelfStore").click();
    if(byId("shelfItems").children.length!==3 || ed.textContent!=="這句留在原房") throw Error("mixed card transfer");
    ed.replaceChildren();
  })()`);
  await run(`(async()=>{
    const {state,bus,sessKey}=await import('/web/js/api.js');
    const {prepareFiles,appendAttachment}=await import('/web/js/attachments.js');
    const to=state.workspaces.flatMap(w=>w.sessions||[]).find(x=>sessKey(x)==="agy:neon");
    bus.emit("session:select",to);
    const ed=byId("promptInput");
    byId("shelfTake").click();
    if(!await prepareFiles(ed,state.activeSession)) throw Error("new owner");
    const parts=[];
    for(const node of ed.querySelectorAll(".smart-file")) appendAttachment(node,parts,[]);
    if(parts.length!==2 || !parts[0].includes(".agy-attachments/") || !parts[1].includes("檔案內容") || !ed.querySelector("img")) throw Error("attachment lost "+JSON.stringify(parts.map(x=>x.slice(0,70))));
    ed.querySelector(".paste-expand").click();
    if(!ed.textContent.includes("長文".repeat(3200))) throw Error("paste expand after move");
    ed.replaceChildren();
    byId("shelfClose").click();
    bus.emit("session:select",window.forwardSrc);
  })()`);
  await until("!window.AgyV2.state.runs.get(window.forwardSrc.provider+':'+window.forwardSrc.id).loading");
  console.log("PASS reorder mixed cards / image, text file and long paste transfer between providers");
  if (await run("JSON.parse(localStorage.getItem('agy_v2_pins_v1') || '{}')['codex:test']?.length || 0"))
    throw Error("Removed Codex import was restored");
  await run(`(async()=>{
    const {state,sessKey}=await import('/web/js/api.js');
    const {renderMessages}=await import('/web/js/chat.js');
    const key=sessKey(state.activeSession);
    state.messagesMap.set(key,[{role:'user',text:'問題'},{role:'assistant',text:'長文'.repeat(5000)+'END42'}]);
    renderMessages();
    document.querySelector('#messages .msg.assistant [data-act="more"]').click();
    [...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes('轉發')).click();
    const select=document.getElementById('fwdTarget');
    select.value=[...select.options].find(o=>o.value.startsWith('codex:') && o.value!==key).value;
    select.onchange();
    document.getElementById('fwdFile').checked=true;
    await document.getElementById('mGo').onclick();
    if(document.getElementById('mGo')) throw Error('forward: '+window.rejected.at(-1));
  })()`);
  await until("[...document.querySelectorAll('#promptInput .inline-quote-chip')].some(n=>n.dataset.quote.includes('forward_') && n.dataset.quote.endsWith('.md') && !n.dataset.quote.includes('END42'))");
  console.log("PASS file forwarding to target workspace");
  await run("document.getElementById('nav_briefings').click()");
  await until("document.getElementById('brTitle')");
  const brClick=t=>run("[...document.querySelectorAll('.briefings button')].find(b=>b.innerText==="+JSON.stringify(t)+").click()");
  async function snapBrief(name,width,height){
    await call("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:width<500});
    await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    if(!await run("Array.from(document.querySelectorAll('.briefings,.briefings section,.br-pane')).every(e=>e.scrollWidth<=e.clientWidth+1)"))
      throw Error("briefings overflow "+name);
    if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-"+name+".png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }
  await run("document.getElementById('brTitle').value='開發社群早報';document.getElementById('brSources').value='https://example.org/news.atom'");
  await brClick("儲存排程");
  await until("document.querySelector('.briefings .br-item') || document.querySelector('.briefings [role=status]').innerText.includes('失敗')");
  await snapBrief("schedule",1280,900);
  await snapBrief("schedule-phone",390,844);
  await run("document.getElementById('brType').value='note';document.getElementById('brType').onchange();document.getElementById('brKeywords').value='隔離測試提醒'");
  await brClick("試跑並看報告");
  await until("document.querySelector('.briefings pre')?.innerText.includes('隔離測試提醒')");
  await brClick("社群雷達");
  await until("document.getElementById('brType')?.value==='radar'");
  await snapBrief("radar-phone",390,844);
  await brClick("📡 Discord");
  await until("document.querySelector('.briefings pre')?.innerText.includes('隔離測試提醒') && document.querySelector('.briefings .br-pane .br-row small')");
  await snapBrief("discord",1280,900);
  await brClick("工作黑板");
  await until("document.querySelector('.briefings input')");
  await run("document.querySelector('.briefings input').value='確認報告'");
  await brClick("加入");
  await until("document.querySelector('.briefings').innerText.includes('確認報告')");
  await brClick("系統檢查");
  await until("document.querySelector('.briefings pre')?.innerText.includes('受管 CLI')");
  await run("document.querySelector('.briefings').close()");
  console.log("PASS scheduled jobs / note / Discord preview / shared board / checks");
  await call("Emulation.setDeviceMetricsOverride",{width:1280,height:850,deviceScaleFactor:1,mobile:false});
  await run("location.reload();true");
  await until("document.querySelector('.agent-toggle')");
  await run("document.querySelector('.agent-toggle').click()");
  await until("document.querySelector('.child-job')?.textContent.includes('封面插畫')");
  await run("document.querySelector('#privacyBtn[aria-pressed=false]')?.click()");
  await until("document.querySelector('.child-job')?.textContent.includes('帳號已遮') && !document.querySelector('.child-job').title.includes('@')");
  await run("document.querySelector('.child-job').scrollIntoView({block:'center'});document.querySelector('.child-job').click()");
  await until("document.querySelector('#agentReport .failed')?.textContent.includes('HTTP 503')");
  await run("if(/demo@example|child123/.test(document.getElementById('agentReport').textContent)) throw Error('report privacy')");
  const snapLibrary=async name=>{
    await run("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    if(screenshot)writeFileSync(screenshot.replace(/\.png$/, "-"+name+".png"),Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
  };
  await run("document.querySelector('#wsTree').scrollTop=0");
  await snapLibrary("agents");
  await call("Emulation.setDeviceMetricsOverride",{width:390,height:810,deviceScaleFactor:1,mobile:false});
  await snapLibrary("jobs390");
  await call("Emulation.setDeviceMetricsOverride",{width:1280,height:850,deviceScaleFactor:1,mobile:false});
  await run("document.querySelector('#agentReport button').click();document.querySelector('.agent-toggle').closest('.sess-card').click()");
  await until("document.querySelector('#chatTitle').textContent.includes('neon') && document.querySelector('#messages .msg.assistant [data-act=more]')");
  await run("document.querySelector('#skillBtn').click()");
  await until("document.querySelector('.skill-list button')");
  await snapLibrary("skills");
  await run("document.querySelector('.skill-list button').click()");
  await until("document.querySelector('#promptInput').textContent.includes('demo-doc')");
  await run("window.prompt=()=>'研究';document.querySelector('.sess-card.active .sess-menu-btn').click();[...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent==='設定分類').click()");
  await until("document.querySelector('.sess-card.active .session-category')?.textContent==='研究'");
  await run("document.querySelector('.sess-card.active .sess-menu-btn').click();[...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent==='封存對話').click()");
  await until("!document.querySelector('.agent-toggle')");
  await run("window.filterLib=document.querySelector('#libraryFilter');filterLib.value='archive';filterLib.onchange()");
  await until("document.querySelector('.agent-toggle')");
  await run("document.querySelector('.sess-card.active .sess-menu-btn').click();[...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent==='還原對話').click()");
  await until("!document.querySelector('.agent-toggle')");
  await run("filterLib.value='';filterLib.onchange();document.querySelector('#messages .msg.assistant [data-act=more]').click();[...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.includes('釘選訊息')).click()");
  await until("localStorage.getItem('agy_v2_pins_v1')?.includes('saved')");
  await run("localStorage.removeItem('agy_v2_pins_v1');location.reload();true");
  await until("document.querySelector('#pinTopBtn b') && localStorage.getItem('agy_v2_pins_v1')?.includes('saved')");
  await run("document.querySelector('#pinTopBtn').click()");
  await until("document.querySelector('#pinnedCapsule')?.innerText.includes('已存原文')");
  await snapLibrary("diskpin");
  await run("[...document.querySelectorAll('#pinnedCapsule button')].find(b=>b.textContent==='展開全文').click()");
  await until("![...document.querySelectorAll('#pinnedCapsule button')].some(b=>b.textContent==='展開全文') && document.querySelector('#pinnedCapsule p').innerText.includes('確認排隊')");
  await run("document.querySelector('#pinTopBtn').click();window.selRange=document.createRange();selRange.selectNodeContents(document.querySelector('#messages .msg.assistant .msg-bubble'));getSelection().removeAllRanges();getSelection().addRange(selRange);document.dispatchEvent(new Event('mouseup'))");
  await until("document.querySelector('.sel-floating-bar:not(.hidden) [data-act=forward]')");
  await run("document.querySelector('.sel-floating-bar [data-act=forward]').click();document.querySelector('#fwdCollect').click()");
  await until("!document.querySelector('#shelfTarget').disabled");
  await run("document.querySelector('#shelfTarget').click()");
  await until("document.querySelector('.shelf-destination')");
  await snapLibrary("shelf-target");
  await run("document.querySelector('.shelf-destination').click()");
  await until("document.querySelector('#promptInput .inline-quote-chip') && !document.querySelector('#shelfItems .inline-quote-chip')");
  await run('import("/web/js/api.js").then(({bus})=>{const key="agy:removed-demo"; for(const k of ["agy_v2_pins_v1","agy_v2_reactions_v1"]){const data=JSON.parse(localStorage.getItem(k)||"{}"); data[key]=["sample"]; localStorage.setItem(k,JSON.stringify(data));}bus.emit("session:removed",{provider:"agy",id:"removed-demo"});for(const k of ["agy_v2_pins_v1","agy_v2_reactions_v1"]){if(JSON.parse(localStorage.getItem(k))[key]) throw Error("retained "+k);}})');
  console.log("PASS agent timeline / skills / archive restore / disk pin / selection to shelf to other draft");
  if(errors.length) throw Error(errors.join("\n"));
} finally {
  if (ws.readyState === WebSocket.OPEN) {
    const closed = new Promise(resolve => ws.addEventListener("close", resolve, {once:true}));
    await Promise.race([call("Browser.close").catch(()=>{}), closed]);
  }
  ws.close();
}
