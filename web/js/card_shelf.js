import { $, bus, getRun, sessKey, state } from "./api.js";
import { buildQuoteChip } from "./annotator.js";
import { retargetAttachment } from "./attachments.js";

const CARD=".inline-img-chip,.inline-quote-chip";
const around=(node,after)=>{
  const r=document.createRange();
  r.selectNode(node);
  r.collapse(!after);
  return r;
};
function endOf(box) {
  const r=document.createRange();
  r.selectNodeContents(box);
  r.collapse(false);
  return r;
}

// Only accept live DOM nodes from this tab. External files still use chat.js.
export function initCardShelf(ed) {
  const shelf=$("cardShelf"), items=$("shelfItems"), toggle=$("shelfToggle");
  const boxes=[ed,items];
  let drag=null;
  function open(show) {
    shelf.hidden=!show;
    toggle.setAttribute("aria-expanded",String(show));
  }
  toggle.onclick=()=>open(shelf.hidden);
  $("shelfClose").onclick=()=>open(false);
  const canMove=()=>{
    const s=state.activeSession;
    if(!s || s.workspaceError) return false;
    const r=getRun(sessKey(s));
    return !(r.sending || r.pending || r.preparingFiles || r.restoring);
  };
  function move(card,box,range=endOf(box),batch=false) {
    if(!canMove() || !boxes.some(b=>b.contains(card)) || !box.contains(range.startContainer) || card.contains(range.startContainer)) return;
    if(box===ed && items.contains(card)) {
      try { retargetAttachment(card,state.activeSession); }
      catch(err) { if(!batch) alert(err.message); return; }
    }
    const anchor=card.nextSibling;
    if(anchor?.nodeType===Node.TEXT_NODE && anchor.data==="\u200B") anchor.remove();
    card.remove();
    range.insertNode(card);
    if(box===ed) {
      const next=document.createTextNode("\u200B");
      card.after(next);
      if (!batch) {
        ed.focus({preventScroll:true});
        window.getSelection()?.collapse(next,1);
      }
    } else open(true);
    if(batch) return;
    card.scrollIntoView({block:"nearest",inline:"nearest"});
    ed.dispatchEvent(new Event("input",{bubbles:true}));
  }

  function moveAll(from,to) {
    if(!canMove()) { alert("請先開啟可用的對話，並等候送出或附件處理完成。"); return; }
    for(const card of from.querySelectorAll(CARD)) move(card,to,endOf(to),true);
    ed.dispatchEvent(new Event("input",{bubbles:true}));
    to.scrollTop=to.scrollHeight;
    if(to===ed) {
      ed.focus({preventScroll:true});
      window.getSelection()?.collapse(ed,ed.childNodes.length);
      if(items.childElementCount) alert("有附件無法用於這個對話，已留在暫存區。");
    }
  }
  $("shelfStore").onclick=()=>moveAll(ed,items);
  $("shelfTake").onclick=()=>moveAll(items,ed);

  $("shelfTarget").onclick=()=>{
    const d=document.createElement("dialog");
    d.className="library-box";
    d.innerHTML='<header><strong>將暫存卡片移至其他草稿</strong><button class="btn sm">取消</button></header><p>留在原對話的文字不會帶走。移入後請自行確認送出。</p><input type="search" class="input" placeholder="搜尋對話或分類"><div class="skill-list"></div>';
    d.querySelector("button").onclick=()=>d.close();
    const input=d.querySelector("input"), list=d.querySelector(".skill-list");
    input.oninput=()=>{
      list.replaceChildren();
      for(const ws of state.workspaces) for(const s of ws.sessions||[]){
        if(s.archived || s.workspaceError || sessKey(s)===sessKey(state.activeSession))continue;
        const label=[({agy:"AGY",codex:"Codex",strata:"本地模型"})[s.provider],s.category,ws.name,s.title].filter(Boolean).join(" · ");
        if(!label.toLowerCase().includes(input.value.trim().toLowerCase()))continue;
        const b=document.createElement("button");
        b.className="btn shelf-destination";
        b.textContent=label;
        b.onclick=()=>{
          d.close();
          bus.emit("session:select",s);
          if(sessKey(state.activeSession)===sessKey(s))moveAll(items,ed);
        };
        list.append(b);
      }
      if(!list.childElementCount)list.textContent="找不到可用的其他對話";
    };
    d.onclose=()=>d.remove();
    document.body.append(d);
    input.oninput();
    d.showModal();
    input.focus();
  };
  bus.on("shelf:quote",({text,note})=>{
    const chip=buildQuoteChip(text,note);
    items.append(chip);
    open(true);
    chip.scrollIntoView({block:"nearest"});
  });

  function refresh() {
    const n=items.querySelectorAll(CARD).length;
    $("shelfStore").disabled=!ed.querySelector(CARD);
    $("shelfTake").disabled=!n;
    $("shelfTarget").disabled=!n;
    $("shelfCount").textContent=n;
    toggle.textContent="暫存區"+(n?" · "+n:"");
    for(const box of boxes) for(const card of box.querySelectorAll(CARD)) {
      let handle=card.querySelector(".card-grip");
      if(!handle) {
        handle=document.createElement("button");
        handle.type="button";
        handle.className="card-grip";
        handle.textContent="⠿";
        const row=card.querySelector(".iqc-quote") || card;
        row.prepend(handle);
        handle.onclick=()=>move(card,ed.contains(card)?items:ed);
        handle.onkeydown=e=>{
          if(!e.altKey || !["ArrowLeft","ArrowRight"].includes(e.key)) return;
          e.preventDefault();
          const parent=ed.contains(card)?ed:items;
          const cards=[...parent.querySelectorAll(CARD)];
          const after=e.key==="ArrowRight";
          const next=cards[cards.indexOf(card)+(after?1:-1)];
          if(next) move(card,parent,around(next,after));
          handle.focus();
        };
      }
      const action=box===ed?"⠿":"⠿ 取回";
      if(handle.textContent!==action) handle.textContent=action;
      handle.title="移動卡片 · 拖曳排序，或按 Alt + ← / →。點一下"+(box===ed?"放入暫存區":"放回輸入框");
      handle.setAttribute("aria-label",handle.title);
    }
  }
  const observer=new MutationObserver(refresh);
  for(const box of boxes) observer.observe(box,{childList:true,subtree:true});
  refresh();

  // Hit-test before touching the DOM so drops in text split exactly at the caret.
  function destination(x,y) {
    const el=document.elementFromPoint(x,y);
    if(toggle.contains(el) || (shelf.contains(el) && !items.contains(el))) return {box:items,range:endOf(items),rect:el.getBoundingClientRect()};
    const box=boxes.find(b=>b.contains(el));
    if(!box) return null;
    const other=el.closest(CARD);
    if(other) {
      const rect=other.getBoundingClientRect();
      const after=x>rect.left+rect.width/2;
      return {box,range:around(other,after),rect:{left:after?rect.right:rect.left,top:rect.top,height:rect.height}};
    }
    const pos=document.caretPositionFromPoint?.(x,y);
    let range;
    if(pos) {
      range=document.createRange();
      range.setStart(pos.offsetNode,pos.offset);
      range.collapse(true);
    } else range=document.caretRangeFromPoint?.(x,y);
    if(box===items || !range || !box.contains(range.startContainer) ||
       range.startContainer.parentElement?.closest(CARD)) range=endOf(box);
    let rect=range.getBoundingClientRect();
    if(!rect.height) rect={left:x,top:y-10,height:20};
    return {box,range,rect};
  }
  function finish() {
    if(!drag) return;
    drag.ghost?.remove();
    drag.mark?.remove();
    drag.card.classList.remove("card-moving");
    toggle.classList.remove("drop-here");
    drag=null;
  }
  function start(e) {
    if(drag || e.button!==0 || !e.isPrimary || !canMove()) return;
    const card=e.target.closest(CARD);
    if(!card || e.target.closest("input,textarea,button:not(.card-grip):not(.attachment-label)")) return;
    if(e.pointerType!=="mouse" && !e.target.closest(".card-grip")) return;
    drag={card,id:e.pointerId,x:e.clientX,y:e.clientY};
  }
  for(const box of boxes) {
    box.addEventListener("pointerdown",start);
    box.addEventListener("dragstart",e=>{if(e.target.closest(CARD)) e.preventDefault();});
  }
  document.addEventListener("pointermove",e=>{
    if(!drag || e.pointerId!==drag.id) return;
    const {card,x,y}=drag;
    if(!drag.ghost) {
      if(Math.hypot(e.clientX-x,e.clientY-y)<5) return;
      if(!card.isConnected) { finish(); return; }
      card.setPointerCapture(e.pointerId);
      const ghost=drag.ghost=document.createElement("div");
      ghost.className="card-ghost";
      ghost.textContent=card.querySelector(".iqc-snippet,.attachment-label")?.textContent.slice(0,70) || "移動卡片";
      const mark=drag.mark=document.createElement("div");
      mark.className="card-insert-mark";
      document.body.append(ghost,mark);
      card.classList.add("card-moving");
      toggle.classList.add("drop-here");
    }
    const {clientX:px,clientY:py}=e;
    const {ghost,mark}=drag;
    ghost.style.left=Math.max(4,Math.min(innerWidth-ghost.offsetWidth-4,px+12))+"px";
    ghost.style.top=Math.max(4,py-42)+"px";
    const dest=destination(px,py);
    mark.hidden=!dest;
    if(dest) {
      const {rect,box}=dest;
      Object.assign(mark.style,{left:rect.left+"px",top:rect.top+"px",height:Math.min(rect.height,82)+"px"});
      const bounds=box.getBoundingClientRect();
      if(py<bounds.top+12) box.scrollTop-=10;
      if(py>bounds.bottom-12) box.scrollTop+=10;
    }
  });
  document.addEventListener("pointerup",e=>{
    if(!drag || e.pointerId!==drag.id) return;
    const {ghost,card}=drag;
    finish();
    if(!ghost || !card.isConnected) return;
    const dest=destination(e.clientX,e.clientY);
    if(dest) move(card,dest.box,dest.range);
  });
  document.addEventListener("pointercancel",finish);
  document.addEventListener("keydown",e=>{if(e.key==="Escape") finish();});
  window.addEventListener("blur",finish);
  bus.on("session:select",finish);
}
