/* Tabbed Tool Group Merger:
 * Automatically merges consecutive adjacent tool cards of the same tool type
 * (e.g., parallel/batched `web_search`, `fetch_url`, `cdp_read_page`, `ask_subagent`, `read_file`)
 * inside a message flow into a compact, tabbed multi-page card.
 */
(function () {
  "use strict";

  const STYLE_ID = "tool-tab-group-styles";

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .tool-tab-group {
        margin: 8px 0;
        border-radius: 10px;
        border: 1px solid rgba(99, 102, 241, 0.28);
        background: rgba(15, 23, 42, 0.72);
        overflow: hidden;
      }
      .ttg-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 11px;
        background: linear-gradient(90deg, rgba(30, 41, 59, 0.85), rgba(15, 23, 42, 0.9));
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        font-size: 12px;
      }
      .ttg-head-left {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-weight: 600;
        color: #e2e8f0;
        min-width: 0;
      }
      .ttg-head-right {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .ttg-group-dur {
        display: none;
        align-items: center;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        padding: 1px 7px;
        border-radius: 999px;
        color: #93c5fd;
        background: rgba(59, 130, 246, 0.14);
        border: 1px solid rgba(59, 130, 246, 0.32);
        white-space: nowrap;
      }
      .ttg-group-dur.is-run {
        color: #fcd34d;
        background: rgba(245, 158, 11, 0.16);
        border-color: rgba(245, 158, 11, 0.36);
      }
      .ttg-group-dur.is-fail {
        color: #fda4af;
        background: rgba(244, 63, 94, 0.15);
        border-color: rgba(244, 63, 94, 0.32);
      }
      .ttg-count-badge {
        font-size: 10.5px;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.18);
        color: #7dd3fc;
        border: 1px solid rgba(56, 189, 248, 0.3);
        font-variant-numeric: tabular-nums;
      }
      .ttg-summary-status {
        font-size: 11px;
        padding: 1px 8px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.16);
        color: #6ee7b7;
        border: 1px solid rgba(16, 185, 129, 0.3);
        white-space: nowrap;
      }
      .ttg-summary-status.is-running {
        background: rgba(245, 158, 11, 0.16);
        color: #fcd34d;
        border-color: rgba(245, 158, 11, 0.35);
      }
      .ttg-summary-status.is-failed {
        background: rgba(244, 63, 94, 0.16);
        color: #fda4af;
        border-color: rgba(244, 63, 94, 0.35);
      }
      .ttg-tabs {
        display: flex;
        align-items: center;
        gap: 5px;
        padding: 6px 10px;
        overflow-x: auto;
        background: rgba(15, 23, 42, 0.52);
        border-bottom: 1px solid rgba(148, 163, 184, 0.12);
      }
      .ttg-tab {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 3px 8px;
        border-radius: 7px;
        border: 1px solid rgba(148, 163, 184, 0.2);
        background: rgba(30, 41, 59, 0.55);
        color: #94a3b8;
        font-size: 11.5px;
        white-space: nowrap;
        max-width: 245px;
        flex-shrink: 0;
        cursor: pointer;
        transition: background 0.13s ease, border-color 0.13s ease, color 0.13s ease;
      }
      .ttg-tab:hover {
        background: rgba(51, 65, 85, 0.72);
        color: #e2e8f0;
      }
      .ttg-tab.is-active {
        border-color: rgba(56, 189, 248, 0.62);
        background: rgba(56, 189, 248, 0.16);
        color: #e0f2fe;
        font-weight: 600;
      }
      .ttg-tab-lbl {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ttg-tab-dur {
        flex-shrink: 0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 10.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        padding: 0 5px;
        border-radius: 999px;
        line-height: 1.45;
        color: #94a3b8;
        background: rgba(148, 163, 184, 0.12);
        border: 1px solid rgba(148, 163, 184, 0.22);
      }
      .ttg-tab.is-active .ttg-tab-dur.is-done {
        color: #bae6fd;
        background: rgba(56, 189, 248, 0.16);
        border-color: rgba(56, 189, 248, 0.34);
      }
      .ttg-tab-dur.is-run {
        color: #fcd34d;
        background: rgba(245, 158, 11, 0.16);
        border-color: rgba(245, 158, 11, 0.36);
      }
      .ttg-tab-dur.is-fail {
        color: #fda4af;
        background: rgba(244, 63, 94, 0.15);
        border-color: rgba(244, 63, 94, 0.32);
      }
      .ttg-dot {
        font-size: 10px;
        flex-shrink: 0;
      }
      .ttg-dot.is-done { color: #34d399; }
      .ttg-dot.is-run { color: #fbbf24; }
      .ttg-dot.is-fail { color: #fb7185; }
      .ttg-panels {
        padding: 4px 6px 6px;
      }
      .ttg-panels > .tool-card {
        margin: 0 !important;
        border: none !important;
        background: transparent !important;
        display: none;
      }
      .ttg-panels > .tool-card.ttg-panel-active {
        display: block;
      }
      /* Duration is shown directly on each tab pill; hide duplicate inner card timer */
      .tool-tab-group .ttg-panels > .tool-card .tool-dur-badge {
        display: none !important;
      }
    `;
    document.head.appendChild(style);
  }
  ensureStyles();

  function normalizeKind(tc, card) {
    const raw = String(tc?.title || card?.dataset?.rawTitle || "").trim();
    const cleaned = raw.replace(/^🔧\s*/, "").trim();
    // Group by tool name (e.g. "🏠 web_search", "🏠 fetch_url", "🏠 ask_subagent", "read_file")
    return cleaned.split(/[:：\s]/)[0] === "🏠"
      ? cleaned.split(/\s+/).slice(0, 2).join(" ")
      : cleaned.split(/[:：(（\n]/)[0].trim().slice(0, 48);
  }

  function extractShortTabLabel(tc, card, idx) {
    const inp = tc?.rawInput;
    if (inp && typeof inp === "object") {
      if (inp.query) return String(inp.query).trim().slice(0, 28);
      if (inp.url) {
        try {
          const u = new URL(String(inp.url));
          const host = u.hostname.replace(/^www\./, "");
          const seg = u.pathname.split("/").filter(Boolean).slice(-1)[0] || "";
          return (seg ? `${host}/${seg}` : host).slice(0, 30);
        } catch {
          return String(inp.url).replace(/^https?:\/\//, "").slice(0, 30);
        }
      }
      if (inp.task) return String(inp.task).replace(/\s+/g, " ").trim().slice(0, 26);
      if (inp.path || inp.filename) {
        const p = String(inp.path || inp.filename).replace(/\\/g, "/");
        return (p.split("/").pop() || p).slice(0, 28);
      }
      if (inp.pattern) return String(inp.pattern).trim().slice(0, 26);
    }
    const detail = card?.querySelector?.(".t-detail")?.textContent?.trim() || "";
    if (detail) {
      const m = detail.match(/"(?:query|url|task|path|filename)"\s*:\s*"([^"]{2,40})/);
      if (m) return m[1].replace(/^https?:\/\/(www\.)?/, "").slice(0, 28);
    }
    return `#${idx + 1}`;
  }

  function cardStatus(card) {
    const stText = (card.querySelector(".tool-status")?.textContent || "").trim().toLowerCase();
    if (stText === "failed" || stText === "cancelled") return "fail";
    if (stText === "completed") return "done";
    if (card.classList.contains("is-running")) return "run";
    return stText ? "run" : "done";
  }

  function fmtDurShort(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 100) return "<0.1s";
    if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
    const totalSec = Math.floor(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}m${String(s).padStart(2, "0")}s`;
  }

  function getCardDurText(card, st) {
    if (st === "run") {
      const started = Number(card.dataset.startedAt || 0);
      if (started > 0) return fmtDurShort(Math.max(0, Date.now() - started));
    }
    const raw = (card.querySelector(".tool-dur-badge")?.textContent || "").trim();
    const cleaned = raw.replace(/^⏱\s*/, "").trim();
    if (cleaned) return cleaned;
    const started = Number(card.dataset.startedAt || 0);
    if (st === "run" && started > 0) return fmtDurShort(Math.max(0, Date.now() - started));
    return "";
  }

  function parseDurTextToMs(text) {
    const s = String(text || "").replace(/^⏱\s*/, "").trim();
    if (!s) return null;
    if (s === "<0.1s") return 50;
    const msMatch = s.match(/^(\d+(?:\.\d+)?)ms$/i);
    if (msMatch) return Math.round(parseFloat(msMatch[1]));
    const hmMatch = s.match(/^(\d+)m\s*(\d+)s$/i);
    if (hmMatch) return (parseInt(hmMatch[1], 10) * 60 + parseInt(hmMatch[2], 10)) * 1000;
    const sMatch = s.match(/^(\d+(?:\.\d+)?)s$/i);
    if (sMatch) return Math.round(parseFloat(sMatch[1]) * 1000);
    return null;
  }

  function normEpochMs(v) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
    if (typeof v === "string" && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
      const p = Date.parse(v);
      if (Number.isFinite(p) && p > 0) return p;
    }
    return 0;
  }

  function computeGroupWallClockMs(cards, hasRunning) {
    let minStart = Infinity;
    let maxEnd = 0;
    let maxFallbackDur = -1;
    const now = Date.now();
    cards.forEach((c) => {
      const st = cardStatus(c);
      const durText = getCardDurText(c, st);
      const parsedDur = Number(c.dataset.ttgDurMs || 0) || parseDurTextToMs(durText);
      if (parsedDur !== null && parsedDur >= 0 && parsedDur > maxFallbackDur) {
        maxFallbackDur = parsedDur;
      }
      const sa = Number(c.dataset.startedAt || 0);
      if (sa > 0) {
        if (sa < minStart) minStart = sa;
        if (st === "run") {
          if (now > maxEnd) maxEnd = now;
        } else {
          const ea = Number(c.dataset.ttgEndedAt || 0) || (parsedDur !== null ? sa + parsedDur : sa);
          if (ea > maxEnd) maxEnd = ea;
        }
      }
    });
    if (Number.isFinite(minStart) && minStart > 0) {
      const endTs = hasRunning ? Math.max(maxEnd, now) : maxEnd;
      if (endTs >= minStart) return Math.max(0, endTs - minStart);
    }
    return maxFallbackDur >= 0 ? maxFallbackDur : null;
  }

  function updateGroupDurBadge(group, cards, runCnt, failCnt) {
    const durEl = group.querySelector(".ttg-group-dur");
    if (!durEl) return;
    const wallMs = computeGroupWallClockMs(cards, runCnt > 0);
    if (wallMs === null) {
      durEl.style.display = "none";
      return;
    }
    const label = `⏱ ${fmtDurShort(wallMs)}`;
    durEl.style.display = "inline-flex";
    durEl.classList.remove("is-run", "is-fail");
    if (runCnt > 0) durEl.classList.add("is-run");
    else if (failCnt > 0) durEl.classList.add("is-fail");
    if (durEl.textContent !== label) durEl.textContent = label;
  }

  let liveTickTimer = null;

  function tickRunningTabDurations() {
    const groups = document.querySelectorAll(".tool-tab-group");
    let anyRunning = false;
    groups.forEach((group) => {
      const panels = Array.from(group.querySelectorAll(".ttg-panels > .tool-card"));
      const tabs = Array.from(group.querySelectorAll(".ttg-tabs > .ttg-tab"));
      let grpRun = 0;
      let grpFail = 0;
      panels.forEach((c, idx) => {
        const st = cardStatus(c);
        if (st === "fail") grpFail++;
        if (st !== "run") return;
        grpRun++;
        anyRunning = true;
        const tab = tabs[idx];
        if (!tab) return;
        const durText = getCardDurText(c, "run");
        if (!durText) return;
        let durSpan = tab.querySelector(".ttg-tab-dur");
        if (!durSpan) {
          durSpan = document.createElement("span");
          durSpan.className = "ttg-tab-dur is-run";
          tab.appendChild(durSpan);
        }
        if (durSpan.textContent !== durText) durSpan.textContent = durText;
      });
      if (grpRun > 0) {
        updateGroupDurBadge(group, panels, grpRun, grpFail);
      }
    });
    if (!anyRunning && liveTickTimer) {
      clearInterval(liveTickTimer);
      liveTickTimer = null;
    }
  }

  function ensureLiveTick() {
    if (liveTickTimer) return;
    liveTickTimer = setInterval(tickRunningTabDurations, 250);
  }

  function refreshGroup(group) {
    if (!group || !group.classList.contains("tool-tab-group")) return;
    const panelsBox = group.querySelector(".ttg-panels");
    const tabsBox = group.querySelector(".ttg-tabs");
    const countEl = group.querySelector(".ttg-count-badge");
    const summaryEl = group.querySelector(".ttg-summary-status");
    if (!panelsBox || !tabsBox) return;

    const cards = Array.from(panelsBox.children).filter((el) => el.classList.contains("tool-card"));
    if (!cards.length) return;

    const total = cards.length;
    let doneCnt = 0;
    let runCnt = 0;
    let failCnt = 0;
    cards.forEach((c) => {
      const s = cardStatus(c);
      if (s === "done") doneCnt++;
      else if (s === "fail") failCnt++;
      else runCnt++;
    });

    if (countEl) countEl.textContent = `× ${total}`;
    if (summaryEl) {
      summaryEl.classList.remove("is-running", "is-failed");
      if (runCnt > 0) {
        summaryEl.classList.add("is-running");
        summaryEl.textContent = `${doneCnt}/${total} 完成 · ${runCnt} 執行中`;
      } else if (failCnt > 0) {
        summaryEl.classList.add("is-failed");
        summaryEl.textContent = `${doneCnt}/${total} 完成 · ${failCnt} 失敗`;
      } else {
        summaryEl.textContent = `全部完成 (${total})`;
      }
    }
    updateGroupDurBadge(group, cards, runCnt, failCnt);

    let activeIdx = Number(group.dataset.activeIdx ?? -1);
    if (!Number.isFinite(activeIdx) || activeIdx < 0 || activeIdx >= total) {
      activeIdx = total - 1;
      group.dataset.activeIdx = String(activeIdx);
    }

    tabsBox.innerHTML = "";
    cards.forEach((c, i) => {
      const st = cardStatus(c);
      const isAct = i === activeIdx;
      c.classList.toggle("ttg-panel-active", isAct);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ttg-tab" + (isAct ? " is-active" : "");
      const lbl = c.dataset.ttgLabel || `#${i + 1}`;
      const durText = getCardDurText(c, st);
      btn.title = `${lbl}${durText ? ` (${durText})` : ""}${c.dataset.rawSig ? "\n" + c.dataset.rawSig : ""}`;
      const dotChar = st === "done" ? "✓" : st === "fail" ? "✕" : "●";
      const dotCls = st === "done" ? "is-done" : st === "fail" ? "is-fail" : "is-run";
      const durHtml = durText
        ? `<span class="ttg-tab-dur ${dotCls}">${durText.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`
        : "";
      btn.innerHTML = `<span class="ttg-dot ${dotCls}">${dotChar}</span><span class="ttg-tab-lbl">${i + 1}. ${lbl.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>${durHtml}`;
      btn.addEventListener("click", () => {
        group.dataset.userPicked = "1";
        group.dataset.activeIdx = String(i);
        refreshGroup(group);
      });
      tabsBox.appendChild(btn);
    });

    if (runCnt > 0) ensureLiveTick();
  }

  function createGroupElement(kind) {
    ensureStyles();
    const g = document.createElement("div");
    g.className = "tool-tab-group";
    g.dataset.toolKind = kind;
    g.dataset.activeIdx = "0";
    g.innerHTML =
      `<div class="ttg-head">` +
      `  <span class="ttg-head-left"><span>🔧 ${kind.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span><span class="ttg-count-badge">× 2</span></span>` +
      `  <span class="ttg-head-right"><span class="ttg-group-dur"></span><span class="ttg-summary-status">執行中</span></span>` +
      `</div>` +
      `<div class="ttg-tabs"></div>` +
      `<div class="ttg-panels"></div>`;
    return g;
  }

  window.ToolTabGroup = {
    /**
     * Call after a tool `card` is appended into `box` (and updated with `tc`).
     * If `card` is immediately preceded by a tool card or tab group of the same tool kind,
     * merges them into a single tabbed group card; if already in a group, refreshes tabs/status.
     */
    syncCard(box, card, tc) {
      if (!box || !card) return;
      if (tc && typeof tc === "object") {
        const ea = normEpochMs(tc.endedAt);
        if (ea > 0) card.dataset.ttgEndedAt = String(ea);
        if (typeof tc.durationMs === "number" && Number.isFinite(tc.durationMs) && tc.durationMs >= 0) {
          card.dataset.ttgDurMs = String(Math.round(tc.durationMs));
        }
      }
      const kind = normalizeKind(tc, card);
      if (kind) card.dataset.toolKind = kind;
      if (!card.dataset.ttgLabel || card.dataset.ttgLabel.startsWith("#")) {
        const lbl0 = extractShortTabLabel(tc, card, 0);
        if (lbl0) card.dataset.ttgLabel = lbl0;
      }

      // Update short label whenever rawInput is available
      const existingGroup = card.closest(".tool-tab-group");
      if (existingGroup) {
        const panels = Array.from(existingGroup.querySelectorAll(".ttg-panels > .tool-card"));
        const idx = panels.indexOf(card);
        const nextLbl = extractShortTabLabel(tc, card, idx >= 0 ? idx : 0);
        if (nextLbl && (!card.dataset.ttgLabel || card.dataset.ttgLabel.startsWith("#"))) {
          card.dataset.ttgLabel = nextLbl;
        }
        refreshGroup(existingGroup);
        return;
      }

      if (!kind || card.parentNode !== box) return;
      const prev = card.previousElementSibling;
      if (!prev) return;

      // Case A: previous sibling is already a tab group of the same kind
      if (prev.classList.contains("tool-tab-group") && prev.dataset.toolKind === kind) {
        const panelsBox = prev.querySelector(".ttg-panels");
        const nextIdx = panelsBox.children.length;
        card.dataset.ttgLabel = extractShortTabLabel(tc, card, nextIdx);
        panelsBox.appendChild(card);
        if (prev.dataset.userPicked !== "1") {
          prev.dataset.activeIdx = String(nextIdx);
        }
        refreshGroup(prev);
        return;
      }

      // Case B: previous sibling is a standalone tool card of the same kind -> upgrade both into a group
      if (prev.classList.contains("tool-card") && prev.dataset.toolKind === kind) {
        const group = createGroupElement(kind);
        box.insertBefore(group, prev);
        const panelsBox = group.querySelector(".ttg-panels");
        if (!prev.dataset.ttgLabel) prev.dataset.ttgLabel = extractShortTabLabel(null, prev, 0);
        card.dataset.ttgLabel = extractShortTabLabel(tc, card, 1);
        panelsBox.appendChild(prev);
        panelsBox.appendChild(card);
        group.dataset.activeIdx = "1";
        refreshGroup(group);
      }
    },
  };
})();
