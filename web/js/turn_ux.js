/* 5-Phase Live Streaming HUD & Per-Turn Timing Breakdown Engine */
import { $, bus, escHtml, sessKey, state } from "./api.js";

const STORAGE_KEY = "agy_v2_turn_stats_v1";
const PHASES = [
  { id: "startup", icon: "🚀", label: "啟動", color: "#f59e0b" },
  { id: "thought", icon: "🧠", label: "思考", color: "#ec4899" },
  { id: "tool",    icon: "🔧", label: "工具", color: "#38bdf8" },
  { id: "output",  icon: "✍️", label: "輸出", color: "#10b981" },
  { id: "prep",    icon: "⏳", label: "準備中", color: "#a78bfa" },
];

const timers = new Map(); // sessKey -> live timer object
let hudEl = null;
let detailOpen = localStorage.getItem("agy_v2_hud_detail") === "1";
let tickHandle = 0;
let activePopover = null;

function loadSavedStats() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {}; }
  catch { return {}; }
}

function saveTurnStats(sig, stats) {
  if (!sig || !stats) return;
  const map = loadSavedStats();
  map[sig] = stats;
  const keys = Object.keys(map);
  if (keys.length > 220) {
    for (const k of keys.slice(0, keys.length - 220)) delete map[k];
  }
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(map)); } catch {}
}

export function msgSignature(key, m) {
  if (!key || !m) return "";
  if (m.deliveryId) return `${key}#d:${m.deliveryId}`;
  const head = String(m.text || m.thought || "").slice(0, 80).replace(/\s+/g, " ");
  return head ? `${key}#t:${m.ts || ""}:${head.length}:${head}` : "";
}

export function lookupTurnStats(key, m) {
  if (m?.turnStats) return m.turnStats;
  const sig = msgSignature(key, m);
  if (!sig) return null;
  const hit = loadSavedStats()[sig];
  if (hit) m.turnStats = hit;
  return hit || null;
}

