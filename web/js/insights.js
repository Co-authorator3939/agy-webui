import {apiGet, contextGauge, state, sessKey} from "./api.js";

function el(tag,text,cls){
  const n=document.createElement(tag);
  if(text!=null)n.textContent=text;
  if(cls)n.className=cls;
  return n;
}
const num=n=>Number.isFinite(n)?n.toLocaleString("zh-TW"):"—";
function btn(label,fn){
  const b=el("button",label,"btn sm");
  b.onclick=fn;
  return b;
}
function panel(title,drawer=false){
  const d=el("dialog",null,"insights"+(drawer?" inspect":""));
  const top=el("header"), controls=el("div",null,"ins-controls"), body=el("section");
  top.append(el("h2",title),btn("關閉 ×",()=>d.close()));
  d.append(top,controls,body);
  document.body.append(d);
  d.onclose=()=>d.remove();
  d.onclick=e=>{if(e.target===d && e.clientX<d.getBoundingClientRect().left)d.close();};
  d.showModal();
  return {d,top,controls,body};
}
function cards(parent,items){
  const grid=el("div",null,"ins-cards");
  for(const [label,value,detail] of items){
    const c=el("div");
    c.append(el("small",label),el("strong",value),el("small",detail));
    grid.append(c);
  }
  parent.append(grid);
}
function select(values,fn){
  const s=el("select");
  for(const [key,label] of values)s.add(new Option(label,key));
  s.onchange=fn;
  return s;
}
function block(title){
  const box=el("div",null,"ins-block");
  box.append(el("h3",title));
  return box;
}
function series(box,label,value,max,detail){
  const row=el("div",null,"ins-line"),bar=el("i");
  bar.style.width=Math.min(100,100*value/Math.max(1,max))+"%";
  row.append(el("span",label),bar,el("b",detail));
  box.append(row);
}
import {openAtlas} from "./atlas.js";
export function openAnalytics(provider=""){
  openAtlas(provider,openLedger);
}
function openLedger(provider=""){
  const {d,controls,body}=panel("📊 數據星象");
  const days=select([[7,"近 7 天"],[1,"近 24 小時"],[30,"近 30 天"],[90,"近 90 天"],[0,"全部期間"]],load);
  const engine=select([["","全部引擎"],["agy","AGY 原生紀錄"],["ledger-agy","AGY 新版帳本"],["codex","Codex"],["strata","本地 Strata"]],load);
  engine.value=provider;
  const period=select([[10,"每日"],[7,"每月"],[13,"每小時"]],render);
  controls.append(days,engine,period,btn("重新統計",load));
  let rows=[],ticket=0,native=false,skipped=0;
  async function load(){
    const id=++ticket;
    body.textContent="讀取本機帳本…";
    try{
      native=engine.value==="agy";
      const result=await apiGet("/api/analytics/"+(native?"agy":"hourly")+"?days="+days.value);
      if(id!==ticket || !d.open)return;
      rows=result.rows; skipped=result.skipped||0;
      render();
    }catch{if(id===ticket)body.textContent="無法讀取統計，請確認新版服務已啟動。";}
  }
  function render(){
    body.replaceChildren();
    const data=rows.filter(r=>!engine.value||r.provider===engine.value.replace("ledger-",""));
    body.append(el("small",native?"台北時間 · AGY 原生紀錄，逐次模型回覆統計，含舊版。未與新版帳本加總。略過 "+skipped+" 筆或檔案。":"台北時間 · 依回合結束時間統計，僅含新版帳本。未回報顯示 —，本地用量獨立計算。"));
    if(!native && data.some(r=>r.provider==="agy" && r.measured<r.turns)) {
      const hint=btn("部分 AGY 回合缺少用量，查看 AGY 原生紀錄 ↗",()=>{
        engine.value="agy";
        load();
      });
      body.append(hint);
    }
    if(!data.length){body.append(el("p","所選區間尚無紀錄"));return;}
    const sum=(a,k)=>a.reduce((n,r)=>n+(r[k]??0),0);
    const value=(a,k)=>a.some(r=>r[k]!=null)?num(sum(a,k)):"—";
    const hit=a=>sum(a,"cacheBase")?(100*sum(a,"cached")/sum(a,"cacheBase")).toFixed(1)+"%":"—";
    const cloud=data.filter(r=>r.provider!=="strata"),local=data.filter(r=>r.provider==="strata");
    cards(body,[["雲端 Token · 輸入",value(cloud,"input"),"輸出 "+value(cloud,"output")],
      ["雲端快取命中率",hit(cloud),"快取讀取 "+value(cloud,"cached")],
      [native?"模型回覆":"完成回合",native?num(sum(data,"turns")):num(sum(data,"done"))+" / "+num(sum(data,"turns")),"有輸入統計 "+sum(data,"measured")+" 筆"],
      ["本地 Token · 輸入",value(local,"input"),"輸出 "+value(local,"output")]]);
    const groups=new Map(), heat=Array(168).fill(0);
    for(const r of data){
      const key=r.slot.slice(0,Number(period.value));
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(r);
      const day=new Date(r.slot.slice(0,10)+"T00:00Z").getUTCDay();
      heat[((day+6)%7)*24+Number(r.slot.slice(-2))]+=r.turns;
    }
    const grid=el("div",null,"ins-grid"), trend=block("雲端輸入趨勢 · Token ／ 快取命中率"), activity=block("每週作息 · 紀錄次數");
    const recent=[...groups].slice(-24).map(([k,a])=>[k,a.filter(r=>r.provider!=="strata")]);
    if(recent.length===1 && period.value!=="13"){
      const hourly=new Map();
      for(const r of cloud) {
        if(!hourly.has(r.slot))hourly.set(r.slot,[]);
        hourly.get(r.slot).push(r);
      }
      if(hourly.size>1){
        trend.firstChild.textContent+="（按小時）";
        recent.splice(0,1,...[...hourly].slice(-24));
      }
    }
    const peak=Math.max(...recent.map(([,a])=>sum(a,"input")));
    for(const [k,a] of recent)series(trend,k,sum(a,"input"),peak,value(a,"input")+" · "+hit(a));
    trend.append(el("small","最近 24 個有紀錄的時段"));
    const map=el("div",null,"ins-heat");
    for(let i=0;i<7;i++){
      const label="一二三四五六日"[i];
      map.append(el("small",label));
      for(let j=0;j<24;j++){
        const n=heat[i*24+j], cell=el("i");
        cell.style.opacity=.1+.9*n/Math.max(1,...heat);
        cell.title="週"+label+" "+j+" 時 · "+n+" 筆";
        map.append(cell);
      }
    }
    const axis=el("div",null,"ins-heat");
    axis.append(el("small",""));
    for(const hour of ["0","6","12","18"]){
      const label=el("small",hour+" 時");label.style.gridColumn="span 6";axis.append(label);
    }
    activity.append(axis,map,el("small","0–23 時 · 顏色越亮筆數越多，滑入查看筆數"),el("h3","各引擎紀錄分布"));
    for(const provider of new Set(data.map(r=>r.provider))){
      const a=data.filter(r=>r.provider===provider);
      series(activity,provider,sum(a,"turns"),sum(data,"turns"),sum(a,"turns")+" 筆");
    }
    grid.append(trend,activity);
    const ledger=block("歷史帳本"), table=el("table");
    function line(tag,values){const tr=el("tr");for(const v of values)tr.append(el(tag,v));
      if(tag==="td"){
        const pct=parseFloat(values[6]);
        tr.children[6].style.color=pct>=80?"#66e7b8":pct<40?"#ffca77":"";
      }table.append(tr);}
    line("th",["時段","引擎","筆數","有輸入統計","輸入","快取讀取","命中率","輸出"]);
    const list=[...groups].reverse();
    function next(){
      for(const [k,arr] of list.splice(0,60)){
        for(const provider of new Set(arr.map(r=>r.provider))){
          const a=arr.filter(r=>r.provider===provider);
          line("td",[k,provider,sum(a,"turns"),sum(a,"measured"),value(a,"input"),value(a,"cached"),hit(a),value(a,"output")]);
        }
      }
      more.hidden=!list.length;
    }
    const more=btn("載入更早時段",next);
    next();ledger.append(table,more);
    body.append(grid,ledger);
  }
  load();
}

