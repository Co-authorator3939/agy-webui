import {toolLabel,elapsed,groupTime} from "./tool_summary.js";
/* High-Craft Tool Cards, Horizontal Tabbed Tool Groups, update_steps Progress Card & ask_question Choice Card */
import { $, bus, escHtml, sessKey, state } from "./api.js";

const STATUS_LABELS = {
  unconfirmed: "未見結果",
  returned: "已回傳",
  completed: "已完成",
  inProgress: "執行中",
  in_progress: "執行中",
  pending: "等待中",
  failed: "失敗",
  cancelled: "已停止",
  declined: "已拒絕",
};

const TITLE_MAP = {
  commandExecution: "執行指令",
  fileChange: "檔案變更",
  imageGeneration: "產生圖片",
  contextCompaction: "壓縮對話",
  webSearch: "網路搜尋",
};

function parseInputObj(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.startsWith("{") && s.endsWith("}")) {
      try { return JSON.parse(s); } catch { return null; }
    }
  }
  return null;
}

export function humanToolLabel(tc) {
  const base = TITLE_MAP[tc.title] || tc.title || "工具";
  return toolLabel(tc,base);
}

function fmtToolElapsed(tc) {
  if (!Number.isFinite(tc._t0) || !Number.isFinite(tc._tEnd) || tc._tEnd<tc._t0) return "";
  return elapsed(tc._tEnd-tc._t0);
}

function updateTimer(group,tools){
  const tick=()=>{
    const label=groupTime(tools);
    group.querySelector(".tg-duration").textContent=label;
    const all=group.querySelector(".tool-tab-pill");
    if(all) all.textContent="全部 ("+tools.length+") · "+label;
  };
  clearInterval(group.timer);
  tick();
  if(tools.some(t=>t._live && t._tEnd==null)){
    group.timer=setInterval(()=>{
      if(!group.isConnected || !tools.some(t=>t._live && t._tEnd==null))clearInterval(group.timer);
      else tick();
    },500);
  }
}

function extractSteps(tc) {
  const name = String(tc.title || "").toLowerCase();
  const obj = parseInputObj(tc.rawInput);
  const arr = obj?.steps || obj?.todos || obj?.plan;
  if (!Array.isArray(arr) || !arr.length) return null;
  if (!name.includes("step") && !name.includes("todo") && !arr[0]?.title && !arr[0]?.content && !arr[0]?.step) return null;
  return arr.map((it) => ({
    title: String(it?.title || it?.step || it?.content || "步驟"),
    status: String(it?.status || "pending"),
  }));
}

function extractQuestions(tc) {
  const name = String(tc.title || "").toLowerCase();
  const obj = parseInputObj(tc.rawInput);
  const qs = obj?.questions;
  if (!Array.isArray(qs) || !qs.length) return null;
  if (!name.includes("question") && !name.includes("input") && !qs[0]?.question) return null;
  return qs.filter((q) => q && typeof q.question === "string" && Array.isArray(q.options));
}

function buildStepsCard(steps) {
  const done = steps.filter((s) => s.status === "done" || s.status === "completed").length;
  const active = steps.find((s) => s.status === "in_progress" || s.status === "inProgress") || steps[done] || steps.at(-1);
  const pct = Math.round((done / Math.max(1, steps.length)) * 100);
  const wrap = document.createElement("div");
  wrap.className = "steps-progress-card";
  const iconOf = (st) => {
    if (st === "done" || st === "completed") return "✅";
    if (st === "in_progress" || st === "inProgress") return "🔄";
    if (st === "failed") return "❌";
    if (st === "skipped") return "⏭";
    return "⬜";
  };
  wrap.innerHTML = `
    <div class="spc-head">
      <span class="spc-title">📋 執行步驟紀錄 <b>${done}/${steps.length}</b> · ${escHtml(active?.title || "")}</span>
      <span class="spc-pct">${pct}%</span>
    </div>
    <div class="spc-track"><div class="spc-fill" style="width:${pct}%"></div></div>
    <div class="spc-list">
      ${steps.map((s) => `<div class="spc-item st-${escHtml(s.status)}"><span>${iconOf(s.status)}</span><span>${escHtml(s.title)}</span></div>`).join("")}
    </div>
  `;
  return wrap;
}

