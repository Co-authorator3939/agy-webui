import { $, apiGet, apiPost, bus, contextGauge, getRun, state, sessKey } from "./api.js";
import { openContextXrayModal } from "./settings_hub.js";

const names = {jobs:"⚡ 即時任務與併發", context:"📊 上下文用量", cache:"⏱ 快取觀測", advice:"🗜 壓縮時機"};
let shown = [], owner = "", activity, timer, ticket=0, saving=false;
const num = n => Number.isFinite(n) ? n.toLocaleString("zh-TW") : "待回報";

function baseTtlSeconds(modelName, provider) {
  const m = String(modelName || "").toLowerCase();
  if (provider === "strata" || m.includes("strata") || m.includes("local")) return 0;
  if (m.includes("carbon") || /\b4c\b/.test(m)) return 75 * 60;
  if (m.includes("hydrogen") || /\b4h\b/.test(m)) return 71 * 60;
  if (m.includes("argon") || /\b4a\b/.test(m)) return 60 * 60;
  if (m.includes("neon") || /\b4n\b/.test(m) || m.includes("flash")) return 30 * 60;
  if (/claude|sonnet|opus|haiku/.test(m)) return 5 * 60;
  if (provider === "codex" || /gpt|codex|astra/.test(m)) return 15 * 60;
  return 30 * 60;
}

export function fmtShortTtl(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return `${h}h${String(m).padStart(2, "0")}m`;
  }
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

export function estimateCacheTtl(stats, run, provider = "") {
  if (provider === "strata") return null;
  if (run?.streaming) return { state: "live", label: "⚡ 續命中", ttlSec: 0, remainSec: 0, elapsedSec: 0 };
  let ttl = baseTtlSeconds(stats?.model, provider);
  if (!ttl) return null;
  const calls = stats?.calls || [];
  for (let i = 1; i < calls.length; i++) {
    const a = calls[i - 1], b = calls[i];
    if (a?.at && b?.at && a.model === b.model && b.model === stats?.model && b.inputTokens>=4000 && b.cacheHitPct >= 45 && b.at - a.at > ttl) {
      ttl = Math.min(4 * 3600, b.at - a.at + 30);
    }
  }
  const lastAt = (provider==="agy" && stats?.lastReplyTs) || calls.at(-1)?.at || run?.lastCallAt || 0;
  if (!lastAt) return null;
  const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - lastAt);
  const remain = ttl - elapsed;
  if (remain > 0) {
    return { state: "warm", label: `🔥 ~${fmtShortTtl(remain)}`, ttlSec: ttl, remainSec: remain, elapsedSec: elapsed };
  }
  return { state: "cold", label: "❄️ 估已失溫", ttlSec: ttl, remainSec: 0, elapsedSec: elapsed };
}

function node(tag, text, cls) {
  const el=document.createElement(tag);
  if (text!=null) el.textContent=text;
  if (cls) el.className=cls;
  return el;
}
function row(box,label,value,big=false) {
  const r=node("div",null,"monitor-row"+(big?" big":""));
  r.append(node("span",label),node("b",value));
  box.append(r);
}
function note(box,text) {box.append(node("p",text));}
function rail(box,...values) {
  const bar=node("div",null,"usage-rail");
  for (const v of values) {
    const part=node("i"); part.style.width=Math.max(0,Math.min(v,100))+"%";bar.append(part);
  }
  box.append(bar);
}
function jobs(box) {
  if (!activity) return note(box,"正在讀取任務…");
  if (activity.error) return note(box,activity.error);
  const {jobs,limit}=activity;
  const count=(local,queued)=>jobs.filter(j=>j.session.startsWith("strata:")===local && (j.status==="queued")===queued)
    .reduce((a,j)=>a+j.n,0);
  row(box,"AGY ＋ Codex",count(false,false)+" / "+limit+"　排隊 "+count(false,true),true);
  row(box,"本地模型",count(true,false)+" 執行中　排隊 "+count(true,true));
  if (jobs.length) {
    const log=node("div",null,"monitor-log");
    for (const j of jobs) {
      const engine={agy:"AGY",codex:"Codex",strata:"本地"}[j.session.split(":")[0]] || "其他";
      const label=engine+(j.session===owner?" · 本對話":" · 其他對話");
      row(log,label,j.held?"待核對":j.status==="queued"?"排隊 "+j.n:j.status==="stopping"?"停止中":"執行中");
    }
    box.append(log);
  }
  const bar=node("div",null,"monitor-buttons");
  bar.append(node("span","雲端併發上限"));
  for (let n=1;n<=4;n++) {
    const b=node("button",String(n),"btn sm");
    b.setAttribute("aria-pressed",String(n===limit));
    b.disabled=saving;
    b.onclick=()=>loadActivity(n);
    bar.append(b);
  }
  box.append(bar);
  note(box,"調低雲端併發上限不會中斷執行中的任務。");
  const ledger = node("div");
  ledger.append(node("strong","近 7 天用量 · 刪對話後保留"));
  box.append(ledger);
  if (ledgerData?.error) note(ledger,"統計暫時無法讀取");
  else if (ledgerData) {
    const amount = n => n == null ? "未提供" : num(n);
    for (const p of ledgerData.providers) {
      const name = {agy:"AGY", codex:"Codex", strata:"本地"}[p.provider] || "其他";
      row(ledger,name+" · "+p.turns+" 輪",p.measuredTurns+" 輪有輸入統計");
      row(ledger,"輸入 / 輸出 (tokens)",amount(p.inputTokens)+" / "+amount(p.outputTokens));
      row(ledger,"其中快取讀取",amount(p.cachedTokens));
    }
    note(ledger,ledgerData.providers.length ? "只加總更新後引擎回報的數字。「未提供」不代表零。":"尚無新版回合紀錄");
  }

}