function detail(title,text){
  const box=el("details"),summary=el("summary",title);
  box.append(summary);
  box.ontoggle=()=>{
    if(box.open && !box.querySelector("pre"))box.append(btn("複製",async e=>{
      try{await navigator.clipboard.writeText(text);e.target.textContent="已複製";}catch{e.target.textContent="請選取文字複製";}
    }),el("pre",text));
  };
  return box;
}
export function openContextXrayModal(){
  const s=state.activeSession;
  if(!s)return;
  const {d,top,controls,body}=panel("🔍 上下文即時透視鏡",true);
  const key=sessKey(s), query=new URLSearchParams({provider:s.provider,sid:s.id,cwd:s.cwd||""});
  let tab=0, data, descending=true, search="", ticket=0;
  const info=el("div");
  top.after(info);
  top.insertBefore(btn("更新",load),top.lastChild);
  const tabs=["🔥 吃量排行","📑 壓縮摘要","💬 視窗明細","📜 規則與系統"].map((name,i)=>btn(name,()=>{tab=i;render();}));
  controls.append(...tabs);
  async function load(){
    const id=++ticket;
    data=null;
    body.textContent="讀取本機日誌…";
    try{
      const r=await apiGet("/api/context/inspect?"+query);
      if(!d.open||id!==ticket)return;
      data=r;
      const stats=state.statsMap.get(key)||{};
      info.replaceChildren();
      const {limit,legacy}=contextGauge(stats,s.provider);
      cards(info,[["上下文已用",num(stats.ctxUsed),(legacy?"舊版基準 ":"上限 ")+num(limit)],
        ["快取命中",Number.isFinite(stats.cacheHitPct)?stats.cacheHitPct+"%":"—",stats.model||s.provider],
        ["日誌項目",r.entries.length+" 筆","圖片 "+r.entries.reduce((n,x)=>n+x.images,0)+" 張"]]);
      render();
    }catch{if(id===ticket)body.textContent="讀取失敗，請確認新版服務及對話工作區。";}
  }
  function render(){
    if(!data)return;
    tabs.forEach((b,i)=>b.setAttribute("aria-pressed",i===tab));
    const entries=data.entries;
    body.replaceChildren(el("small",(data.truncated?"部分紀錄或原文已截短。":data.boundary?"已找到壓縮點。":"未找到壓縮點。")+" 僅統計本機可見日誌，字數 ÷ 2.8、每張圖約 1,100 Token，非引擎實際視窗。"));
    body.scrollTop=0;
    const list=el("div");
    function display(rows){
      list.replaceChildren();
      const max=Math.max(1,...rows.map(x=>x.tokens));
      for(const x of rows){
        const card=detail(x.kind+" · "+x.title+"　~"+num(x.tokens)+" tok",x.text||"圖片附件");
        const bar=el("i");bar.style.width=(100*x.tokens/max)+"%";
        card.firstChild.append(bar,el("small",x.at+"  "+x.text.slice(0,115)));
        list.append(card);
      }
      if(!rows.length)list.append(el("p","沒有相符紀錄"));
    }
    if(tab===0){
      display([...entries].sort((a,b)=>b.tokens-a.tokens).slice(0,30));
    }else if(tab===1){
      const item=entries.find(x=>x.kind==="摘要");
      if(item){
        const summary=detail("最近壓縮摘要 · "+item.at,item.text);
        summary.open=true;
        list.append(summary);
        for(const title of item.text.match(/^#{1,4} .+$/gm)||[])list.append(el("p",title));
      }else list.textContent=data.encrypted?"找到壓縮點，Codex 只保留加密摘要，無可顯示的明文。":"本機紀錄沒有提供可讀取的壓縮摘要。";
    }else if(tab===2){
      const input=el("input");
      input.placeholder="搜尋對話、工具或關鍵字";input.value=search;
      const kind=select([["","全部類別"],...[...new Set(entries.map(x=>x.kind))].map(k=>[k,k])],filter);
      function filter(){
        const rows=entries.filter(x=>!kind.value||x.kind===kind.value).filter(x=>(x.title+" "+x.text).toLowerCase().includes(search.toLowerCase()));
        display(descending?rows:rows.reverse());
      }
      input.oninput=()=>{search=input.value;filter();};
      body.append(kind,input,btn(descending?"新到舊 ↓":"舊到新 ↑",()=>{descending=!descending;render();}));
      filter();
    }else{
      const file=s.provider==="agy"?"GEMINI.md":"AGENTS.md";
      const rules=block("工作區規則 · "+file);
      list.append(rules);
      apiGet("/api/workspace/file?"+new URLSearchParams({cwd:s.cwd,rel:file}))
        .then(r=>rules.append(detail(r.truncated?"查看節錄":"查看原文",r.content)))
        .catch(()=>rules.append(el("p","此工作區無可讀規則檔")));
      const tools=block("本段日誌實際呼叫的工具");
      const counts=new Map();
      for(const x of entries.filter(x=>x.kind==="呼叫"))counts.set(x.title,(counts.get(x.title)||0)+1);
      for(const [name,n] of counts){
        const group=el("details");group.append(el("summary",name+" × "+n));
        for(const x of entries.filter(x=>x.kind==="呼叫" && x.title===name))
          group.append(detail(x.at+" · "+num(x.tokens)+" tokens",x.text));
        tools.append(group);
      }
      tools.append(el("small","日誌未提供完整 MCP 清單及底層系統提示。"));
      list.append(tools);
    }
    body.append(list);
  }
  load();
}