function buildQuestionCard(tc, questions) {
  const card = document.createElement("div");
  card.className = "ask-q-card";
  if (tc._answeredText) {
    card.innerHTML = `<div class="aqc-done">✅ 已送出選擇題回覆：<span>${escHtml(tc._answeredText)}</span></div>`;
    return card;
  }
  const blocksHtml = questions.map((q, qi) => {
    const multi = !!q.is_multi_select;
    const optsHtml = (q.options || []).map((opt, oi) => `
      <label class="aqc-opt">
        <input type="${multi ? "checkbox" : "radio"}" name="aq_${qi}" value="${escHtml(String(opt))}" ${!multi && oi === 0 ? "checked" : ""} />
        <span>${escHtml(String(opt))}</span>
      </label>
    `).join("");
    return `
      <div class="aqc-block" data-qi="${qi}">
        <div class="aqc-q">${qi + 1}. ${escHtml(q.question)} ${multi ? '<em class="aqc-tag">可複選</em>' : ""}</div>
        <div class="aqc-opts">${optsHtml}</div>
        <input type="text" class="input aqc-other" placeholder="其他補充想法（選填）…" />
      </div>
    `;
  }).join("");

  card.innerHTML = `
    <div class="aqc-head">🗳️ 請協助確認選項</div>
    ${blocksHtml}
    <div class="aqc-foot">
      <button type="button" class="btn sm aqc-fill-btn">填入輸入框編輯</button>
      <button type="button" class="btn primary sm aqc-send-btn">直接送出回答</button>
    </div>
  `;

  const collectReply = () => {
    const lines = [];
    questions.forEach((q, qi) => {
      const blk = card.querySelector(`.aqc-block[data-qi="${qi}"]`);
      const picked = [...blk.querySelectorAll("input:checked")].map((i) => i.value);
      const other = blk.querySelector(".aqc-other")?.value.trim();
      if (other) picked.push(`補充：${other}`);
      lines.push(questions.length > 1 ? `${qi + 1}. ${picked.join("、") || "（未選）"}` : (picked.join("、") || "（未選）"));
    });
    return lines.join("\n");
  };

  card.querySelector(".aqc-fill-btn").onclick = () => {
    bus.emit("composer:insertText", collectReply());
  };
  card.querySelector(".aqc-send-btn").onclick = () => {
    const ans = collectReply();
    if (!ans.trim()) return;
    tc._answeredText = ans.replace(/\s+/g, " ").slice(0, 120);
    bus.emit("composer:quickSend", ans);
    card.replaceWith(buildQuestionCard(tc, questions));
  };
  return card;
}

export function buildRichToolFold(tc) {
  const det = document.createElement("details");
  const autoApproved = tc.autoApproved || (tc._fullMode && ["completed", "returned"].includes(tc.status));
  const isErr = ["failed", "declined", "cancelled"].includes(tc.status);
  det.className = "fold-box tool-card" + (autoApproved ? " auto-approved" : "") + (isErr ? " is-err" : "");

  const parts = [];
  const toolStatus = STATUS_LABELS[tc.status] || tc.status || "工具紀錄";
  const label = humanToolLabel(tc);
  const inStr = tc.rawInput ? (typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2)) : "";
  const outStr = tc.rawOutput ? (typeof tc.rawOutput === "string" ? tc.rawOutput : JSON.stringify(tc.rawOutput, null, 2)) : "";
  if (inStr) parts.push("輸入：\n" + inStr);
  if (outStr) parts.push("輸出：\n" + outStr);

  const elapsed = fmtToolElapsed(tc);
  const autoBadge = autoApproved
    ? `<span class="tc-badge amber">⚡ 全部放行${tc._clock ? " · " + tc._clock : ""}</span>`
    : "";
  const timeBadge = elapsed ? `<span class="tc-badge time">⏱ ${escHtml(elapsed)}</span>` : "";
  const stCls = isErr ? "err" : ["inProgress", "in_progress", "pending"].includes(tc.status) ? "run" : "ok";

  det.innerHTML = `
    <summary>
      <span class="tc-title">&#128295; ${escHtml(label)}</span>
      <span class="tc-right">
        ${autoBadge}${timeBadge}
        <span class="tc-status ${stCls}">${escHtml(toolStatus)}</span>
        <span class="tool-expand"></span>
      </span>
    </summary>
    <div class="fold-body">${escHtml(parts.join("\n\n") || "(無詳細內容)")}</div>
  `;
  det.open = !!tc.expanded;
  det.ontoggle = () => { tc.expanded = det.open; };

  const steps = extractSteps(tc);
  if (steps) {
    det.before_extra = buildStepsCard(steps);
  }
  const questions = extractQuestions(tc);
  if (questions) {
    det.after_extra = buildQuestionCard(tc, questions);
  }

  if (parts.length) {
    const copy = document.createElement("button");
    copy.className = "msg-act-btn tool-copy";
    copy.type = "button";
    copy.textContent = "複製顯示內容";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(parts.join("\n\n"));
        copy.textContent = "已複製";
      } catch { copy.textContent = "無法複製，請手動選取"; }
    };
    det.append(copy);
  }
  return det;
}

