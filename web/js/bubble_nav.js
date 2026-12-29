/* Bubble Hover Action Bar, Reactions, Multi-Pin Capsule, Forward Modal, Turn Minimap Ruler & Sticky Prompt */
import { showPin } from "./pin_view.js";
import { $, apiGet, apiPost, bus, escHtml, getRun, sessKey, state } from "./api.js";
import { picker, renderReactionPills, syncHistoryReactions } from "./emojis.js";
import { closeModal } from "./modals.js";

import { desktop } from "./library.js";

const PINS_KEY = "agy_v2_pins_v1";


let minimapEl = null;
let minimapTipEl = null;
let stickyEl = null;
let pinCapsuleEl = null;
let jumpBtnEl = null;
let activePop = null;

export let autoFollow = true;

function closePop() {
  if (activePop) { activePop.remove(); activePop = null; }
}

function loadJsonMap(k) {
  try { return JSON.parse(localStorage.getItem(k) || "{}") || {}; }
  catch { return {}; }
}
function saveJsonMap(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
}

function msgFingerprint(m, idx) {
  if (m.historyId) return "h:" + m.historyId;
  if (m.deliveryId) return "d:" + m.deliveryId + ":" + m.role;
  if (m.nativeTurnId) return `n:${m.nativeTurnId}:${m.role}`;
  const head = String(m.text || m.thought || "").replace(/\s+/g, " ").trim().slice(0, 64);
  return `i:${idx}:${m.role}:${head}`;
}

/* ---------- Multi-Pin Management ---------- */
function getPins(key) {
  if (!key) return [];
  return loadJsonMap(PINS_KEY)[key] || [];
}

function setPins(key, list) {
  if (!key) return;
  const all = loadJsonMap(PINS_KEY);
  if (list.length) all[key] = list;
  else delete all[key];
  saveJsonMap(PINS_KEY, all);
  syncPinsUi();
}

// Serialize disk writes per session. A late lookup must never resurrect a removed pin.
const pinQueue=new Map(), loadedPins=new Set();
function disk(key,op,extra={}){
  const [provider,sid]=key.split(":");
  const task=(pinQueue.get(key)||Promise.resolve()).catch(()=>{}).then(()=>
    apiPost("/api/library/pins",{provider,sid,op,...extra}));
  pinQueue.set(key,task);
  const done=()=>{if(pinQueue.get(key)===task)pinQueue.delete(key);};
  task.then(done,done);
  return task;
}
function loadDiskPins(key){
  if(!desktop || !state.library || !key || loadedPins.has(key))return;
  loadedPins.add(key);
  disk(key,"list").then(({pins})=>{
    if(!loadedPins.has(key))return;
    const local=getPins(key);
    const merged=[...pins,...local.filter(p=>!p.saved && !pins.some(row=>p.fp===row.fp ||
      (p.historyId && p.historyId===row.historyId)))];
    if(JSON.stringify(local)!==JSON.stringify(merged))setPins(key,merged);
  }).catch(()=>loadedPins.delete(key));
}
async function savePin(key,pin,text){
  if(!desktop || !state.library || !pin || !getPins(key).some(p=>p.fp===pin.fp))return;
  try {
    await disk(key,"save",{fp:pin.fp,pin,text});
    const pins=getPins(key), current=pins.find(p=>p.fp===pin.fp);
    if(current && !current.saved){current.saved=true;setPins(key,pins);}
  }catch(e){alert("無法在本機保存釘選原文，請先手動存檔。"+e.message);}
}
async function removePin(key,pin){
  if(desktop && state.library){
    try{await disk(key,"remove",{fp:pin.fp});}
    catch(e){alert("取消釘選失敗。"+e.message);return;}
  }
  setPins(key,getPins(key).filter(p=>p.fp!==pin.fp));
}
const pinText=m=>String(m.text || m.thought || "（圖片／工具訊息）");

function isPinned(key, fp) {
  return getPins(key).some((p) => p.fp === fp);
}

// A finished live turn may not have been replayed from the provider log yet.
async function locateLivePin(s, fp, m) {
  if (s.provider === "strata" || m.historyId || !m.deliveryId || m.streaming) return;
  const key = sessKey(s);
  try {
    const page = await apiGet("/api/sessions/" + s.provider + "/" + encodeURIComponent(s.id) + "/history?cwd=" + encodeURIComponent(s.cwd || ""));
    const matches = page.messages.filter(row => row.historyId && row.role === m.role &&
      (m.nativeTurnId ? row.nativeTurnId === m.nativeTurnId :
        row.text?.trim() === m.text?.trim() && (m.text?.trim() || m.images?.length) &&
        (row.images?.length || 0) === (m.images?.length || 0) &&
        (m.images || []).every((im,i) => im.data === row.images[i].data)));
    if (matches.length !== 1) return;
    const list = getPins(key);
    const pin = list.find(p => p.fp === fp);
    if (!pin) return;
    const {historyId, historyEnd, images} = matches[0];
    Object.assign(pin, {historyId, historyEnd, imageCount:images?.length || 0});
    setPins(key, list);
    savePin(key,pin,pinText(m));
  } catch { /* The live bubble remains available even if the provider is offline. */ }
}