export function fmtDuration(ms, compact = false) {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < (compact ? 59.5 : 59.95)) return compact ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
  const m = Math.floor(Math.round(sec) / 60);
  const s = Math.round(sec) % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtFullClock(tsMs = Date.now()) {
  const d = new Date(tsMs);
  const wk = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"][d.getDay()];
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 (${wk}) ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function advanceTimer(t, now = performance.now()) {
  if (!t || t.done) return;
  const dt = Math.max(0, now - t.lastTick);
  t.lastTick = now;
  // Auto-transition to "prep" if no signal for >2.2s after leaving startup while not running a tool
  if (t.phase !== "startup" && t.phase !== "tool" && now - t.lastSignalAt > 2200) {
    t.phase = "prep";
  }
  t.buckets[t.phase] = (t.buckets[t.phase] || 0) + dt;
  t.totalMs = Object.values(t.buckets).reduce((a, b) => a + b, 0);
}

export function getLiveTimer(key) {
  return timers.get(key) || null;
}

function ensureTickLoop() {
  if (tickHandle) return;
  tickHandle = window.setInterval(() => {
    if (!timers.size) {
      clearInterval(tickHandle);
      tickHandle = 0;
      renderHud();
      return;
    }
    const now = performance.now();
    for (const t of timers.values()) advanceTimer(t, now);
    renderHud();
    // Update live thought timer badge if streaming
    const s = state.activeSession;
    const activeT = s ? timers.get(sessKey(s)) : null;
    if (activeT) {
      const liveThoughtMeta = $("messages")?.querySelector(".msg.assistant:last-child .live-thought .thought-stat");
      if (liveThoughtMeta) {
        liveThoughtMeta.textContent = `⏱ ${fmtDuration(activeT.buckets.thought, true)} · ${activeT.thoughtChars} 字`;
      }
    }
  }, 200);
}

function onDeliveryEvents({ s, events, initial }) {
  if (initial) return;
  const key = sessKey(s);
  const now = performance.now();
  for (const ev of events) {
    if (ev.type === "start") {
      timers.set(key, {
        id: ev.id,
        startedAtMs: Date.now(),
        lastTick: now,
        lastSignalAt: now,
        phase: "startup",
        buckets: { startup: 0, thought: 0, tool: 0, output: 0, prep: 0 },
        totalMs: 0,
        thoughtChars: 0,
        outputChars: 0,
        toolsTotal: 0,
        toolsDone: 0,
        lastDetail: "等待引擎首個回應訊號…",
        seenTools: new Map(),
        done: false,
      });
      ensureTickLoop();
    } else {
      const t = timers.get(key);
      if (!t) continue;
      advanceTimer(t, now);
      t.lastSignalAt = now;
      if (ev.type === "thought") {
        t.phase = "thought";
        t.thoughtChars += (ev.text || "").length;
        t.lastDetail = `模型正在深入思考推理（已累積 ${t.thoughtChars} 字）`;
      } else if (ev.type === "tool") {
        const prev = t.seenTools.get(ev.id || `${t.toolsTotal}`);
        t.seenTools.set(ev.id || `${t.toolsTotal}`, ev.status || "inProgress");
        t.toolsTotal = t.seenTools.size;
        t.toolsDone = [...t.seenTools.values()].filter((st) => ["completed", "returned", "failed", "cancelled", "declined"].includes(st)).length;
        const stillRunning = t.toolsDone < t.toolsTotal;
        t.phase = stillRunning ? "tool" : "prep";
        const title = ev.title || "工具";
        t.lastDetail = stillRunning
          ? `正在執行工具：${title}（已完成 ${t.toolsDone}/${t.toolsTotal}）`
          : `工具執行完畢（${t.toolsDone}/${t.toolsTotal}），等待下一步回應…`;
      } else if (ev.type === "text") {
        t.phase = "output";
        t.outputChars += (ev.text || "").length;
        t.lastDetail = `模型正在即時輸出回覆文字（已生成 ${t.outputChars} 字）。`;
      } else if (ev.type === "finish") {
        t.done = true;
        const snap = {
          totalMs: Math.max(100, Math.round(t.totalMs)),
          buckets: { ...t.buckets },
          thoughtChars: t.thoughtChars,
          outputChars: t.outputChars,
          toolsTotal: t.toolsTotal,
          finishedAt: Date.now(),
          replySample: ev.replySample,
          turnSample: ev.turnSample,
        };
        const msgs = state.messagesMap.get(key) || [];
        const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant" && m.deliveryId === t.id);
        if (lastAssistant) {
          lastAssistant.turnStats = snap;
          saveTurnStats(msgSignature(key, lastAssistant), snap);
        }
        timers.delete(key);
        bus.emit("turn:finished", { key, stats: snap });
      }
    }
  }
  renderHud();
}

export function renderHud() {
  if (!hudEl) return;
  if (localStorage.getItem("agy_v2_feat_hud") === "0") {
    hudEl.classList.add("hidden");
    return;
  }
  const s = state.activeSession;
  const key = sessKey(s);
  const t = key ? timers.get(key) : null;
  if (!t) {
    hudEl.classList.add("hidden");
    return;
  }
  hudEl.classList.remove("hidden");
  const now = performance.now();
  const quietSec = (now - t.lastSignalAt) / 1000;

  let headline = "🚀 模型啟動中（等待首個訊號）…";
  if (t.phase === "thought") headline = `🧠 正在思考推理…（已思考 ${t.thoughtChars} 字）`;
  else if (t.phase === "tool") headline = `🔧 正在執行工具…（${t.toolsDone}/${t.toolsTotal}）`;
  else if (t.phase === "output") headline = `✍️ 正在輸出回覆…（已生成 ${t.outputChars} 字）`;
  else if (t.phase === "prep") headline = `⏳ 整理工具結果與準備下一步…`;

  const pillsHtml = PHASES.map((p) => {
    const val = t.buckets[p.id] || 0;
    const isAct = t.phase === p.id;
    return `<span class="hud-phase-pill ${isAct ? "active" : ""}" data-phase="${p.id}">${p.icon} ${p.label} ${fmtDuration(val)}</span>`;
  }).join("");

  const warnHtml = quietSec >= 18
    ? `<span class="hud-stall-warn">⚠️ 最後訊號 ${quietSec.toFixed(1)}s 前</span>`
    : "";

  hudEl.innerHTML = `
    <div class="hud-main-row">
      <div class="hud-left">
        <span class="hud-caret">${detailOpen ? "▾" : "▸"}</span>
        <strong class="hud-headline">${escHtml(headline)}</strong>
        <button type="button" class="hud-toggle-btn">${detailOpen ? "收起明細" : "詳情"}</button>
      </div>
      <div class="hud-right">
        ${pillsHtml}
        ${warnHtml}
        <span class="hud-total">串流中 · 總 ${fmtDuration(t.totalMs)}</span>
      </div>
    </div>
    ${detailOpen ? `
      <div class="hud-detail-row">
        <span>${escHtml(t.lastDetail)}</span>
        <span>即時串流中 · 本輪總計 ${fmtDuration(t.totalMs)}</span>
      </div>` : ""}
  `;
  hudEl.querySelector(".hud-toggle-btn").onclick = () => {
    detailOpen = !detailOpen;
    try { localStorage.setItem("agy_v2_hud_detail", detailOpen ? "1" : "0"); } catch {}
    renderHud();
  };
}

function closePopover() {
  if (activePopover) {
    activePopover.remove();
    activePopover = null;
  }
}

function timingPhases(stats) {
  if (!stats.buckets) return [];
  return stats.reconstructed
    ? PHASES.map(p => p.id === "prep" ? {...p, label:"未分類"} : p)
    : PHASES;
}

function rate(sample) {
  if (!Number.isSafeInteger(sample?.tokens) || sample.tokens <= 0 ||
      !Number.isFinite(sample.ms) || sample.ms <= 0) return "";
  return (1000*sample.tokens/sample.ms).toFixed(1)+" t/s";
}

function speedInfo(stats) {
  const rows = [];
  for (const [sample,name] of [[stats.replySample,"回覆估速"],[stats.turnSample,"整輪平均"]]) {
    const speed = rate(sample);
    if (speed) rows.push(name+" "+speed+"（"+sample.tokens+" token / "+(sample.ms/1000).toFixed(3)+" 秒）");
  }
  if (rate(stats.turnSample)) rows.push("整輪含啟動、工具和等待，按回報的輸出量計算。");
  return rows.join("\n");
}

function showTimingPopover(anchorEl, stats) {
  closePopover();
  const total = Math.max(1, stats.totalMs || 1);
  const pop = document.createElement("div");
  pop.className = "turn-timing-popover";
  const barSegs = timingPhases(stats).map((p) => {
    const ms = stats.buckets?.[p.id] || 0;
    const pct = Math.max(0, Math.min(100, (ms / total) * 100));
    return pct > 0.2 ? `<i style="width:${pct.toFixed(1)}%;background:${p.color}"></i>` : "";
  }).join("");
  const rows = timingPhases(stats).map((p) => {
    const ms = stats.buckets?.[p.id] || 0;
    const pct = Math.round((ms / total) * 100);
    return `<div class="ttp-row">
      <span><i class="ttp-dot" style="background:${p.color}"></i>${p.icon} ${p.label}</span>
      <b>${fmtDuration(ms)} <em>(${pct}%)</em></b>
    </div>`;
  }).join("");
  pop.innerHTML = `
    <div class="ttp-head"><strong>本輪耗時明細</strong><span>總計 ${fmtDuration(total)}</span></div>
    <div class="ttp-bar">${barSegs}</div>
    <div class="ttp-list">${rows}</div>
    ${!stats.buckets ? "<small>紀錄僅有總耗時</small>" : stats.reconstructed ? "<small>依歷史事件估算分段，重疊時間只計一次</small>" : ""}
  `;
  if (speedInfo(stats)) {
    const detail = document.createElement("small");
    detail.style.whiteSpace = "pre-line";
    detail.textContent = speedInfo(stats);
    pop.append(detail);
  }
  document.body.appendChild(pop);
  const r = anchorEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, r.left));
  const top = r.bottom + pop.offsetHeight + 12 < window.innerHeight ? r.bottom + 6 : Math.max(8, r.top - pop.offsetHeight - 6);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  activePopover = pop;
}