export function renderToolSegment(box, seg) {
  const tools = seg.tools || [];
  if (tools.length < 2) {
    if (tools.length === 1) {
      const prevDet = box.querySelector("details.fold-box");
      if (prevDet) tools[0].expanded = prevDet.open;
      const fold = buildRichToolFold(tools[0]);
      const nodes = [];
      if (fold.before_extra) nodes.push(fold.before_extra);
      nodes.push(fold);
      if (fold.after_extra) nodes.push(fold.after_extra);
      box.replaceChildren(...nodes);
    } else {
      box.replaceChildren();
    }
    return;
  }

  // Extract any update_steps or ask_question cards so they remain visible above/below the merged group!
  const extrasBefore = [];
  const extrasAfter = [];
  for (const tc of tools) {
    const st = extractSteps(tc);
    if (st) {
      extrasBefore.length = 0; // show latest steps state cleanly
      extrasBefore.push(buildStepsCard(st));
    }
    const qs = extractQuestions(tc);
    if (qs) extrasAfter.push(buildQuestionCard(tc, qs));
  }

  let group = box.querySelector(":scope > details.tool-group");
  if (!group) {
    group = document.createElement("details");
    group.className = "fold-box tool-group";
    // Show one recent call for ordinary history groups, keeping large runs lazy.
    const preview = !seg.streaming && tools.length <= 12 && seg.toolsOpen == null;
    const open = seg.toolsOpen ?? preview;
    if (preview && seg.activeTab == null) seg.activeTab = tools.length - 1;
    group.innerHTML = `
      <summary><span class="tg-sum-left"></span><span class="tg-sum-right"><span class="tg-duration tc-badge time" title="合併重疊時段，排除指令間空檔"></span><span class="tg-pill-all hidden"></span><span class="tool-expand"></span></span></summary>
      <div class="tool-tab-bar"></div>
      <div class="tool-list"></div>
    `;
    group.open = open;
    group.ontoggle = () => {
      seg.toolsOpen = group.open;
      if (group.open) populateGroupList(group, seg);
    };
  }

  const errors = tools.filter((t) => ["failed", "declined", "cancelled"].includes(t.status)).length;
  const running = tools.filter((t) => ["inProgress", "in_progress", "pending"].includes(t.status)).length;
  const done = tools.filter((t) => ["completed", "returned"].includes(t.status)).length;
  group.classList.toggle("tool-errors", errors > 0);

  // Keep exact summary text tokens ("工具步驟 N", "完成 X", "失敗或停止 Y") for full compatibility
  const commonKind = new Set(tools.map((t) => TITLE_MAP[t.title] || t.title || "工具"));
  const kindPrefix = commonKind.size === 1 ? `${[...commonKind][0]} × ${tools.length} · ` : "";
  group.querySelector(".tg-sum-left").textContent = [
    "🔧 " + kindPrefix + "工具步驟 " + tools.length,
    done && "完成 " + done,
    errors && "失敗或停止 " + errors,
    running && (seg.streaming ? "進行中 " : "未見結果 ") + running,
  ].filter(Boolean).join("　");

  const allPill = group.querySelector(".tg-pill-all");
  if (done === tools.length && !errors) {
    allPill.textContent = `全部完成 (${tools.length})`;
    allPill.classList.remove("hidden");
  } else {
    allPill.classList.add("hidden");
  }

  if (group.open) populateGroupList(group, seg);
  updateTimer(group,tools);
  box.replaceChildren(...extrasBefore, group, ...extrasAfter);
}

