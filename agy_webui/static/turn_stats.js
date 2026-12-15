/* ============================================================================
 * AGY WebUI — Turn 5-Bucket Stats Persistence & Top/Bottom Tiered Renderer
 * Extracted from agy_webui/index.html (L2767-L3224)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const TURN_STATS_STORE_KEY = "agy_turn_stats_v1";
  const TURN_TIMER_STORE_KEY = "agy_turn_timers_v1";

  const escHtml = window.AgyCommon.escHtml;

  function fmtSecSafe(ms) {
    if (typeof window.fmtSec === "function") return window.fmtSec(ms);
    const s = Math.max(0, Number(ms || 0)) / 1000;
    return `${s.toFixed(1)}s`;
  }

  function normMatchSnippet(s, maxLen = 80) {
    return String(s || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  function fmtTurnDurCompact(ms) {
    const v = Math.max(0, Number(ms || 0));
    if (v < 1000) return `${(v / 1000).toFixed(1)}s`;
    const s = v / 1000;
    if (s < 10) return `${s.toFixed(1)}s`;
    if (s < 60) return `${Math.round(s)}s`;
    const m = Math.floor(s / 60);
    const rem = Math.round(s % 60);
    if (rem >= 60) return `${m + 1}m 00s`;
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }

  function loadTurnStatsMap() {
    try {
      const raw = localStorage.getItem(TURN_STATS_STORE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === "object") ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveTurnStatsEntry(sid, entry) {
    if (!sid || !entry || !(entry.totalMs >= 100)) return;
    try {
      const map = loadTurnStatsMap();
      const list = Array.isArray(map[sid]) ? map[sid] : [];
      const idx = list.findIndex((x) => x && x.id === entry.id);
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
      // Keep latest 120 turns per session, and at most 40 sessions
      if (list.length > 120) list.splice(0, list.length - 120);
      map[sid] = list;
      const sids = Object.keys(map);
      if (sids.length > 40) {
        sids.sort((a, b) => {
          const la = map[a]?.[map[a].length - 1]?.savedAt || 0;
          const lb = map[b]?.[map[b].length - 1]?.savedAt || 0;
          return la - lb;
        });
        for (const k of sids.slice(0, sids.length - 40)) delete map[k];
      }
      localStorage.setItem(TURN_STATS_STORE_KEY, JSON.stringify(map));
    } catch {}
  }

  function extractFirstToolSigFromRec(rec) {
    if (!rec || !rec.tools || !rec.tools.size) return "";
    const firstCard = rec.tools.values().next().value;
    if (!firstCard) return "";
    return normMatchSnippet(`${firstCard.dataset.rawTitle || ""}|${firstCard.dataset.rawSig || ""}`, 100);
  }

  function extractFirstToolSigFromItem(item) {
    if (!item) return "";
    let firstTc = null;
    if (Array.isArray(item.segments)) {
      const seg = item.segments.find((s) => s && s.kind === "tool" && s.tool);
      if (seg) firstTc = seg.tool;
    }
    if (!firstTc && Array.isArray(item.tools) && item.tools.length) firstTc = item.tools[0];
    if (!firstTc) return "";
    const tTitle = String(firstTc.title || "").replace(/\s+/g, " ").trim().slice(0, 120);
    let cmdSig = "";
    if (firstTc.rawInput) {
      cmdSig = (typeof firstTc.rawInput === "object")
        ? String(firstTc.rawInput.CommandLine || firstTc.rawInput.Path || JSON.stringify(firstTc.rawInput))
        : String(firstTc.rawInput);
    }
    return normMatchSnippet(`${tTitle}|${cmdSig.replace(/\s+/g, " ").trim().slice(0, 120)}`, 100);
  }

  function finalizeCurrentTurnStats(sid, msgRec) {
    const appState = window.state;
    if (!sid || !msgRec || !appState?.activity) return null;
    const act = appState.activity;
    if (!appState.busy && !act.turnStartAt) return null;
    const now = Date.now();
    if (appState.busy && typeof window.tickActivityTimers === "function") {
      window.tickActivityTimers(now);
    }
    let initMs = Math.max(0, Math.round(act.initMs || 0));
    let thoughtMs = Math.max(0, Math.round(act.thoughtMs || 0));
    const toolMs = Math.max(0, Math.round(act.toolMs || 0));
    const streamMs = Math.max(0, Math.round(act.streamMs || 0));
    const otherMs = Math.max(0, Math.round(act.otherMs || 0));
    const thoughtChars = (msgRec.thoughtText || "").trim().length;
    // Belt-and-suspenders guard for buffered-thought models (e.g. 4H): if thought text arrived
    // after a long silent wait but thoughtMs stayed near 0, shift buffered thinking out of initMs.
    if (thoughtChars >= 25 && thoughtMs < 500 && initMs > 2500) {
      const keepInit = Math.min(1200, Math.round(initMs * 0.15));
      const shift = Math.max(0, initMs - keepInit);
      initMs -= shift;
      thoughtMs += shift;
    }
    const totalMs = initMs + thoughtMs + toolMs + streamMs + otherMs;
    if (totalMs < 100) return null;
    const entry = {
      id: `ts_${act.turnStartAt || now}_${Math.random().toString(36).slice(2, 6)}`,
      totalMs,
      initMs,
      thoughtMs,
      toolMs,
      streamMs,
      otherMs,
      toolCount: msgRec.tools ? msgRec.tools.size : 0,
      replyChars: (msgRec.rawText || "").trim().length,
      thoughtChars,
      textHead: normMatchSnippet(msgRec.rawText, 80),
      thoughtHead: normMatchSnippet(msgRec.thoughtText, 60),
      firstToolSig: extractFirstToolSigFromRec(msgRec),
      turnStartAt: act.turnStartAt || now,
      savedAt: now,
    };
    saveTurnStatsEntry(sid, entry);
    if (typeof msgRec.setTurnStats === "function") msgRec.setTurnStats(entry);
    return entry;
  }

  function finalizeBackgroundTurnStats(doneSid) {
    if (!doneSid) return;
    try {
      const raw = sessionStorage.getItem(TURN_TIMER_STORE_KEY);
      if (!raw) return;
      const map = JSON.parse(raw);
      const saved = map?.[doneSid];
      if (!saved || !saved.turnStartAt) return;
      const now = Date.now();
      const dt = Math.max(0, now - (saved.savedAt || saved.turnStartAt));
      const initMs = Math.max(0, Number(saved.initMs || 0));
      const thoughtMs = Math.max(0, Number(saved.thoughtMs || 0));
      const toolMs = Math.max(0, Number(saved.toolMs || 0));
      const streamMs = Math.max(0, Number(saved.streamMs || 0));
      // Background rooms do not receive live SSE phase transitions; never credit blind elapsed dt to initMs.
      const otherMs = Math.max(0, Number(saved.otherMs || 0)) + dt;
      const totalMs = Math.round(initMs + thoughtMs + toolMs + streamMs + otherMs);
      if (totalMs >= 100) {
        saveTurnStatsEntry(doneSid, {
          id: `ts_bg_${saved.turnStartAt}`,
          totalMs,
          initMs: Math.round(initMs),
          thoughtMs: Math.round(thoughtMs),
          toolMs: Math.round(toolMs),
          streamMs: Math.round(streamMs),
          otherMs: Math.round(otherMs),
          toolCount: 0,
          replyChars: 0,
          thoughtChars: 0,
          textHead: "",
          thoughtHead: "",
          firstToolSig: "",
          turnStartAt: saved.turnStartAt,
          savedAt: now,
          bgFinalized: true,
        });
      }
      delete map[doneSid];
      sessionStorage.setItem(TURN_TIMER_STORE_KEY, JSON.stringify(map));
    } catch {}
  }

  function reconcileHistoryTurnStats(saved, derived, backendStats) {
    if (backendStats && Number(backendStats.totalMs || 0) >= 100) {
      // Prefer live foreground saved stats only if non-bg and has real stream/thought breakdown; otherwise backend 5-bucket wins.
      if (saved && !saved.bgFinalized && !saved.derived && Number(saved.streamMs || 0) >= 100) {
        return saved;
      }
      return backendStats;
    }
    if (!saved) return derived || null;
    if (!derived) return saved;
    // 1) Background-finalized turns missed live SSE phases; merge backend-recorded thought/tool durations with wall totalMs.
    if (saved.bgFinalized) {
      const totalMs = Math.max(Number(saved.totalMs || 0), Number(derived.totalMs || 0));
      let thoughtMs = Math.max(Number(saved.thoughtMs || 0), Number(derived.thoughtMs || 0));
      let toolMs = Math.max(Number(saved.toolMs || 0), Number(derived.toolMs || 0));
      let overlapped = Boolean(derived.overlapped);
      if (thoughtMs + toolMs > totalMs && (thoughtMs + toolMs) > 0) {
        overlapped = true;
        const sum = thoughtMs + toolMs;
        thoughtMs = Math.round((thoughtMs / sum) * totalMs);
        toolMs = Math.max(0, totalMs - thoughtMs);
      }
      const otherMs = Math.max(0, Math.round(totalMs - thoughtMs - toolMs));
      return {
        ...derived,
        id: saved.id || derived.id,
        totalMs: Math.round(totalMs),
        initMs: 0,
        thoughtMs: Math.round(thoughtMs),
        toolMs: Math.round(toolMs),
        streamMs: 0,
        otherMs,
        derived: true,
        overlapped,
      };
    }
    // 2) Self-heal legacy localStorage entries where a buffered first thought got credited to initMs.
    const sInit = Math.max(0, Number(saved.initMs || 0));
    const sThought = Math.max(0, Number(saved.thoughtMs || 0));
    const dThought = Math.max(0, Number(derived.thoughtMs || 0));
    if (sThought < 500 && sInit > 2500 && dThought >= 1500) {
      const keepInit = Math.min(1200, Math.round(sInit * 0.15));
      const maxShift = Math.max(0, sInit - keepInit);
      const shift = Math.min(maxShift, Math.max(0, dThought - sThought));
      if (shift >= 500) {
        return {
          ...saved,
          initMs: Math.round(sInit - shift),
          thoughtMs: Math.round(sThought + shift),
        };
      }
    }
    return saved;
  }

  function matchSavedTurnStats(sid, item, rec, usedIds) {
    if (!sid || !item || item.role !== "ai") return null;
    const map = loadTurnStatsMap();
    const list = Array.isArray(map[sid]) ? map[sid] : [];
    if (!list.length) return null;

    const textHead = normMatchSnippet(rec?.rawText || item.text || "", 80);
    const thoughtHead = normMatchSnippet(rec?.thoughtText || (Array.isArray(item.thoughts) ? item.thoughts.join(" ") : ""), 60);
    const firstToolSig = extractFirstToolSigFromRec(rec) || extractFirstToolSigFromItem(item);
    const createdMs = item.createdAt ? Date.parse(item.createdAt) : 0;

    let best = null;
    let bestScore = 0;
    for (const cand of list) {
      if (!cand || !cand.id || (usedIds && usedIds.has(cand.id))) continue;
      let score = 0;
      if (firstToolSig && cand.firstToolSig && firstToolSig === cand.firstToolSig) score += 60;
      if (textHead && cand.textHead && textHead.length >= 12 && (textHead === cand.textHead || textHead.startsWith(cand.textHead.slice(0, 32)) || cand.textHead.startsWith(textHead.slice(0, 32)))) {
        score += 55;
      }
      if (thoughtHead && cand.thoughtHead && thoughtHead.length >= 16 && thoughtHead.slice(0, 36) === cand.thoughtHead.slice(0, 36)) {
        score += 35;
      }
      if (createdMs && !Number.isNaN(createdMs)) {
        const refTs = cand.turnStartAt || cand.savedAt || 0;
        const diffStart = Math.abs(createdMs - refTs);
        const diffSave = Math.abs(createdMs - (cand.savedAt || refTs));
        const minDiff = Math.min(diffStart, diffSave);
        if (minDiff <= 15000) score += 28;
        else if (minDiff <= 60000) score += 18;
        else if (minDiff <= 180000) score += 10;
        else if (score === 0) continue; // Don't cross-match distant unrelated messages
      }
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    if (best && bestScore >= 18) {
      if (usedIds) usedIds.add(best.id);
      return best;
    }
    return null;
  }

  function deriveHistoryTurnStats(item, prevUserItem) {
    if (!item || item.role !== "ai") return null;
    const segs = Array.isArray(item.segments) ? item.segments : [];
    let rawThoughtMs = 0;
    let rawToolMs = 0;
    let toolCount = 0;
    let thoughtChars = 0;
    if (segs.length) {
      for (const s of segs) {
        if (!s) continue;
        if (s.kind === "thought") {
          rawThoughtMs += Math.max(0, Number(s.durationMs || 0));
          thoughtChars += String(s.text || "").trim().length;
        } else if (s.kind === "tool" && s.tool) {
          toolCount += 1;
          rawToolMs += Math.max(0, Number(s.tool.durationMs || 0));
        }
      }
    } else {
      for (const th of item.thoughts || []) thoughtChars += String(th || "").trim().length;
      for (const tc of item.tools || []) {
        toolCount += 1;
        rawToolMs += Math.max(0, Number(tc?.durationMs || 0));
      }
    }
    let stepSpanMs = 0;
    if (Array.isArray(item.steps) && item.steps.length) {
      const starts = item.steps.map((s) => Number(s?.startedAt || 0)).filter((v) => v > 0);
      const ends = item.steps.map((s) => Number(s?.endedAt || 0)).filter((v) => v > 0);
      if (starts.length && ends.length) {
        const span = Math.max(...ends) - Math.min(...starts);
        if (span > 0 && span <= 7200000) stepSpanMs = span;
      }
    }
    let wallMs = 0;
    if (typeof item.elapsedSec === "number" && Number.isFinite(item.elapsedSec) && item.elapsedSec >= 0.2) {
      wallMs = Math.round(item.elapsedSec * 1000);
    } else if (prevUserItem?.createdAt && item.createdAt) {
      const t1 = Date.parse(prevUserItem.createdAt);
      const t2 = Date.parse(item.createdAt);
      if (!Number.isNaN(t1) && !Number.isNaN(t2)) {
        const diff = t2 - t1;
        if (diff >= 500 && diff <= 7200000) wallMs = diff;
      }
    }
    const hasRecordedDurations = rawThoughtMs >= 100 || rawToolMs >= 100 || stepSpanMs >= 500;
    if (!hasRecordedDurations && wallMs < 1500) return null;

    let totalMs = 0;
    if (wallMs >= Math.max(rawThoughtMs * 0.85, 1000)) {
      totalMs = Math.max(wallMs, stepSpanMs);
    } else if (stepSpanMs >= Math.max(rawThoughtMs, 1000)) {
      totalMs = stepSpanMs;
    } else {
      totalMs = Math.max(rawThoughtMs + rawToolMs, wallMs, stepSpanMs);
    }
    if (totalMs < 200) return null;

    let thoughtMs = Math.round(rawThoughtMs);
    let toolMs = Math.round(rawToolMs);
    let otherMs = 0;
    let overlapped = false;
    if (thoughtMs + toolMs > totalMs && (thoughtMs + toolMs) > 0) {
      // Parallel tools or overlapping spans exceed wall clock; normalize proportionally so buckets sum to totalMs
      overlapped = true;
      const sum = thoughtMs + toolMs;
      thoughtMs = Math.round((thoughtMs / sum) * totalMs);
      toolMs = Math.max(0, totalMs - thoughtMs);
      otherMs = 0;
    } else {
      otherMs = Math.max(0, Math.round(totalMs - thoughtMs - toolMs));
    }
    return {
      id: `ts_drv_${item.id || item.createdAt || Math.random().toString(36).slice(2, 7)}`,
      totalMs: Math.round(totalMs),
      initMs: 0,
      thoughtMs,
      toolMs,
      streamMs: 0,
      otherMs,
      toolCount,
      replyChars: String(item.text || "").trim().length,
      thoughtChars,
      derived: true,
      overlapped,
      rawToolMs: Math.round(rawToolMs),
    };
  }

  function renderTurnStatsToMsg(wrap, rec, stats) {
    if (!wrap || !stats || !(stats.totalMs >= 100)) return;
    const totalMs = Math.max(1, Number(stats.totalMs || 0));
    const isDerived = Boolean(stats.derived);
    const allBuckets = [
      { key: "init", cls: "is-init", ico: "🚀", name: "啟動", ms: Math.max(0, Number(stats.initMs || 0)) },
      { key: "think", cls: "is-think", ico: "🧠", name: "思考", ms: Math.max(0, Number(stats.thoughtMs || 0)) },
      { key: "tool", cls: "is-tool", ico: "🔧", name: "工具", ms: Math.max(0, Number(stats.toolMs || 0)) },
      { key: "stream", cls: "is-stream", ico: "✍️", name: "輸出", ms: Math.max(0, Number(stats.streamMs || 0)) },
      { key: "other", cls: "is-other", ico: "⏳", name: isDerived ? "其餘" : "準備中", ms: Math.max(0, Number(stats.otherMs || 0)), tip: isDerived ? "其餘未單獨計時段（含啟動、回覆與準備參數）" : "讀工具結果、撰寫下一個工具參數等未串流空檔" },
    ];
    const buckets = isDerived
      ? allBuckets.filter((b) => b.key === "think" || b.key === "tool" || b.key === "other")
      : allBuckets;
    const pctNum = (ms) => Math.round((ms / totalMs) * 100);
    const barSegsHtml = buckets
      .filter((b) => b.ms > 0)
      .map((b) => `<span class="mst-seg ${b.cls}" style="width:${Math.max(2, (b.ms / totalMs) * 100).toFixed(2)}%" title="${b.name} ${fmtSecSafe(b.ms)} (${pctNum(b.ms)}%)${b.tip ? " · " + b.tip : ""}"></span>`)
      .join("");
    const totalLabel = fmtTurnDurCompact(totalMs);

    // 1) Top minimal badge + hover/click detail popover (left side next to role tag, never collides with right hover bar)
    const topSlot = wrap.querySelector(".msg-stat-slot");
    if (topSlot) {
      const popRowsHtml = buckets
        .map((b) => {
          const p = pctNum(b.ms);
          const dimCls = b.ms < 100 ? " is-zero" : "";
          const tipAttr = b.tip ? ` title="${escHtml(b.tip)}"` : "";
          return `<div class="mst-pop-row${dimCls}"${tipAttr}>`
            + `<span class="mst-pop-k"><span class="mst-dot ${b.cls}"></span>${b.ico} ${b.name}</span>`
            + `<span class="mst-pop-v">${fmtSecSafe(b.ms)}<span class="mst-pop-pct">${p}%</span></span>`
            + `</div>`;
        })
        .join("");
      const popTitle = isDerived ? "本輪耗時明細（歷史推算）" : "本輪耗時明細";
      const popNote = isDerived
        ? `<div class="mst-pop-note">${stats.overlapped ? "歷史並行工具已按掛鐘比例折算 · " : ""}新輪次將記錄完整即時 5 桶</div>`
        : "";
      topSlot.innerHTML =
        `<span class="msg-stat-wrap">` +
        `<button type="button" class="msg-stat-badge${isDerived ? " is-derived" : ""}" title="本輪總耗時 ${fmtSecSafe(totalMs)}（${isDerived ? "依歷史思考/工具紀錄推算；滑鼠移上或點擊檢視" : "滑鼠移上或點擊檢視 5 桶明細"}）">⏱ ${escHtml(totalLabel)}</button>` +
        `<div class="msg-stat-pop" role="tooltip">` +
        `<div class="mst-pop-head"><span>${popTitle}</span><span class="mst-pop-total">${escHtml(fmtSecSafe(totalMs))}</span></div>` +
        `<div class="mst-bar mst-bar-pop">${barSegsHtml}</div>` +
        `<div class="mst-pop-rows">${popRowsHtml}</div>` +
        popNote +
        `</div></span>`;
      const badgeBtn = topSlot.querySelector(".msg-stat-badge");
      const statWrap = topSlot.querySelector(".msg-stat-wrap");
      if (badgeBtn && statWrap) {
        const syncPopDir = () => {
          const rect = badgeBtn.getBoundingClientRect();
          const chatRect = $("chat")?.getBoundingClientRect();
          const bottomBound = chatRect ? chatRect.bottom : window.innerHeight;
          statWrap.classList.toggle("pop-up", rect.bottom + 196 > bottomBound && rect.top > 210);
        };
        statWrap.addEventListener("mouseenter", syncPopDir);
        badgeBtn.onclick = (e) => {
          e.stopPropagation();
          syncPopDir();
          const isOpen = statWrap.classList.contains("is-pinned");
          document.querySelectorAll(".msg-stat-wrap.is-pinned").forEach((el) => el.classList.remove("is-pinned"));
          if (!isOpen) statWrap.classList.add("is-pinned");
        };
      }
    }

    // 2) Bottom subtle telemetry footnote (Option 3a: hide on very short pure-chat replies to avoid visual echo)
    const footEl = wrap.querySelector(".msg-stat-foot");
    if (footEl) {
      const toolCount = Math.max(Number(stats.toolCount || 0), rec?.tools ? rec.tools.size : 0);
      const replyChars = Math.max(Number(stats.replyChars || 0), (rec?.rawText || "").trim().length);
      const thoughtChars = Math.max(Number(stats.thoughtChars || 0), (rec?.thoughtText || "").trim().length);
      const thoughtBlocks = wrap.querySelectorAll("details.thought").length;
      const hasHeavyBlock = Boolean(wrap.querySelector("details.msg-steps-archive, pre, table, .askq-card"));
      const isShortSimple = toolCount === 0 && !hasHeavyBlock && replyChars <= 260 && thoughtBlocks <= 1 && thoughtChars <= 500;

      if (isShortSimple) {
        footEl.style.display = "none";
        footEl.innerHTML = "";
      } else {
        let visibleBuckets = buckets.filter((b) => b.ms >= 100);
        if (!visibleBuckets.length) {
          const topB = [...buckets].sort((a, b) => b.ms - a.ms)[0];
          if (topB && topB.ms > 0) visibleBuckets = [topB];
        }
        const itemsHtml = visibleBuckets
          .map((b) => `<span class="msf-item ${b.cls}" title="${b.name} ${fmtSecSafe(b.ms)}（佔 ${pctNum(b.ms)}%）">${b.ico} ${b.name} ${escHtml(fmtTurnDurCompact(b.ms))}</span>`)
          .join(`<span class="msf-sep">·</span>`);
        footEl.innerHTML =
          `<div class="msf-left">` +
          `<span class="mst-bar mst-bar-foot" title="5 桶耗時比例">${barSegsHtml}</span>` +
          `<span class="msf-total" title="自發話至回覆完成總計 ${fmtSecSafe(totalMs)}">總 ${escHtml(totalLabel)}</span>` +
          `</div>` +
          `<div class="msf-items">${itemsHtml}</div>`;
        footEl.style.display = "flex";
      }
    }
  }

  document.addEventListener("click", (e) => {
    if (!e.target?.closest?.(".msg-stat-wrap")) {
      document.querySelectorAll(".msg-stat-wrap.is-pinned").forEach((el) => el.classList.remove("is-pinned"));
    }
  });

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.saveTurnStatsEntry = saveTurnStatsEntry;
  window.finalizeCurrentTurnStats = finalizeCurrentTurnStats;
  window.finalizeBackgroundTurnStats = finalizeBackgroundTurnStats;
  window.reconcileHistoryTurnStats = reconcileHistoryTurnStats;
  window.matchSavedTurnStats = matchSavedTurnStats;
  window.deriveHistoryTurnStats = deriveHistoryTurnStats;
  window.renderTurnStatsToMsg = renderTurnStatsToMsg;
  window.TurnStatsUI = {
    saveTurnStatsEntry,
    finalizeCurrentTurnStats,
    finalizeBackgroundTurnStats,
    reconcileHistoryTurnStats,
    matchSavedTurnStats,
    deriveHistoryTurnStats,
    renderTurnStatsToMsg,
  };
})();