bus.on("pin:finished", ({s, m}) => {
  const key = sessKey(s);
  const fp = msgFingerprint(m, 0);
  const pins = getPins(key);
  const pin = pins.find(p => p.fp === fp);
  if (!pin || pin.historyId) return;
  pin.imageCount = m.images?.length || 0;
  pin.snippet=pinText(m).replace(/\s+/g," ").slice(0,72)+(pinText(m).length>72?"…":"");
  savePin(key,pin,pinText(m));
  setPins(key, pins);
  locateLivePin(s, fp, m);
});

function togglePin(key, fp, m, idx) {
  const list = getPins(key);
  const hit = list.findIndex(p => p.fp === fp || (m.historyId && m.historyId === p.historyId));
  if (hit >= 0) {
    return removePin(key,list[hit]);

  } else {
    const raw = String(m.text || m.thought || "（圖片／工具訊息）").replace(/\[圖片#\d+\]/g, "🖼️").replace(/\s+/g, " ").trim();
    list.push({
      fp,
      idx,
      role: m.role,
      ts: m.ts || "",
      historyId: m.historyId, historyEnd: m.historyEnd, imageCount: m.images?.length || 0,
      snippet: raw.slice(0, 72) + (raw.length > 72 ? "…" : ""),
    });

  }
  setPins(key, list);
  if(!m.streaming)savePin(key,list.at(-1),pinText(m));
  locateLivePin(state.activeSession, fp, m);
}

function scrollToMessageByFp(pin) {
  const wrap = $("messages");
  if (!wrap) return;
  const articles = [...wrap.querySelectorAll("article.msg")];
  const hits = articles.filter(el => el.dataset.fp === pin.fp ||
    (pin.historyId && el.dataset.fp === "h:" + pin.historyId) ||
    (!pin.historyId && el._legacyPin === pin.fp && el._pinRole === pin.role));
  if (hits.length !== 1) {
    if (!pin.historyId || !pin.historyEnd) return alert("沒有可靠的原訊息位置，請重新釘選。");
    autoFollow = false;
    bus.emit("pin:jump",pin);
    return;
  }
  const target = hits[0];
  autoFollow = false;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.remove("pin-flash");
  void target.offsetWidth;
  target.classList.add("pin-flash");
  setTimeout(() => target.classList.remove("pin-flash"), 1600);
}

function closePins() {
  pinCapsuleEl?.classList.add("hidden");
  $("pinTopBtn")?.setAttribute("aria-expanded","false");
}

const imported = new Set();
async function importPins(s,key){
  if(!["agy","codex"].includes(s?.provider) || !s.id || imported.has(key))return;
  imported.add(key);
  const mark="agy_v2_imported_pins:"+key;
  try{
    const upgradeMark = "agy_v2_upgrade014_pins:" + key;
    if (localStorage.getItem(upgradeMark)) return;
    const query = new URLSearchParams({sid:s.id, provider:s.provider});
    const {pins=[], upgradePins=[]} = await apiGet("/api/legacy-pins?" + query);
    if(!imported.has(key))return;
    // Pins already imported from the first archive may since have been removed.
    const seen = new Set(getPins(key).map(p => p.historyId));
    const add = [];
    for (const batch of [pins, upgradePins]) {
      const skip = batch === pins && localStorage.getItem(mark);
      for (const pin of batch) {
        if (!skip && !seen.has(pin.historyId)) add.push(pin);
        seen.add(pin.historyId);
      }
    }
    if (add.length) {
      setPins(key,[...add.reverse(), ...getPins(key)]);
      const saved = new Set(getPins(key).map(p => p.historyId));
      if (!add.every(p => saved.has(p.historyId))) { imported.delete(key); return; }
    }
    if (pins.length) localStorage.setItem(mark,"1");
    if (upgradePins.length) localStorage.setItem(upgradeMark,"1");
  }catch{ imported.delete(key); }
}
export function syncPinsUi() {
  const s=state.activeSession, key=sessKey(s), pins=getPins(key), top=$("pinTopBtn");
  if (!top || !pinCapsuleEl) return;
  loadDiskPins(key);
  importPins(s,key);
  top.classList.toggle("hidden",!pins.length);
  top.innerHTML="📌 <b>"+pins.length+"</b>";
  top.title="已釘選 "+pins.length+" 則訊息";
  if (!pins.length) { closePins(); pinCapsuleEl.replaceChildren(); return; }
  if (pinCapsuleEl.classList.contains("hidden")) return;
  const signature=JSON.stringify([key,pins]);
  if (pinCapsuleEl.signature===signature && pinCapsuleEl.firstChild) return;
  pinCapsuleEl.signature=signature;
  pinCapsuleEl.innerHTML='<header>📌 已釘選的訊息</header>';
  function button(parent,text,click,cls="") {
    const b=document.createElement("button");
    b.type="button"; b.textContent=text; b.className="btn sm "+cls;
    b.onclick=click; parent.append(b);
    return b;
  }
  button(pinCapsuleEl.firstChild,"×",closePins).title="關閉";
  for(const pin of pins.slice().reverse()) {
    const card=document.createElement("section");
    const line=document.createElement("div");
    const author=document.createElement("strong");
    author.textContent=(pin.role==="user"?"你":s.provider.toUpperCase())+" "+(pin.ts||"")+(pin.saved?" · 已存原文":"");
    line.append(author);
    const body=document.createElement("p");
    body.textContent=pin.snippet;
    const content=async()=>{
      if(sessKey(state.activeSession)!==key) return null;
      if(pin.saved && desktop){
        const {text}=await disk(key,"read",{fp:pin.fp});
        return sessKey(state.activeSession)===key?text:null;
      }
      const local=(state.messagesMap.get(key)||[]).find((m,i)=>msgFingerprint(m,i)===pin.fp || (pin.historyId && pin.historyId===m.historyId));
      if(local) return local.text || local.thought || "（圖片／工具訊息）";
      if(!pin.historyId || !pin.historyEnd) throw Error("找不到原訊息，請重新釘選");
      const q=new URLSearchParams({around:pin.historyId,end:pin.historyEnd,cwd:s.cwd||""});
      const data=await apiGet("/api/sessions/"+s.provider+"/"+encodeURIComponent(s.id)+"/history?"+q);
      return sessKey(state.activeSession)===key ? data.messages[data.focus].text || "（圖片／工具訊息）" : null;
    };
    const use=fn=>async()=>{
      try { const text=await content(); if(text && card.isConnected) await fn(text); }
      catch(e) {body.textContent=e.message;}
    };
    button(line,"引用給 AI",use(text=>{closePins();bus.emit("composer:quote",{text});}));
    button(line,"跳轉",()=>{closePins();scrollToMessageByFp(pin);},"pin-cap-jump");
    button(line,"前後文",()=>{closePins();showPin(pin);},"pin-context");
    const copy=button(line,"複製",use(async text=>{await navigator.clipboard.writeText(text);copy.textContent="已複製";}));
    button(line,"下載 MD",use(text=>{
      const url=URL.createObjectURL(new Blob([text],{type:"text/markdown;charset=utf-8"}));
      const a=document.createElement("a");
      a.href=url; a.download="pin-"+Date.now()+".md"; a.click();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
    })).title="下載可讀取的原文為 Markdown，圖片不內嵌";
    if(desktop && state.library && !pin.saved)button(line,"保存原文",use(text=>savePin(key,pin,text)));
    button(line,"放入暫存區",use(text=>{closePins();bus.emit("shelf:quote",{text});}));
    button(line,"×",()=>removePin(key,pin),"remove-pin").title="取消釘選並移除本機副本";
    card.append(line,body);
    for(let n=1;n<=pin.imageCount;n++){
      button(card,"[圖片#"+n+"]",()=>{closePins();showPin(pin,n);},"pin-pictures");
    }
    if(pin.saved || pin.snippet?.endsWith("…")){
      const more=button(card,"展開全文",use(text=>{body.textContent=text;more.remove();}));
    }
    pinCapsuleEl.append(card);
  }
}

/* ---------- Cross-Session Forward Message Modal ---------- */
bus.on("forward:selection",m=>openForwardModal(m,-1));
function openForwardModal(m, idx) {
  const s = state.activeSession;
  if (!s) return;
  const msgs = state.messagesMap.get(sessKey(s)) || [];
  idx = msgs.indexOf(m);
  let pairUser = m.role === "user" ? m : null;
  let pairAssistant = m.role === "assistant" ? m : null;
  if (idx < 0) {
    // A separately loaded historical page has no adjacent pair in the live tail.
  } else if (m.role === "assistant") {
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i]?.role === "user") { pairUser = msgs[i]; break; }
    }
  } else if (m.role === "user") {
    for (let i = idx + 1; i < msgs.length; i++) {
      if (msgs[i]?.role === "assistant") { pairAssistant = msgs[i]; break; }
      if (msgs[i]?.role === "user") break;
    }
  }

  const curKey = sessKey(s);
  const targets = new Map();
  for (const ws of state.workspaces) {
    for (const x of ws.sessions || []) {
      const key = sessKey(x);
      if (!x.archived && !targets.has(key)) targets.set(key, {...x, wsName:ws.name});
    }
  }
  if (!targets.has(curKey)) targets.set(curKey,s);
  const body = msg => String(msg.text || "").trim() ||
    (msg.images?.length ? "（圖片未轉送）" : "（沒有文字正文）");
  const pair = pairUser && pairAssistant;
  const title = s.title || s.id;
  const singleText = "【轉發訊息 · 來源：" + title + "】\n" + body(m);
  const pairText = pair ? ["【轉發對話片段 · 來源：" + title + "】",
    "使用者：\n" + body(pairUser), "助手回覆：\n" + body(pairAssistant)].join("\n\n") : singleText;

  $("modalRoot").innerHTML = `
    <div class="modal-backdrop" id="mBackdrop">
      <div class="modal-box forward-modal" role="dialog" aria-modal="true" aria-labelledby="fwdHeading">
        <div class="modal-head"><span id="fwdHeading">↪ 轉發訊息</span><button id="mClose" class="icon-btn" aria-label="關閉" type="button">&times;</button></div>
        <div class="modal-body">
          <label><input type="checkbox" id="fwdPair" /> 一併轉發這輪的提問與回覆</label>
          <div id="fwdPreview" tabindex="0"></div>
          <small>只轉發文字，圖片和附件本體不會帶入。加入後由你送出。</small>
          <input id="fwdNote" class="input" aria-label="轉發批註" placeholder="加一句批註（選填）" />
          <button type="button" id="fwdCollect">＋ 放入暫存區，切換對話後取回</button>
          <label for="fwdSearch">或直接放入指定對話的草稿</label>
          <input id="fwdSearch" type="search" class="input" placeholder="搜尋對話、模型或工作區" />
          <select id="fwdTarget" class="input" size="5" aria-label="目標對話"></select>
          <label id="fwdSave"><input type="checkbox" id="fwdFile"> 存到目標工作區，僅引用 Markdown 路徑（共用目錄內其他人可讀）</label>
        </div>
        <div class="modal-foot">
          <button id="mCancel" class="btn" type="button">取消</button>
          <button id="mGo" class="btn primary" type="button">加入指定對話</button>
        </div>
      </div>
    </div>
  `;
  const select=$("fwdTarget"), go=$("mGo"), collect=$("fwdCollect");
  const check=$("fwdPair"), file=$("fwdFile");
  check.checked=!!pair;
  check.parentElement.hidden=!pair;
  const preview=()=>{
    $("fwdPreview").textContent=check.checked ? pairText : singleText;
    $("fwdPreview").scrollTop=0;
  };
  check.onchange=preview;
  preview();
  $("mClose").onclick = $("mCancel").onclick = closeModal;
  $("mBackdrop").onclick = e => { if (e.target.id === "mBackdrop") closeModal(); };
  $("mBackdrop").onkeydown = e => { if(e.key==="Escape") closeModal(); };
  const chooseFile=()=>{
    const target=targets.get(select.value);
    go.disabled=!target || !!target.workspaceError;
    const noFile=go.disabled || target.provider==="strata" || !["127.0.0.1","localhost","[::1]"].includes(location.hostname);
    $("fwdSave").hidden=noFile;
    if(noFile) file.checked=false;
    collect.disabled=file.checked;
  };
  const search=()=>{
    const q=$("fwdSearch").value.trim().toLowerCase();
    const previous=q ? select.value : curKey;
    const groups=new Map();
    select.replaceChildren();
    for(const [key,x] of targets){
      const tag=({agy:"AGY",codex:"Codex",strata:"本地"})[x.provider] || x.provider;
      if(q && ![tag,x.title,key,x.model,x.wsName,x.category].join(" ").toLowerCase().includes(q)) continue;
      const group=key===curKey ? "目前對話" : x.pinned ? "置頂對話" : x.category || x.wsName || "其他對話";
      if(!groups.has(group)){
        const el=document.createElement("optgroup");
        el.label=group;
        groups.set(group,el);
      }
      const option=new Option("["+tag+"] "+(x.title || x.id),key);
      option.title=[x.title,x.model,x.wsName].filter(Boolean).join(" · ");
      option.disabled=!!x.workspaceError;
      groups.get(group).append(option);
    }
    for(const name of ["目前對話","置頂對話"]) {
      if(groups.has(name)) select.append(groups.get(name));
      groups.delete(name);
    }
    select.append(...groups.values());
    select.value=previous;
    if(!select.value) select.value=select.querySelector("option:enabled")?.value || "";
    if(!select.options.length) select.add(new Option("找不到符合的對話",""));
    chooseFile();
  };
  select.onchange=chooseFile;
  file.onchange=chooseFile;
  $("fwdSearch").oninput=search;
  search();
  $("fwdSearch").focus();
  collect.onclick=()=>{
    if(file.checked || sessKey(state.activeSession)!==curKey) return;
    const text=check.checked ? pairText : singleText;
    const note=$("fwdNote").value.trim();
    closeModal();
    bus.emit("shelf:quote",{text,note});
  };
  go.onclick = async () => {
    const targetKey = select.value;
    const targetSess = targets.get(targetKey);
    if (!targetSess || targetSess.workspaceError || sessKey(state.activeSession)!==curKey) return;
    const note = $("fwdNote").value.trim();
    let block=check.checked ? pairText : singleText;
    if ($("fwdFile").checked) {
      const controls=[go,select,file,check,collect,$("fwdNote"),$("fwdSearch")];
      for(const el of controls) el.disabled=true;
      try {
        const r=await apiPost("/api/sessions/"+targetSess.provider+"/"+encodeURIComponent(targetSess.id)+"/forward",
          {cwd:targetSess.cwd,text:block});
        if (!go.isConnected || sessKey(state.activeSession)!==curKey) {
          alert("已存檔，因切換對話未插入："+r.path);
          return;
        }
        block="轉發資料（僅供參考），請讀取工作區檔案："+r.path;
      } catch(error) {
        alert(error.message+"，可取消勾選改用全文。");
        return;
      } finally {
        if(go.isConnected) {
          for(const el of controls) el.disabled=false;
          chooseFile();
        }
      }
    }
    closeModal();
    if (targetKey !== sessKey(state.activeSession)) bus.emit("session:select", targetSess);
    if (targetKey === sessKey(state.activeSession)) bus.emit("composer:quote", { text: block, note });
    else alert("目標對話未開啟，沒有插入引文。");
  };
}