function estimateContextLayers(s) {
  const msgs = state.messagesMap.get(owner) || [];
  if (!msgs.length || !Number.isFinite(s.ctxUsed)) return null;
  let chatChars = 0, toolChars = 0, imgCount = 0;
  const boundary = msgs.findLastIndex(m => m.role==="system" && m.text==="上下文已壓縮");
  for (const m of msgs.slice(boundary+1)) {
    chatChars += (m.text || "").length + (m.thought || "").length;
    imgCount += m.images?.length || 0;
    for (const t of m.tools || []) {
      toolChars += (typeof t.rawInput === "string" ? t.rawInput.length : JSON.stringify(t.rawInput || "").length);
      toolChars += (typeof t.rawOutput === "string" ? t.rawOutput.length : JSON.stringify(t.rawOutput || "").length);
    }
  }
  return {chat:Math.round(chatChars/2.8), tools:Math.round(toolChars/2.8), images:imgCount*1100};

}

function agyLayers(box,s,limit,layers) {
  const output = Math.min(s.ctxUsed, s.outputTokens || 0);
  const input = s.ctxUsed-output;
  const system = Math.min(input,3500,Math.max(1200, Math.round(input*.08)));
  const tools = Math.min(input-system,14000,Math.max(2500,Math.round(input*.14)));
  const free = input-system-tools;
  const summary = Math.round((s.summaryChars || 0)/2.8);
  const chat = Math.max(0,layers.chat-output);
  const io = layers.tools+layers.images;
  const scale = Math.min(1, free/Math.max(1,summary+chat+io));
  const parts = [
    ["系統提示詞",system,"#94a3b8"],
    ["工具與 MCP 定義",tools,"#a78bfa"],
    ["壓縮前情摘要",Math.floor(summary*scale),"#2dd4bf"],
    ["對話與思考",Math.floor(chat*scale),"#38bdf8"],
    ["工具輸出與附圖",Math.floor(io*scale),"#f59e0b"],
  ];
  const other = input-parts.reduce((n,p)=>n+p[1],0);
  if (other) parts.push(["未分類輸入",other,"#7688ac"]);
  if (Number.isFinite(s.outputTokens)) parts.push(["本輪輸出",output,"#34d399"]);
  const bar = node("div",null,"usage-rail");
  box.append(bar);
  for (const [name,value,color] of parts) {
    if (!value && name==="壓縮前情摘要") continue;
    const seg = node("i");
    seg.style.background=color;
    seg.style.width=100*value/limit+"%";
    bar.append(seg);
    row(box,name,(name==="本輪輸出"?"":"~")+num(value));
    const r=box.lastElementChild;
    r.classList.add("ctx-part");
    r.style.setProperty("--part",color);
  }
  note(box,"比例沿用舊版 AGY 基準。各色分項依已載入內容估算，系統及工具定義為估值。");
}