function populateGroupList(group, seg) {
  const tools = seg.tools || [];
  const tabBar = group.querySelector(".tool-tab-bar");
  const list = group.querySelector(".tool-list");
  Array.from(list.children).forEach((item, i) => {
    if (tools[i] && item.tagName === "DETAILS") tools[i].expanded = item.open;
  });

  // activeTab: -1 means "全部清單", 0..N-1 spotlights one tab while keeping all <details> in DOM!
  if (typeof seg.activeTab !== "number" || seg.activeTab >= tools.length) seg.activeTab = -1;

  const folds = tools.map((tc, i) => {
    const f = buildRichToolFold(tc);
    if (seg.activeTab >= 0) {
      if (i === seg.activeTab) f.open = true;
      else f.classList.add("tab-hidden");
    }
    return f;
  });
  list.replaceChildren(...folds);

  tabBar.replaceChildren();
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "tool-tab-pill" + (seg.activeTab === -1 ? " active" : "");
  allBtn.textContent = `全部 (${tools.length}) · ${groupTime(tools)}`;
  allBtn.onclick = () => {
    seg.activeTab = -1;
    populateGroupList(group, seg);
  };
  tabBar.append(allBtn);

  tools.forEach((tc, i) => {
    const isErr = ["failed", "declined", "cancelled"].includes(tc.status);
    const isRun = ["inProgress", "in_progress", "pending"].includes(tc.status);
    const icon = isErr ? "✗" : isRun ? "⋯" : "✓";
    const elapsed = fmtToolElapsed(tc);
    const b = document.createElement("button");
    b.type = "button";
    b.className = `tool-tab-pill ${isErr ? "err" : isRun ? "run" : "ok"}${seg.activeTab === i ? " active" : ""}`;
    b.textContent = `${icon} ${i + 1}. #${i + 1}${elapsed ? " " + elapsed : ""}`;
    if (!document.documentElement.classList.contains("private")) b.title = humanToolLabel(tc);
    b.onclick = () => {
      seg.activeTab = seg.activeTab === i ? -1 : i;
      populateGroupList(group, seg);
    };
    tabBar.append(b);
  });
}

let panel, floating, toggle, muted, key, entries = [];
let unfinished = false, expand = false;
const parsed = new WeakMap();

function plans(rows) {
  const result = [];
  for (const msg of rows) {
    if (msg.role !== "assistant") continue;
    let last;
    for (const tc of msg.tools || []) {
      let hit = parsed.get(tc);
      if (!hit || hit.input !== tc.rawInput || hit.name !== tc.title) {
        hit = { input:tc.rawInput, name:tc.title, steps:extractSteps(tc) };
        parsed.set(tc, hit);
      }
      const steps = hit.steps;
      if (!steps) continue;
      const id = JSON.stringify(steps.map(x => x.title));
      const done = steps.filter(x => ["done","completed"].includes(x.status)).length;
      if (last?.id === id) result.pop();
      last = {msg,id,steps,done};
      result.push(last);
    }
  }
  return result;
}

function stepList(steps) {
  const list = document.createElement("div");
  list.className = "plan-lines";
  for (const step of steps) {
    const line = document.createElement("div");
    const status = document.createElement("span");
    const labels = new Map([["completed","已完成"],["done","已完成"],["in_progress","執行中"],
      ["inProgress","執行中"],["failed","失敗"],["skipped","已略過"]]);
    status.textContent = labels.get(step.status) || "待執行";
    line.dataset.state = status.textContent;
    line.append(step.title, status);
    list.append(line);
  }
  return list;
}

