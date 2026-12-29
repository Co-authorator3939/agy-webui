import { $, apiGet, apiPost, bus, sessKey, state } from "./api.js";

const starter = ["👍","❤️","😂","👀","🎉","💡","❓"];
const quick = ["❤️","👍","😂","🎉","👀","💡","❓"];
const pending = new Map();
const revisions = new Map(), writes = new Map();
let scanning;
const segmenter = new Intl.Segmenter("zh", {granularity:"grapheme"});
const storage = "agy_v2_reactions_v1";
let queue = Promise.resolve(), pop, edit, note, range;
const active = () => sessKey(state.activeSession);
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function extract(text, manual=false) {
  if (!text || text.length > 8000) return [];
  if (!manual) {
    text = text.replace(/^\[系統狀態[^\n]*\n+---\s*/u,"")
      .replace(/\[(?:☺|↩|↪|🛡️)[^\n]*\][\s\S]*?\[\/(?:☺|↩|↪|🛡️)\]|```[\s\S]*?```/gu,"")
      .replace(/^\s*>.*$/gm,"").trim();
    if (text.length > 240 || /^\s*(?:#{1,6}\s|---+|[-*]\s+\*\*|\|[^|\n]+\|)/m.test(text)) return [];
  }
  const found = new Set();
  for (const {segment} of segmenter.segment(text)) {
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(segment)) found.add(segment);
    if (found.size >= 120) break;
  }
  return [...found];
}
const trayKey = key => "agy.tray." + key.split(":")[0];
const tray = key => read(trayKey(key), starter);
const reactions = key => read(storage, {})[key] || {};
function sync(key, operation) {
  const [provider,sid] = key.split(":");
  const rev=(revisions.get(provider)||0)+1;
  revisions.set(provider,rev);
  if(operation?.action==="react") writes.set(key,rev);
  queue = queue.then(async()=>{
    if (!sid) return;
    const data = operation ? await apiPost("/api/emojis",{provider,sid,...operation}) :
      await apiGet("/api/emojis?" + new URLSearchParams({provider,sid}));
    if(revisions.get(provider)===rev) {
      const changed=JSON.stringify(tray(key))!==JSON.stringify(data.emojis);
      save(trayKey(key),data.emojis);
      if(changed && active()===key && pop?.matches(":popover-open") && !pop.picked) grid();
    }
    if (!operation && (writes.get(key)||0)<rev) {
      const all = read(storage,{});
      all[key] = {...all[key], ...data.reactions};
      save(storage,all);
      if (key === active()) refresh();
    }
  }).catch(()=>{ if (key===active()) $("emojiBtn").title="表情同步失敗，請確認新版服務已啟動"; });
  return queue;
}
function change(key, action, items, render=true) {
  if (!key || !items.length) return;
  const prev = tray(key);
  const next = action==="remove" ? prev.filter(x=>!items.includes(x)) :
    [...new Set(action==="merge" ? [...prev,...items] : [...items,...prev])].slice(0,120);
  save(trayKey(key),next);
  if (render && active()===key) grid();
  sync(key,{action,items});
}
function button(text,fn,title=text) {
  const b = document.createElement("button");
  b.type="button";
  b.textContent=text;
  b.title=title;
  b.onmousedown=e=>e.preventDefault();
  b.onclick=e=>{ e.stopPropagation(); fn(); };
  return b;
}
function grid() {
  const list = tray(active());
  $("epCount").textContent=list.length;
  $("epEdit").textContent=edit?"完成":"整理";
  $("epGrid").classList.toggle("editing",edit);
  $("epGrid").replaceChildren(...list.map(em=>{
    const remove=()=>change(active(),"remove",[em]);
    const b=button(em,()=>{
      if (edit) return remove();
      if (note?.isConnected && $("promptInput").contains(note)) {
        note.focus();
        note.setRangeText(em,note.selectionStart,note.selectionEnd,"end");
        note.dispatchEvent(new Event("input",{bubbles:true}));
      } else {
        if (range && $("promptInput").contains(range.commonAncestorContainer)) {
          $("promptInput").focus();
          const sel=getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
        bus.emit("composer:insertText",em);
        rememberCursor();
      }
      pop.picked=true;
      change(active(),"add",[em],false);
      b.animate([{transform:"scale(.82)"},{transform:"scale(1.15)"},{transform:"none"}],180);
    },edit?"移除 "+em:"插入 "+em+"（右鍵移除）");
    b.oncontextmenu=e=>{ e.preventDefault(); remove(); };
    return b;
  }));
  $("epGrid").classList.toggle("empty",!list.length);
  if (!list.length) $("epGrid").textContent="貼上表情就能收藏";
}
function rememberCursor() {
  const sel=getSelection();
  if (sel.rangeCount && $("promptInput").contains(sel.getRangeAt(0).commonAncestorContainer))
    range=sel.getRangeAt(0).cloneRange();
}
function position() {
  const r=$("emojiBtn").getBoundingClientRect();
  pop.style.left=Math.max(6,Math.min(innerWidth-pop.offsetWidth-6,r.right-pop.offsetWidth))+"px";
  pop.style.bottom=Math.max(6,innerHeight-r.top+6)+"px";
  pop.style.maxHeight=Math.max(110,r.top-14)+"px";
}
export function emojiMenu() {
  pop=document.createElement("div");
  pop.className="emoji-menu";
  pop.popover="auto";
  pop.innerHTML='<header>我的表情 <span id="epCount"></span><button id="epHistory" title="從本對話的使用者訊息及反應補回，保留現有收藏">補回歷史</button><button id="epEdit">整理</button><button id="epClose" aria-label="關閉">×</button></header><input id="epAdd" maxlength="8000" placeholder="貼上新表情，支援一次收藏多個"><div id="epGrid"></div><small id="epHint">可連續點選，右鍵移除</small>';
  document.body.append(pop);
  const bar=document.createElement("div");
  bar.id="epPending";
  $("promptInput").before(bar);
  $("promptInput").addEventListener("focusin",e=>{note=e.target.closest(".iqc-note-input");});
  $("emojiBtn").onmousedown=e=>{rememberCursor();e.preventDefault();};
  $("emojiBtn").onclick=()=>{
    if (pop.matches(":popover-open")) return pop.hidePopover();
    if(document.activeElement.matches(".iqc-note-input")) note=document.activeElement;
    else if(document.activeElement===$("promptInput")) note=null;
    edit=false;
    pop.picked=false;
    if(!scanning) $("epHint").textContent="可連續點選，右鍵移除";
    grid();
    pop.showPopover();
    position();
    $("epGrid").scrollTop=0;
  };
  window.addEventListener("resize",()=>{if(pop.matches(":popover-open")) position();});
  pop.onmousedown=e=>{if(e.target!==$("epAdd")) e.preventDefault();};
  $("epClose").onclick=()=>pop.hidePopover();
  $("epEdit").onclick=()=>{edit=!edit;grid();};
  $("epAdd").oninput=e=>{
    const items=extract(e.target.value,true);
    if(items.length){change(active(),"add",items);e.target.value="";}
  };
  const scanAllBtn=document.createElement("button");
  scanAllBtn.title="掃描本引擎的所有對話";
  scanAllBtn.textContent="全串";
  $("epHistory").after(scanAllBtn);
  scanAllBtn.onclick=()=>{if(scanning || confirm("從目前引擎各對話的使用者文字補回表情？最多 120 個。"))scanHistory(true);};
  $("epHistory").onclick=()=>scanHistory(false);
  async function scanHistory(allHistory){
    if(scanning) return scanning.abort();
    const s=state.activeSession, key=active(), b=$("epHistory");
    if(!s) return;
    const sources=[s];
    if (allHistory) {
      for (const w of state.workspaces) for(const other of w.sessions||[]){
        if(other.provider===s.provider && other.id!==s.id && !other.workspaceError) sources.push(other);
      }
    }
    const controller=scanning=new AbortController();
    b.textContent="停止掃描";
    try {
      const items=new Set(Object.values(reactions(key)).flat());
      let count=0;
      for(const source of sources){
      if(items.size>=120) break;
      let before="";
      do {
        const data=await apiPost("/api/emojis",{provider:source.provider,sid:source.id,cwd:source.cwd,action:"history",before},controller.signal);
        if(key!==active() || controller.signal.aborted) return;
        for(const text of data.texts) for(const em of extract(text)) items.add(em);
        count+=data.texts.length;
        $("epHint").textContent="已核對 "+count+" 則使用者訊息";
        before=data.nextCursor;
      } while(before && items.size<120);
      }
      change(key,"merge",[...items].slice(0,120));
      $("epHint").textContent="已合併表情，保留原有收藏";
    } catch { $("epHint").textContent=controller.signal.aborted?"已停止掃描":"讀取失敗，請稍後再試"; }
    finally {scanning=null;b.textContent="補回歷史";}
  };
  bus.on("delivery:accepted",({s,payload})=>{
    const key=sessKey(s);
    if(payload.command || payload.text?.startsWith("/")) return;
    change(key,"add",extract(payload.text),false);
    for(const id of payload.reactionIds || []) pending.get(key)?.delete(id);
    if(key===active()) drawPending();
  });
  window.addEventListener("storage",e=>{if(e.key===storage) refresh();});
  window.addEventListener("focus",()=>sync(active()));
}
export function openEmojis(key) {
  scanning?.abort();
  note=range=null;
  pop?.hidePopover();
  if($("epAdd")) $("epAdd").value="";
  drawPending();
  if(key) sync(key);
}
function refresh(){
  for(const el of document.querySelectorAll("#messages .msg-reactions")) el.redraw?.();
  drawPending();
}
function toggle(key,fp,em,m){
  const all=read(storage,{});
  const map=all[key]??={};
  const arr=map[fp]??=[];
  if(!pending.has(key)) pending.set(key,new Map());
  const bucket=pending.get(key);
  if(arr.includes(em)){
    arr.splice(arr.indexOf(em),1);
    for(const [id,it] of bucket) if(it.fp===fp && it.em===em) bucket.delete(id);
  } else {
    if(arr.length>=12) return;
    arr.push(em);
    const author=m.role==="user"?"Master":m.model || key.split(":")[0];
    const text=String(m.text||"").replace(/\s+/g," ").slice(0,48)||"圖片或附件";
    bucket.set(crypto.randomUUID(),{fp,em,label:author+"："+text});
  }
  save(storage,all);
  sync(key,{action:"react",fp,items:[...arr]});
  refresh();
}
function drawPending(){
  if(!$("epPending")) return;
  const key=active(), items=[...(pending.get(key)?.values()||[])];
  $("epPending").replaceChildren();
  if(items.length) $("epPending").append("下次送出時附上 ",...items.map(it=>
    button(it.em+" "+it.label.slice(0,18)+" ×",()=>toggle(key,it.fp,it.em),it.label+"（取消）")));
}
export function attachReactions(key,payload){
  const items=pending.get(key);
  if(!items?.size || payload.text?.startsWith("/") || payload.draftId) return;
  const groups=new Map();
  for(const it of items.values()){
    if(!groups.has(it.fp)) groups.set(it.fp,{label:it.label,list:[]});
    groups.get(it.fp).list.push(it.em);
  }
  payload.reactionIds=[...items.keys()];
  payload.reactionBlock=["[☺ 表情反應]",...[...groups.values()].map(g=>"- Master 對「"+g.label+"」按了 "+g.list.join(" ")),"[/☺]",""].join("\n");
}
export function renderReactionPills(el,key,fp,extraFps=[]){
  el.redraw=()=>{
    const map=reactions(key);
    const merged=new Set(map[fp]||[]);
    for(const alt of extraFps) if(alt && alt!==fp) for(const em of map[alt]||[]) merged.add(em);
    for(const em of el._historyEmojis||[]) merged.add(em);
    el.replaceChildren(...[...merged].map(em=>{
      const b=button(em,()=>{
        if(el._historyEmojis?.includes(em) && !(map[fp]||[]).includes(em)){
          el._historyEmojis=el._historyEmojis.filter(x=>x!==em);
          el.redraw();
          return;
        }
        toggle(key,fp,em);
      },`已按 ${em}（點擊取消）`);
      b.className="msg-react-pill";
      return b;
    }));
  };
  el.redraw();
}
export function picker(btn,key,fp,m,close){
  const box=document.createElement("div");
  box.className="ctx-menu react-picker";
  const selected=reactions(key)[fp]||[];
  const make=em=>{
    const b=button(em,()=>{close();toggle(key,fp,em,m);},selected.includes(em)?"取消反應":"下次發話告知對方");
    b.setAttribute("aria-pressed",selected.includes(em));
    return b;
  };
  const more=document.createElement("div");
  more.hidden=true;
  const place=()=>{
    const r=btn.getBoundingClientRect();
    box.style.left=Math.max(6,Math.min(innerWidth-box.offsetWidth-6,r.right-box.offsetWidth))+"px";
    box.style.top=Math.max(6,Math.min(innerHeight-box.offsetHeight-6,r.bottom+4))+"px";
  };
  box.append(...quick.map(make),button("＋",()=>{more.hidden=!more.hidden;place();},"更多表情"),more);
  more.replaceChildren(...[...new Set([...tray(key),..."👍👏🔥✨💜🐾👀😂🤣😮😠💖",...selected])].filter(x=>!quick.includes(x)).map(make));
  document.body.append(box);
  place();
  return box;
}

const INLINE_REACT_BLOCK_RE = /^\[(?:☺\uFE0F?|😀)\s*表情反應\]\r?\n([\s\S]*?)\r?\n\[\/(?:☺\uFE0F?|😀)\](?:\r?\n)*/;

export function parseReactionHeader(raw) {
  const s = String(raw || "");
  const m = s.match(INLINE_REACT_BLOCK_RE);
  if (!m) return null;
  const items = [];
  for (const ln of m[1].split(/\r?\n/).map(v => v.trim()).filter(Boolean)) {
    const rm = ln.match(/^(?:-\s*)?Master\s*對「(.+)」按了\s*(.+)$/);
    if (rm) items.push({ targetText: rm[1].trim(), emoji: rm[2].trim(), rawLine: ln });
    else items.push({ targetText: ln.replace(/^-\s*/, ""), emoji: "✨", rawLine: ln });
  }
  return { items, body: s.slice(m[0].length) };
}

function findReactionTargetMsg(bubble, targetText) {
  const cur = bubble?.closest?.(".msg");
  if (!cur) return null;
  const cleaned = String(targetText || "").replace(/^[^：:\n]{1,48}[：:]\s*/, "").replace(/\s+/g, " ").trim();
  const needle = cleaned.slice(0, 20);
  if (!needle) return null;
  let prev = cur.previousElementSibling;
  while (prev) {
    if (prev.classList?.contains("msg")) {
      const txt = (prev.textContent || "").replace(/\s+/g, " ");
      if (txt.includes(needle)) return prev;
    }
    prev = prev.previousElementSibling;
  }
  return null;
}

export function renderReactionCard(items, bubble) {
  const card = document.createElement("div");
  card.className = "msg-react-ref";
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "mrr-react-line";
    row.title = `對「${it.targetText}」按了 ${it.emoji}`;
    row.dataset.targetText = it.targetText;
    row.dataset.emojis = it.emoji;
    const em = document.createElement("span");
    em.className = "mrr-react-em";
    em.textContent = it.emoji;
    const txt = document.createElement("span");
    txt.className = "mrr-react-txt";
    txt.textContent = `對「${it.targetText}」`;
    row.append(em, txt);
    row.onclick = () => {
      const tgt = findReactionTargetMsg(bubble, it.targetText);
      if (!tgt) return;
      tgt.scrollIntoView({ behavior: "smooth", block: "center" });
      tgt.classList.remove("pin-flash");
      void tgt.offsetWidth;
      tgt.classList.add("pin-flash");
      setTimeout(() => tgt.classList.remove("pin-flash"), 1600);
    };
    card.append(row);
  }
  return card;
}

export function syncHistoryReactions(wrap) {
  if (!wrap) return;
  const collected = new Map();
  for (const row of wrap.querySelectorAll(".msg.user .msg-react-ref .mrr-react-line")) {
    const tgt = findReactionTargetMsg(row, row.dataset.targetText || "");
    if (!tgt || !tgt._reactWrap) continue;
    const list = collected.get(tgt._reactWrap) || new Set();
    const parts = String(row.dataset.emojis || "").trim().split(/\s+/).filter(Boolean);
    for (const em of parts) list.add(em);
    collected.set(tgt._reactWrap, list);
  }
  for (const [reactWrap, set] of collected) {
    const next = [...set];
    if (JSON.stringify(reactWrap._historyEmojis || []) !== JSON.stringify(next)) {
      reactWrap._historyEmojis = next;
      reactWrap.redraw?.();
    }
  }
}