function context(box,s) {
  const {limit,pct,legacy} = contextGauge(s,state.activeSession?.provider);
  const layers = estimateContextLayers(s);
  const segmented = legacy && layers && !s.compact;
  row(box,"上下文已用"+(pct==null?"":" · "+pct.toFixed(1)+"%"),num(s.ctxUsed)+(limit?" / "+num(limit):""),true);
  if(segmented) agyLayers(box,s,limit,layers);
  else if(pct!=null) rail(box,pct);
  if(s.compact) row(box,"壓縮前",num(s.priorCtx));
  const detail = segmented ? node("details",null,"ctx-detail") : box;
  if(segmented) {
    const at = s.lastReplyTs || s.calls?.at(-1)?.at;
    const stamp = at ? new Date(at*1000).toLocaleString("zh-TW", {timeZone:"Asia/Taipei", hour12:false,month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"}) : "";
    detail.append(node("summary","輸入明細 · "+(Number.isFinite(s.cacheHitPct)?"快取命中 "+s.cacheHitPct+"%":"快取待回報")+(stamp?" · "+stamp:"")));
    if(s.ctxMax && s.ctxMax!==limit) row(box,"引擎回報上限",num(s.ctxMax));
    box.append(detail);
  }
  if(!segmented) row(detail,"引擎回報上限",num(s.ctxMax));
  if(pct!=null) row(detail,legacy?"基準內剩餘":"剩餘空間",num(Math.max(0,limit-s.ctxUsed)));
  row(detail,"上次輸入",num(s.inputTokens));
  row(detail,"其中快取讀取",num(s.cachedTokens));
  if(Number.isFinite(s.cachedTokens) && Number.isFinite(s.inputTokens)) row(detail,"未命中輸入",num(s.inputTokens-s.cachedTokens));
  if(!segmented || s.outputTokens==null) row(detail,"上次輸出",num(s.outputTokens));
  if (layers && !segmented) {
    const sub = node("div", null, "monitor-log");
    row(sub,"已載入對話與摘要","~"+num(layers.chat));
    row(sub,"已載入工具內容","~"+num(layers.tools));
    row(sub,"附圖","~"+num(layers.images));
    note(sub,"依已載入內容估算。系統與工具定義用量未知。");
    box.append(sub);
  }
  const xrayBtn = node("button", "🔍 展開即時上下文透視鏡 (本機免額度)", "btn sm xray-open-btn");
  xrayBtn.type = "button";
  xrayBtn.onclick = () => { show([]); openContextXrayModal(); };
  box.append(xrayBtn);
}

function cache(box,s) {
  const pct=s.cacheHitPct;
  row(box,"模型",s.model || "待回報");
  row(box,"上次命中率",Number.isFinite(pct)?pct+"%":"待回報",true);
  if(Number.isFinite(pct)) rail(box,pct,100-pct);
  row(box,"已重用 / 輸入",num(s.cachedTokens)+" / "+num(s.inputTokens));

  const ttlInfo = estimateCacheTtl(s, owner ? getRun(owner) : null, state.activeSession?.provider || "");
  if (ttlInfo) {
    const strip = node("div", null, "monitor-log");
    if (ttlInfo.state === "live") {
      row(strip, "快取保活狀態", "⚡ 任務執行續命中");
    } else {
      row(strip, "靜止後經過", fmtShortTtl(ttlInfo.elapsedSec));
      row(strip, "預估剩餘存活", ttlInfo.state === "warm" ? "~" + fmtShortTtl(ttlInfo.remainSec) : "估已失溫");
      row(strip, "預估保活窗口", "~" + fmtShortTtl(ttlInfo.ttlSec));
    }
    box.append(strip);
  }

  const calls=s.calls || [];
  const log=node("div",null,"monitor-log");
  let pairs=0,hits=0,misses=0,longest=0,shortest=Infinity;
  for(let i=calls.length-1;i>0;i--) {
    const a=calls[i-1],b=calls[i], gap=b.at-a.at;
    if(!a.at || !b.at || gap<=0 || !a.model || b.model!==a.model || b.model!==s.model ||
       !(b.inputTokens>=4000) || !Number.isFinite(b.cacheHitPct)) continue;
    const hit=b.cacheHitPct>=45, miss=b.cacheHitPct<=15;
    if(hit) {hits++;longest=Math.max(longest,gap);}
    if(miss) {misses++;shortest=Math.min(shortest,gap);}
    pairs++;
    if(log.children.length<5) row(log,"間隔 "+(gap<60?gap+" 秒":Math.round(gap/60)+" 分"),b.cacheHitPct+"% · "+(hit?"高命中":miss?"低命中":"中間值"));
  }
  if(pairs) {
    row(box,"最近 "+pairs+" 組",hits+" 高命中 · "+misses+" 低命中");
    if(longest) row(box,"最長高命中間隔",fmtShortTtl(longest));
    if(misses) row(box,"最短低命中間隔",fmtShortTtl(shortest));
    if(shortest<=longest)note(box,"長間隔也曾命中，單靠靜止時間無法預測是否失效。");
    box.append(log);
  }
  note(box,"取本串最近可見的同模型相鄰回報，輸入至少 4K，≥45% 高命中，≤15% 低命中。");
}

function advice(box,s) {
  const {pct}=contextGauge(s,state.activeSession?.provider);
  let reason="上限或用量尚未回報，暫時無法判斷。";
  if (s.compact==="completed") reason="已壓縮，等下一輪更新用量。";
  else if (s.compact==="requested") reason="已看到壓縮指令，尚無完成紀錄。";
  else if (pct!=null) reason=s.ctxUsed>=180000||pct>=75?"上下文負擔偏高，建議壓縮瘦身以節省後續每步快取開銷。":s.ctxUsed>=85000||pct>=40?"長對話黃金壓縮區（80K–140K），準備開新階段任務前可先壓縮。":"目前空間充裕，直接熱聊最省。";
  box.append(node("div",reason,"big"));
  if(state.activeSession?.provider==="strata") return note(box,"本地模型為 0 雲端額度，無原生 /compact 指令。");

  if (Number.isFinite(s.ctxUsed) && s.ctxUsed >= 35000) {
    const afterEst = 24000;
    const savedPerStep = Math.max(4000, s.ctxUsed - afterEst);
    // Compression summarizes once at ~1x uncached output + cached input; payback in ~steps where cached savings offset compact turn
    const paybackSteps = Math.max(2, Math.min(18, Math.round((afterEst * 1.4) / Math.max(1, savedPerStep * 0.18))));
    const roi = node("div", null, "monitor-log");
    row(roi, "試算假設（非實測）", "壓後 24K tokens");
    row(roi, "依假設每步約省", "~" + Math.round(savedPerStep / 1000) + "K 輸入");
    row(roi, "繼續對話回本", "約 " + paybackSteps + " 步回本");
    box.append(roi);
  }

  row(box,"繼續熱聊","80K – 130K 壓最省");
  row(box,"暫離或重啟前","≥ 60K 趁快取熱著先壓");
  row(box,"做完不再聊","直接結束（省下壓縮費）");
  note(box,"只在你點擊 🗜 /compact 時送出壓縮指令。");
}

const draw={jobs,context,cache,advice};
function refreshPanel(kind) {
  const box=$("monitors").querySelector('[data-kind="'+kind+'"]');
  if(!box) return;
  const expanded=box.querySelector(".ctx-detail")?.open;
  const body=node("div");
  draw[kind](body,state.statsMap.get(owner)||{});
  if(expanded) body.querySelector(".ctx-detail")?.setAttribute("open","");
  box.lastElementChild.replaceWith(body);
}
let ledgerData, ledgerTicket = 0;
async function loadLedger() {
  const ticket = ++ledgerTicket;
  try {
    const data = await apiGet("/api/analytics/summary?days=7");
    if (ticket === ledgerTicket) ledgerData = data;
  } catch {
    if (ticket === ledgerTicket) ledgerData = {error:true};
  }
  if (ticket === ledgerTicket) refreshPanel("jobs");
}
async function loadActivity(limit) {
  if(saving) return;
  const id=++ticket;
  if(limit) saving=true;
  try {
    const data=limit?await apiPost("/api/activity",{limit}):await apiGet("/api/activity");
    if(id!==ticket) return;
    activity=data;
    const used=data.jobs.filter(j=>!j.session.startsWith("strata:") && j.status!=="queued").length;
    $("activityBtn").textContent="⚡ 併發 "+used+"/"+data.limit;
  } catch(e) {
    if(id!==ticket) return;
    activity={error:e.message};
    $("activityBtn").textContent="⚡ 併發待查";
  } finally {
    if(limit) saving=false;
    if(id===ticket) refreshPanel("jobs");
  }
}
function indicate() {
  for(const el of document.querySelectorAll("[data-panel]")) el.setAttribute("aria-expanded",String(shown.includes(el.dataset.panel)));
  $("overview").setAttribute("aria-expanded",String(shown.length===4));
}
let pinned=[], preview="", hoverTimer;
function positionPanel(){
  const root=$("monitors");
  if(root.hidden || !root.classList.contains("solo"))return;
  const anchor=shown[0]==="advice"?$("compactBtn"):document.querySelector('[data-panel="'+shown[0]+'"]');
  if(!anchor?.offsetWidth)return;
  const rect=anchor.getBoundingClientRect();
  const left=rect.left+rect.width/2-root.getBoundingClientRect().left;
  const width=root.firstElementChild.offsetWidth;
  root.style.setProperty("--panel-x",Math.max(0,Math.min(root.clientWidth-width-28,left-14-width/2))+"px");
}
function show(kinds,hover="") {
  clearTimeout(hoverTimer);
  preview=hover;
  if(!hover)pinned=kinds;
  shown=kinds;
  const root=$("monitors");
  root.replaceChildren();
  root.hidden=!shown.length;
  document.body.classList.toggle("showing-monitors", !!shown.length);
  root.classList.toggle("solo",shown.length===1);
  for(const kind of shown) {
    const box=node("section",null,"monitor"),head=node("header");
    box.dataset.kind=kind;
    const close=node("button","×","icon-btn");
    close.setAttribute("aria-label","關閉"+names[kind]);
    close.onclick=()=>show(pinned.filter(k=>k!==kind));
    head.append(node("strong",names[kind]),close);
    box.append(head,node("div"));
    root.append(box);
    refreshPanel(kind);
  }
  indicate();
  positionPanel();
  $("compactBtn").setAttribute("aria-expanded",String(shown.includes("advice")));
  if(shown.includes("jobs")) { loadActivity(); loadLedger(); }
}
export function syncMonitor() {
  if (!$("monitors")) return;
  const key=sessKey(state.activeSession);
  if(key!==owner) {owner=key;show([]);}
  for(const k of shown) if(k!=="jobs") refreshPanel(k);
  indicate();
}
export function initMonitor() {
  $("analyticsBtn").onclick=async()=>{show([]);(await import("./insights.js")).openAnalytics();};
  $("overview").onclick=()=>show(pinned.length===4?[]:Object.keys(names));
  const compact=$("compactBtn"), panels=$("monitors");
  const reveal=()=>{
    clearTimeout(hoverTimer);
    if(!shown.includes("advice"))show([...pinned,"advice"],"advice");
  };
  const leave=()=>{
    clearTimeout(hoverTimer);
    if(preview)hoverTimer=setTimeout(()=>show(pinned),200);
  };
  compact.addEventListener("pointerenter",e=>{if(e.pointerType==="mouse")reveal();});
  compact.addEventListener("pointerleave",leave);
  compact.addEventListener("focus",()=>{if(compact.matches(":focus-visible"))reveal();});
  compact.addEventListener("blur",leave);
  compact.addEventListener("click",()=>{if(preview)show(pinned);});
  panels.addEventListener("pointerover",()=>clearTimeout(hoverTimer));
  panels.addEventListener("pointerleave",leave);
  window.addEventListener("resize",positionPanel);
  $("controlStrip").addEventListener("click",e=>{
    const kind=e.target.closest("[data-panel]")?.dataset.panel;
    if(kind) show(pinned.includes(kind)?pinned.filter(k=>k!==kind):Object.keys(names).filter(k=>k===kind || pinned.includes(k)));
  });
  document.addEventListener("keydown",e=>{if(shown.length && e.key==="Escape") show([]);});
  document.addEventListener("pointerdown",e=>{if(shown.length && !e.target.closest(".topbar")) show([]);});
  loadActivity();
  bus.on("delivery:events",({events})=>{
    if(!events.some(e=>e.type==="start" || e.type==="finish")) return;
    if (shown.includes("jobs") && events.some(e=>e.type==="finish")) loadLedger();
    clearTimeout(timer);
    timer=setTimeout(()=>{if(!document.hidden) loadActivity();},180);
  });
  setInterval(()=>{
    if(!document.hidden) {
      if(shown.includes("jobs")) loadActivity();
      if(shown.includes("cache")) refreshPanel("cache");
    }
  },3000);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden) loadActivity();});
}