export function buildDurationPill(stats) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "turn-dur-pill";
  btn.textContent = `⏱ ${fmtDuration(stats.totalMs, true)}`;
  btn.setAttribute("aria-label", btn.textContent + "，查看耗時明細");
  btn.onmouseenter = () => { if (matchMedia("(hover: hover)").matches) showTimingPopover(btn, stats); };
  btn.onmouseleave = () => closePopover();
  btn.onclick = (e) => {
    e.stopPropagation();
    if (activePopover) closePopover();
    else showTimingPopover(btn, stats);
  };
  return btn;
}

export function buildBottomTimingBar(stats) {
  if (!stats || !stats.totalMs) return null;
  const total = Math.max(1, stats.totalMs);
  const bar = document.createElement("div");
  bar.className = "turn-bottom-stats";
  const speed = rate(stats.replySample) || rate(stats.turnSample);
  const badge = document.createElement("span");
  if (speed) {
    badge.className = "tbs-speed";
    badge.textContent = (rate(stats.replySample) ? "⚡ 回覆約 " : "⚡ 整輪 ")+speed;
    badge.title = speedInfo(stats);
  }
  if (!stats.buckets) {
    bar.textContent = "總 " + fmtDuration(total, true);
    if (speed) bar.append(badge);
    return bar;
  }
  const segs = timingPhases(stats).map((p) => {
    const ms = stats.buckets?.[p.id] || 0;
    const pct = (ms / total) * 100;
    return pct > 0.3 ? `<i style="width:${pct.toFixed(1)}%;background:${p.color}"></i>` : "";
  }).join("");
  const items = timingPhases(stats)
    .filter((p) => (stats.buckets?.[p.id] || 0) >= 50)
    .map((p) => `<span style="color:${p.color}">${p.icon} ${p.label} ${fmtDuration(stats.buckets[p.id], true)}</span>`)
    .join(" · ");
  bar.innerHTML = `
    <div class="tbs-left">
      <span class="tbs-bar">${segs}</span>
      <span>總 ${fmtDuration(total, true)}</span>
    </div>
    <div class="tbs-right">${items}</div>
  `;
  if (speed) bar.querySelector(".tbs-left").append(badge);
  return bar;
}

export function initTurnUx() {
  const composer = $("composer");
  const promptInput = $("promptInput");
  if (composer && promptInput) {
    hudEl = document.createElement("div");
    hudEl.id = "liveTurnHud";
    hudEl.className = "live-turn-hud hidden";
    composer.insertBefore(hudEl, promptInput);
  }
  document.addEventListener("click", closePopover);
  $("messages")?.addEventListener("scroll", closePopover, { passive: true });
  bus.on("session:removed", sess => {
    const key = sessKey(sess);
    timers.delete(key);
    const map = loadSavedStats();
    for (const sig of Object.keys(map)) if (sig.startsWith(key + "#")) delete map[sig];
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(map)); } catch {}
  });
  bus.on("delivery:events", onDeliveryEvents);
  bus.on("session:select", () => renderHud());
  bus.on("settings:changed", () => renderHud());
}
