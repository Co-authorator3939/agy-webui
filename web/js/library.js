import { $, apiPost, bus, state, sessKey } from "./api.js";

export const desktop = location.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(location.hostname);
const el=(tag,cls,text)=>{
  const e=document.createElement(tag);
  if(cls) e.className=cls;
  if(text!=null) e.textContent=text;
  return e;
};
const button=(title,click)=>{
  const b=el("button","btn sm",title);
  b.type="button";
  b.onclick=click;
  return b;
};
const short=n=>n>=1000?(n/1000).toFixed(1)+"K":String(n);
const tokens=a=>a.fresh+a.cached+a.output;
const time=t=>t && Number.isFinite(Date.parse(t))?new Date(t).toLocaleTimeString("zh-TW",{hour12:false}):"";
const expanded=new Set();
function closeReport(){
  $("agentReport")?.remove();
  document.querySelector(".child-job.chosen")?.classList.remove("chosen");
}
bus.on("session:select",closeReport);
bus.on("bootstrap:reload",closeReport);
bus.on("privacy:changed",closeReport);
document.addEventListener("keydown",e=>{
  if(e.key==="Escape" && !document.querySelector("dialog[open],.modal-backdrop")) closeReport();
});
function fold(title,text,open=false) {
  const box=el("details");
  box.open=open;
  box.append(el("summary","",title),el("pre","",text));
  return box;
}
const display=text=>document.documentElement.classList.contains("private")?String(text??"").replace(/(?:\b[a-z]:[\\/]|\/(?:home|Users)\/)[^\n"'<>]*/gi,"[路徑已遮]").replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi,"[帳號已遮]"):text;
async function report(s,job,btn) {
  closeReport();
  btn.classList.add("chosen");
  if($("shell").classList.contains("chats-open")) $("dismissChats").click();
  const pane=el("section");
  pane.setAttribute("aria-label","子代理工作紀錄");
  pane.id="agentReport";
  const back=button("← 返回對話",()=>{closeReport();btn.focus({preventScroll:true});});
  const head=el("header");
  head.append(back,el("strong","",display(job.title)),button("更新步驟",()=>report(s,job,btn)));
  const body=el("div","agent-body","讀取步驟中…");
  pane.append(head,body);
  $("viewHost").append(pane);
  back.focus({preventScroll:true});
  try {
    const {agents:[a]}=await apiPost("/api/library/agents",{sid:s.id,child:job.id});
    if(!pane.isConnected)return;
    if(!a?.events)throw Error("沒有可讀取的子代理紀錄");
    const ratio=a.fresh+a.cached?(100*a.cached/(a.fresh+a.cached)).toFixed(1)+"%":"—";
    const stats=el("div","agent-stats");
    for(const [name,value] of [["總 Token",short(tokens(a))],["新輸入 / 輸出",short(a.fresh)+" / "+short(a.output)],["快取命中率",ratio],["工具成功 / 錯誤次數",a.okCount+" / "+a.errors],["耗時",a.seconds+" 秒"]]){
      const item=el("div","",name);
      if(name==="快取命中率")item.title="重複使用的輸入 Token 占全部輸入的比例";
      item.append(el("b","",value));
      stats.append(item);
    }
    body.replaceChildren(el("div","agent-caption",[display(s.title),display(a.category),display(a.model),a.status,time(a.first)+" – "+time(a.last)].filter(Boolean).join(" · ")),stats);
    if(a.prompt)body.append(fold("交辦任務",display(a.prompt),a.prompt.length<600));
    const info=el("small","agent-info","子代理 "+(document.documentElement.classList.contains("private")?"••••":a.id)+" · 工具與文字為節錄");
    body.append(info);
    if(a.incomplete)body.append(el("p","","略過無法讀取的紀錄，最多顯示最後 400 筆。"));
    for(const e of a.events){
      const item=el("article",e.failed?"failed":"");
      const planner=e.kind==="PLANNER_RESPONSE";
      const name=planner?display(e.model):e.failed?"工具或執行錯誤":"工具回傳";
      item.append(el("strong","","步驟 "+(e.step??"—")+" · "+name),
        el("small","",time(e.at)+(planner?" · 輸入 "+short(e.fresh)+" / 快取 "+short(e.cached)+" / 輸出 "+short(e.output):"")));
      if(e.thought)item.append(fold("紀錄中的思考摘要",display(e.thought)));
      for(const call of e.calls||[])item.append(el("code","",display(call)));
      if(e.error)item.append(el("pre","",display(e.error)));
      if(e.text)item.append(planner?el("pre","",display(e.text)):fold("查看輸出",display(e.text),e.failed));
      body.append(item);
    }
  }catch(e){body.textContent=e.message;}
}
export function addChildren(s,card,group) {
  if(!desktop || !state.library || !s.childCount || s.provider!=="agy")return;
  const box=el("div","agent-tree");
  group.append(box);
  const toggle=button("",e=>{
    e.stopPropagation();
    if(expanded.has(s.id))expanded.delete(s.id);else expanded.add(s.id);
    render();
  });
  toggle.classList.add("agent-toggle");
  toggle.draggable=false;
  toggle.title="查看這串對話交給其他 AI 的工作紀錄";
  card.querySelector(".sess-row").append(toggle);
  let generation=0;
  async function render(){
    const open=expanded.has(s.id), ticket=++generation;
    box.hidden=!open;
    toggle.setAttribute("aria-expanded",String(open));
    toggle.textContent=(open?"▾ ":"▸ ")+"子代理 "+s.childCount;
    if(!open)return;
    box.textContent="讀取紀錄中…";
    try {
      const {agents}=await apiPost("/api/library/agents",{sid:s.id});
      if(ticket!==generation)return;
      box.textContent=agents.length?"":"目前沒有紀錄";
      for(const a of agents){
        const b=button("",()=>report(s,a,b));
        b.className="child-job";
        b.title=[a.title,a.model,a.category,a.status].filter(Boolean).map(display).join(" · ");
        const model=(a.model||"").replace(/^gemini-/,"").replace(/-tiered.*$/,"");
        b.append(el("strong","",display(a.title)),el("small","",[display(model),display(a.category),(a.count||a.steps||0)+" 步",a.steps?short(tokens(a))+" tok":"",a.status].filter(Boolean).join(" · ")));
        box.append(b);
      }
    } catch(err){box.textContent=err.message;}
  }
  render();
}

function showSkills(){
  const s=state.activeSession;
  const d=el("dialog","library-box");
  const head=el("header");
  const input=el("input","input");
  input.placeholder="搜尋技能、說明或來源";
  const list=el("div","skill-list","掃描中…");
  const reload=async()=>{
    list.textContent="掃描中…";
    try{
      const {skills}=await apiPost("/api/library/skills",{cwd:s?.workspaceError?"":s?.cwd});
      input.oninput=()=>{
        list.replaceChildren();
        for(const x of skills){
          if(![x.name,x.source,x.description].join(" ").toLowerCase().includes(input.value.toLowerCase().trim()))continue;
          const row=el("article");
          const use=button("插入草稿",()=>{
            if(!s || sessKey(state.activeSession)!==sessKey(s))return;
            d.close();
            bus.emit("composer:insertText","請使用 "+x.source+" 技能 "+(s.provider==="codex"?"$":"")+x.name+"，");
            $("promptInput").dispatchEvent(new Event("input",{bubbles:true}));
          });
          use.disabled=!s || s.provider==="strata" || !!s.workspaceError;
          row.append(use,el("strong","",x.name),el("small","",x.source),el("p","",x.description||"沒有提供說明"));
          list.append(row);
        }
        if(!list.childElementCount)list.textContent="找不到相符的 SKILL.md。";
      };
      input.oninput();
    }catch(e){list.textContent=e.message;}
  };
  head.append(el("strong","","Skills 技能清單"),button("重新掃描",reload),button("關閉",()=>d.close()));
  d.append(head,el("p","",!s||s.provider==="strata"?"請切至 AGY 或 Codex 才能插入技能。":"只插入技能名稱，送出後由 CLI 判斷能否使用。請先確認來源可信。"),input,list);
  document.body.append(d);
  d.onclose=()=>d.remove();
  d.showModal();
  input.focus();
  reload();
}
export function libraryFilter(){
  const select=$("libraryFilter"), skills=$("skillBtn");
  const sessions=state.workspaces.flatMap(w=>w.sessions||[]);
  const before=select.value;
  const cats=[...new Set(sessions.map(s=>s.category).filter(Boolean))].sort();
  select.replaceChildren(new Option("一般對話",""), new Option("已封存 · "+sessions.filter(s=>s.archived).length,"archive"),
    new Option("已置頂","pins"),new Option("未分類","none"),...cats.map(c=>new Option(c,"cat:"+c)));
  select.value=before;
  if(select.selectedIndex<0) select.selectedIndex=0;
  skills.hidden=!desktop || !state.library;
  select.parentElement.hidden=!state.library;
  skills.onclick=showSkills;
  const f=select.value;
  return s=>f==="archive"?s.archived:!s.archived && (!f || (f==="pins"?s.pinned:f==="none"?!s.category:f==="cat:"+s.category));
}