function drawPanel() {
  if (!panel) return;
  const scroll = panel.scrollTop;
  const open = new Map([...panel.querySelectorAll("details")].map(d=>[d.record,d.open]));
  const total = entries.reduce((n,e)=>n+e.steps.length,0);
  const done = entries.reduce((n,e)=>n+e.done,0);
  panel.innerHTML = '<div class="stp-head"><strong>本對話步驟紀錄</strong><button class="btn sm">×</button></div><div class="stp-head"><span></span><button class="btn sm"></button><button class="btn sm"></button></div>';
  const [close,filter,all] = panel.querySelectorAll("button");
  close.setAttribute("aria-label","關閉步驟紀錄");
  close.onclick = closePanel;
  panel.querySelector(".stp-head span").textContent = "已載入 " + entries.length + " 組 · " + done + "/" + total;
  filter.textContent = unfinished ? "顯示全部" : "只看未完成";
  filter.onclick = ()=>{unfinished=!unfinished; drawPanel();};
  all.textContent = expand ? "全部收合" : "全部展開";
  all.onclick = ()=>{expand=!expand; panel.querySelectorAll("details").forEach(d=>d.open=expand);};
  for (let i=entries.length-1;i>=0;i--) {
    const e=entries[i];
    if (unfinished && e.done===e.steps.length) continue;
    const row=document.createElement("details");
    row.record=e;
    row.className="stp-group";
    row.open=open.get(e) ?? (expand || i===entries.length-1);
    const head=document.createElement("summary");
    head.textContent="#"+(i+1)+"　"+e.done+"/"+e.steps.length+"　"+(e.msg.ts||"")+" "+(e.msg.model||"");
    const jump=document.createElement("button");
    jump.className="btn sm";
    jump.textContent="↗ 定位";
    jump.onclick=ev=>{
      ev.preventDefault();
      const idx=state.messagesMap.get(key)?.indexOf(e.msg);
      const target=$("messages").querySelectorAll(":scope > article.msg")[idx];
      if (target) { closePanel(); target.scrollIntoView({block:"center"}); }
    };
    head.append(" ",jump);
    row.append(head,stepList(e.steps));
    panel.append(row);
  }
  if (!panel.querySelector("details")) panel.append(entries.length ? "目前沒有未完成的步驟" : "已載入的對話中還沒有步驟清單");
  panel.scrollTop=scroll;
}

function closePanel() { panel?.remove(); panel=null; }

export function syncStepsTopBtn() {
  if (!toggle) return;
  const current=state.activeSession && sessKey(state.activeSession);
  if (key!==current) { closePanel(); muted=null; key=current; entries=[]; }
  const rows=state.messagesMap.get(key)||[];
  const next=plans(rows);
  if (next.length!==entries.length || next.some((e,i)=>e.steps!==entries[i].steps || e.msg!==entries[i].msg)) {
    entries=next;
    drawPanel();
  }
  toggle.textContent="📋 步驟紀錄 "+entries.length;
  const live=entries.at(-1);
  floating.hidden=!live?.msg.streaming || live.msg===muted;
  if (floating.hidden || floating.plan===live.steps) return;
  floating.plan=live.steps;
  const summary=floating.querySelector("summary");
  summary.textContent="📋 即時執行步驟　"+live.done+"/"+live.steps.length;
  const progress=document.createElement("progress");
  progress.max=live.steps.length;
  progress.value=live.done;
  const hide=document.createElement("button");
  hide.className="btn sm";
  hide.textContent="×";
  hide.setAttribute("aria-label","隱藏本輪步驟");
  hide.onclick=e=>{e.preventDefault(); muted=live.msg; floating.hidden=true;};
  summary.append(progress,hide);
  floating.replaceChildren(summary,stepList(live.steps));
}

export function initStepsTopbar() {
  const right=document.querySelector(".tb-right");
  toggle=document.createElement("button");
  toggle.id="stepsTopBtn";
  toggle.className="btn sm";
  right.insertBefore(toggle,$("askLocal"));
  floating=document.createElement("details");
  floating.id="liveSteps";
  floating.append(document.createElement("summary"));
  $("composer").prepend(floating);
  toggle.onclick=()=>{
    if(panel) return closePanel();
    panel=document.createElement("div");
    panel.className="steps-top-popover";
    document.body.append(panel);
    drawPanel();
    const r=toggle.getBoundingClientRect();
    panel.style.top=(r.bottom+6)+"px";
    panel.style.right="10px";
  };
  document.addEventListener("click",e=>{
    if(panel && !e.composedPath().includes(panel) && !toggle.contains(e.target)) closePanel();
  });
  document.addEventListener("keydown",e=>{if(e.key==="Escape")closePanel();});
  bus.on("session:select",syncStepsTopBtn);
  syncStepsTopBtn();
}