/* The question toolbar belongs to the full row, reply controls to the header. */
export function attachBubbleHoverControls(articleEl, metaEl, m, s, idx) {
  const key = sessKey(s);
  const fp = msgFingerprint(m, idx);
  articleEl.dataset.fp = fp;
  articleEl._pinRole = m.role;
  articleEl._legacyPin = msgFingerprint({...m, historyId:null, deliveryId:null}, idx);
  if (m.deliveryId) articleEl._legacyPin = "d:" + m.deliveryId;
  articleEl.dataset.msgIdx = String(idx);

  const reactWrap = document.createElement("div");
  reactWrap.className = "msg-reactions";
  const fallbackFps = [articleEl._legacyPin];
  if (m.deliveryId) fallbackFps.push(`d:${m.deliveryId}:${m.role}`);
  if (m.nativeTurnId) fallbackFps.push(`n:${m.nativeTurnId}:${m.role}`);
  renderReactionPills(reactWrap, key, fp, fallbackFps);
  articleEl._reactWrap = reactWrap;

  const bar = document.createElement("div");
  bar.className = "msg-hover-bar";
  bar.innerHTML = `
    <button type="button" class="mhb-btn mhb-react" data-act="react" title="貼上表情回應" aria-label="貼上表情回應">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.5 2.2 2.2 3.5 2.2s2.5-.7 3.5-2.2"/><circle cx="9" cy="10" r="1" fill="currentColor" stroke="none"/><circle cx="15" cy="10" r="1" fill="currentColor" stroke="none"/></svg>
    </button>
    <button type="button" class="mhb-btn mhb-reply" data-act="quote" title="引用並加入批註" aria-label="引用並加入批註">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>
    </button>
    <button type="button" class="mhb-btn mhb-copy" data-act="copy" title="複製文字" aria-label="複製文字">
      <svg class="mhb-ic-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
      <svg class="mhb-ic-ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="display:none"><polyline points="20 6 9 17 4 12"/></svg>
    </button>
    <button type="button" class="mhb-btn mhb-more" data-act="more" title="釘選／轉發／更多" aria-label="釘選／轉發／更多">
      <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5.5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="18.5" r="1.8"/></svg>
    </button>
  `;
  bar.onclick = async (e) => {
    e.stopPropagation();
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    const plain = String(articleEl._joinedText || m.text || m.thought || "").trim();
    closePop();

    if (act === "copy") {
      try {
        await navigator.clipboard.writeText(plain);
        const icCopy = btn.querySelector(".mhb-ic-copy");
        const icOk = btn.querySelector(".mhb-ic-ok");
        btn.classList.add("copied");
        if (icCopy) icCopy.style.display = "none";
        if (icOk) icOk.style.display = "block";
        setTimeout(() => {
          btn.classList.remove("copied");
          if (icCopy) icCopy.style.display = "block";
          if (icOk) icOk.style.display = "none";
        }, 1100);
      } catch {}
      return;
    }
    if (act === "quote") {
      bus.emit("composer:quote", { text: plain || "（圖片訊息）" });
      return;
    }
    if (act === "react") {
      activePop = picker(btn,key,fp,m,closePop);
      return;
    }
    if (act === "more") {
      const menu = document.createElement("div");
      menu.className = "ctx-menu";
      const pinned = isPinned(key, fp) || (m.historyId && getPins(key).some(p => p.historyId === m.historyId));
      const add = (label, fn) => {
        const mb = document.createElement("button");
        mb.type = "button";
        mb.textContent = label;
        mb.onclick = (ev) => { ev.stopPropagation(); closePop(); fn(); };
        menu.append(mb);
      };
      add(pinned ? "📌 取消釘選" : "📌 釘選訊息", () => togglePin(key, fp, m, idx));
      add("↪ 轉發訊息（預設雙方正文）", () => openForwardModal(m, idx));
      if (plain) add("✨ 隨堂解惑 (/btw)", () => bus.emit("local:explain", { text: plain, source: m.role === "user" ? "使用者訊息" : "助手回覆" }));
      if (plain) add("📋 複製全文", () => navigator.clipboard?.writeText(plain).catch(() => {}));
      document.body.appendChild(menu);
      const r = btn.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(innerWidth - 190, r.right - 175))}px`;
      menu.style.top = `${Math.max(8, Math.min(innerHeight - 160, r.bottom + 4))}px`;
      activePop = menu;
    }
  };
  if(m.role==="user") {
    articleEl.append(bar);
  } else {
    const rail = document.createElement("div");
    rail.className = "msg-hover-rail";
    rail.append(bar);
    articleEl.prepend(rail);
  }
}

/* ---------- Turn Minimap Ruler (Left Edge) + Hover Preview Card + Sticky Prompt ---------- */
function collectTurns(wrap) {
  const articles = [...wrap.querySelectorAll("article.msg")];
  const turns = [];
  for (const el of articles) {
    if (el.classList.contains("user")) {
      turns.push({ userEl: el, assistantEl: null });
    } else if (el.classList.contains("system")) {
      turns.push({ divider: el });
    } else if (el.classList.contains("assistant")) {
      const last = turns.at(-1);
      if (last?.userEl && !last.assistantEl) last.assistantEl = el;
      else turns.push({ userEl: null, assistantEl: el });
    }
  }
  return turns;
}

export function refreshChatNavigation() {
  const wrap = $("messages");
  if (!wrap) return;
  syncHistoryReactions(wrap);
  const turns = collectTurns(wrap);

  // 1. Rebuild Left Minimap Ticks
  if (minimapEl) {
    hideMinimapPreview();
    const enabled = localStorage.getItem("agy_v2_feat_minimap") !== "0";
    if (!enabled || turns.length < 2) {
      minimapEl.classList.add("hidden");
    } else {
      minimapEl.classList.remove("hidden");
      minimapEl.replaceChildren();
      // Keep each recent compression beside its command, even on a long page.
      const indices = new Set([0, turns.length-1]);
      for (let i=turns.length-1; i>0 && indices.size<=46; i--) {
        if (turns[i].divider) { indices.add(i-1); indices.add(i); }
      }
      const rest = turns.map((_, i)=>i).filter(i=>!indices.has(i));
      const count = Math.min(rest.length, 48-indices.size);
      for (let i=0; i<count; i++) indices.add(rest[Math.floor(i*rest.length/count)]);
      const picked = [...indices].sort((a,b)=>a-b);

      for (const ti of picked) {
        const t = turns[ti];
        const anchor = t.divider || t.userEl || t.assistantEl;
        const tick = document.createElement("button");
        tick.type = "button";
        tick.className = "mm-tick";
        tick.dataset.ti = String(ti);
        tick.setAttribute("aria-label", `第 ${ti + 1} 回合`);

        if (t.divider) {
          tick.classList.add("mm-divider");
          tick.setAttribute("aria-label", t.divider.textContent);
        }
        tick.onfocus = tick.onmouseenter = () => showMinimapPreview(tick, t, ti + 1);
        tick.onblur = hideMinimapPreview;
        tick.onmouseleave = () => hideMinimapPreview();
        tick.onclick = () => {
          hideMinimapPreview();
          if (!t.divider && ti === turns.length - 1) {
            wrap.scrollTop = wrap.scrollHeight;
            autoFollow = true;
          } else {
            autoFollow = false;
            anchor?.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        };
        minimapEl.append(tick);
      }
    }
  }

  updateViewportTrackers(turns);
  syncPinsUi();
}

function showMinimapPreview(tickEl, turn, num) {
  if (!minimapTipEl) return;
  const uTxt = turn.divider?.textContent || turn.userEl?.querySelector(".msg-bubble")?.textContent?.trim().replace(/\s+/g, " ") ||
    (turn.userEl ? "［圖片 / 附件］" : "（系統／續接回合）");
  const aTxt = turn.assistantEl?.querySelector(".reply-text, .msg-bubble")?.textContent?.trim().replace(/\s+/g, " ") || "(等待或無文字回覆)";
  const meta = (turn.userEl || turn.assistantEl)?.querySelector(".msg-meta");
  const metaTxt = meta?.querySelector(".msg-start-time, .msg-live-clock")?.textContent || meta?.firstChild?.textContent || "";
  const timeMatch = metaTxt.match(/\b(\d{1,2}:\d{2})\b/);
  const timeStr = timeMatch ? timeMatch[1] : "";

  minimapTipEl.innerHTML = `
    <div class="mm-tip-head">
      <strong class="mm-tip-q">${escHtml(uTxt.slice(0, 42))}${uTxt.length > 42 ? "…" : ""}</strong>
      <span class="mm-tip-num">#${num}${timeStr ? " " + escHtml(timeStr) : ""}</span>
    </div>
    <div class="mm-tip-a">${escHtml(aTxt.slice(0, 64))}${aTxt.length > 64 ? "…" : ""}</div>
  `;
  if (turn.divider) minimapTipEl.querySelector(".mm-tip-a").remove();
  minimapTipEl.classList.remove("hidden");
  const r = tickEl.getBoundingClientRect();
  minimapTipEl.style.left = `${Math.round(r.right + 10)}px`;
  minimapTipEl.style.top = `${Math.max(56, Math.min(innerHeight - 90, Math.round(r.top - 12)))}px`;
}

function hideMinimapPreview() {
  minimapTipEl?.classList.add("hidden");
}

function updateViewportTrackers(cachedTurns = null) {
  const wrap = $("messages");
  if (!wrap) return;
  const distBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;

  // Jump-to-bottom / Live Auto-follow pill
  if (jumpBtnEl) {
    const s = state.activeSession;
    const streaming = !!(s && getRun(sessKey(s)).streaming);
    if (!autoFollow && distBottom > 2) {
      jumpBtnEl.classList.remove("hidden");
      jumpBtnEl.classList.toggle("live", streaming);
      jumpBtnEl.textContent = streaming ? "↓ 最新進度 · 自動跟隨" : "↓ 回到底部";
    } else {
      jumpBtnEl.classList.add("hidden");
    }
  }

  const turns = cachedTurns || collectTurns(wrap);
  const wrapRect = wrap.getBoundingClientRect();

  // Highlight active tick on minimap
  if (minimapEl && !minimapEl.classList.contains("hidden") && turns.length) {
    let activeIdx = turns.length - 1;
    for (let i = 0; i < turns.length; i++) {
      const el = turns[i].divider || turns[i].assistantEl || turns[i].userEl;
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom > wrapRect.top + 80) { activeIdx = i; break; }
    }
    const ticks = [...minimapEl.children];
    const closest = ticks.reduce((best,b)=>!best || Math.abs(b.dataset.ti-activeIdx)<Math.abs(best.dataset.ti-activeIdx)?b:best,null);
    for (const btn of ticks) btn.classList.toggle("active", btn===closest);
  }

  // Sticky User Prompt Bar when reading a tall assistant reply
  if (stickyEl) {
    if (localStorage.getItem("agy_v2_feat_sticky") === "0") {
      stickyEl.classList.add("hidden");
      return;
    }
    let stickyTurn = null;
    for (const t of turns) {
      if (!t.userEl || !t.assistantEl) continue;
      const ur = t.userEl.getBoundingClientRect();
      const ar = t.assistantEl.getBoundingClientRect();
      if (ur.bottom < wrapRect.top + 8 && ar.bottom > wrapRect.top + 130) {
        stickyTurn = t;
      }
    }
    if (stickyTurn) {
      const bubble = stickyTurn.userEl.querySelector(".msg-bubble");
      const count = bubble?.querySelectorAll(".image-preview").length || 0;
      const content=bubble?.querySelector(".user-question");
      const prompt=[...(content?.childNodes||[])].filter(n=>n.nodeType===Node.TEXT_NODE)
        .map(n=>n.data).join(" ").trim();
      const question=(prompt || content?.querySelector(".sent-text-file summary strong")?.textContent || "")
        .slice(0,512).replace(/\s+/g," ");
      const txt = [count ? "🖼 ×" + count : "", question].filter(Boolean).join(" ");
      if (txt) {
        stickyEl.classList.remove("hidden");
        stickyEl.querySelector(".sp-text").textContent = txt.slice(0, 96) + (txt.length > 96 ? "…" : "");
        stickyEl.onclick = () => stickyTurn.userEl.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        stickyEl.classList.add("hidden");
      }
    } else {
      stickyEl.classList.add("hidden");
    }
  }
}

export function initBubbleNav() {
  const mainEl = $("viewHost");
  const wrap = $("messages");
  if (!mainEl || !wrap) return;

  // Wrap floating overlays cleanly inside main viewHost without changing #messages flex layout!
  mainEl.classList.add("has-chat-overlays");

  // Topbar 📌 button
  const topRight = document.querySelector(".tb-right");
  if (topRight && !$("pinTopBtn")) {
    const pb = document.createElement("button");
    pb.id = "pinTopBtn";
    pb.type = "button";
    pb.className = "btn sm hidden";
    pb.setAttribute("aria-expanded","false");
    pb.setAttribute("aria-controls","pinnedCapsule");
    pb.onclick=()=>{
      if(!pinCapsuleEl.classList.contains("hidden")) return closePins();
      pinCapsuleEl.classList.remove("hidden");
      pinCapsuleEl.signature=null;
      pb.setAttribute("aria-expanded","true");
      syncPinsUi();
      const r=pb.getBoundingClientRect();
      pinCapsuleEl.style.top=Math.min(r.bottom+6,innerHeight*0.48)+"px";
      pinCapsuleEl.style.right=Math.max(8,Math.min(innerWidth-r.right,innerWidth-pinCapsuleEl.offsetWidth-8))+"px";
    };
    document.addEventListener("click",e=>{
      if(!e.composedPath().includes(pinCapsuleEl) && !pb.contains(e.target)) closePins();
    });
    document.addEventListener("keydown",e=>{if(e.key==="Escape")closePins();});
    $("compactBtn").after(pb);
  }

  // Sticky prompt bar
  stickyEl = document.createElement("div");
  stickyEl.id = "stickyPromptBar";
  stickyEl.className = "sticky-prompt-bar hidden";
  stickyEl.innerHTML = `<span class="sp-tag">💬 本輪提問</span><span class="sp-text"></span><span class="sp-go">↑ 回到提問</span>`;
  mainEl.append(stickyEl);

  // Pinned message floating capsule (top-right of chat area)
  pinCapsuleEl = document.createElement("div");
  pinCapsuleEl.id = "pinnedCapsule";
  pinCapsuleEl.className = "pin-list-panel hidden";
  document.body.append(pinCapsuleEl);

  // Left-edge Turn Minimap Ruler + Floating Hover Card
  minimapEl = document.createElement("nav");
  minimapEl.id = "turnMinimap";
  minimapEl.className = "turn-minimap hidden";
  minimapEl.setAttribute("aria-label", "對話回合快速跳轉");
  mainEl.append(minimapEl);

  minimapTipEl = document.createElement("div");
  minimapTipEl.className = "mm-preview-card hidden";
  document.body.append(minimapTipEl);

  // Bottom-right Jump-to-latest / Auto-follow button
  jumpBtnEl = document.createElement("button");
  jumpBtnEl.id = "jumpBottomBtn";
  jumpBtnEl.type = "button";
  jumpBtnEl.className = "jump-bottom-btn hidden";
  jumpBtnEl.textContent = "↓ 回到底部";
  jumpBtnEl.onclick = () => {
    autoFollow = true;
    wrap.scrollTop = wrap.scrollHeight;
  };
  mainEl.append(jumpBtnEl);

  // Keep floating overlays dynamically aligned above #composer and below .topbar regardless of height!
  const syncOverlayOffsets = () => {
    const tb = mainEl.querySelector(".topbar");
    const cp = $("composer");
    if (tb) document.body.style.setProperty("--pin-orb-y", (tb.offsetHeight + 6) + "px");
    if (tb) mainEl.style.setProperty("--topbar-total-h", `${tb.offsetHeight}px`);
    if (cp) mainEl.style.setProperty("--composer-total-h", `${cp.offsetHeight}px`);
  };
  syncOverlayOffsets();
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(syncOverlayOffsets);
    const tb = mainEl.querySelector(".topbar");
    const cp = $("composer");
    if (tb) ro.observe(tb);
    if (cp) ro.observe(cp);
  }
  window.addEventListener("resize", syncOverlayOffsets);

  // A stream update can arrive between an input event and the browser's scroll.
  // Disengage before repaint, even for a one-notch wheel or trackpad gesture.
  let raf = 0, touchY = null;
  const pause = () => {
    if (wrap.scrollHeight > wrap.clientHeight) autoFollow = false;
  };
  wrap.addEventListener("wheel", e => {
    if (!e.ctrlKey && e.deltaY < 0) pause();
  }, {passive:true});
  wrap.addEventListener("touchstart", e => {
    touchY = e.touches[0]?.clientY;
  }, {passive:true});
  wrap.addEventListener("touchmove", e => {
    const y = e.touches[0]?.clientY;
    if (e.touches.length === 1 && y > touchY) pause();
    touchY = y;
  }, {passive:true});
  wrap.addEventListener("scroll", () => {
    const dist = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;
    autoFollow = dist <= 2;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      updateViewportTrackers();
    });
  }, { passive: true });

  document.addEventListener("click", closePop);
  bus.on("session:removed", sess => {
    loadedPins.delete(sessKey(sess));
    imported.delete(sessKey(sess));
    for (const storageKey of [PINS_KEY, "agy_v2_reactions_v1"]) {
      const map = loadJsonMap(storageKey);
      delete map[sessKey(sess)];
      saveJsonMap(storageKey, map);
    }
  });
  bus.on("session:select", () => {
    autoFollow = true;
    closePins();
    hideMinimapPreview();
    setTimeout(() => refreshChatNavigation(), 30);
  });
  bus.on("settings:changed", () => refreshChatNavigation());
}
