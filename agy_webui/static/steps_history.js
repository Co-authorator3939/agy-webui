/* ============================================================================
 * AGY WebUI — Topbar All-Session Execution Steps History Panel
 * Extracted from agy_webui/index.html (L7025-L7374)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const escHtml = window.AgyCommon.escHtml;

  function fmtLocalTime(iso) {
    if (typeof window.formatLocalTime === "function") return window.formatLocalTime(iso);
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return "";
    }
  }

  function fmtDur(ms) {
    if (typeof window.fmtDurCompact === "function") return window.fmtDurCompact(ms);
    const n = Number(ms || 0);
    if (n < 1000) return `${Math.round(n)}ms`;
    const s = n / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return `${m}m${r}s`;
  }

  function normSteps(steps) {
    if (typeof window.normalizeLiveSteps === "function") return window.normalizeLiveSteps(steps);
    return Array.isArray(steps) ? steps : [];
  }

  function getStepsHistoryStore(sid) {
    const appState = window.state;
    const key = sid || appState?.sessionId || "__default";
    if (!appState || !appState.sessionStepsHistory) {
      return { entries: [], fullLoaded: false, loading: false };
    }
    let st = appState.sessionStepsHistory.get(key);
    if (!st) {
      st = { entries: [], fullLoaded: false, loading: false };
      appState.sessionStepsHistory.set(key, st);
    }
    return st;
  }

  function parseStepSortTs(createdAt, fallback = 0) {
    if (!createdAt) return fallback;
    const n = Date.parse(String(createdAt));
    return Number.isFinite(n) ? n : fallback;
  }

  function makeStepsHistoryId(item, steps) {
    const norm = Array.isArray(steps) ? steps : [];
    const firstTitle = (norm[0]?.title || "").slice(0, 32);
    const lastTitle = (norm[norm.length - 1]?.title || "").slice(0, 24);
    return `hist:${item?.createdAt || ""}:${norm.length}:${firstTitle}:${lastTitle}`;
  }

  function shortStepsModelName(m) {
    const s = String(m || "").toLowerCase();
    if (!s) return "";
    if (s.includes("neon")) return "4N";
    if (s.includes("hydrogen")) return "4H";
    if (s.includes("carbon")) return "4C";
    if (s.includes("argon")) return "4A";
    if (s.includes("3.8-flash") || s.includes("flash")) return "3.8F";
    if (s.includes("opus")) return "Opus";
    if (s.includes("sonnet")) return "Sonnet";
    if (s.includes("strata") || s.includes("local")) return "Strata";
    return m.slice(0, 12);
  }

  function stepsTitleSignature(steps) {
    return (Array.isArray(steps) ? steps : []).map((s) => String(s?.title || "").trim()).join("||");
  }

  function upsertSessionStepsHistory(sid, entry) {
    const appState = window.state || {};
    const key = sid || appState.sessionId || "__default";
    const normStepsList = normSteps(entry.steps);
    if (!normStepsList.length) return;
    const st = getStepsHistoryStore(key);
    const id = entry.id || makeStepsHistoryId(entry, normStepsList);
    let idx = st.entries.findIndex((e) => e.id === id);
    // Deduplicate reattached-running live turn against its matching transcript entry
    if (idx < 0 && entry.isLive && st.entries.length) {
      const sig = stepsTitleSignature(normStepsList);
      const lastIdx = st.entries.length - 1;
      if (stepsTitleSignature(st.entries[lastIdx].steps) === sig) {
        idx = lastIdx;
      }
    }
    const nextObj = {
      id: idx >= 0 && entry.isLive ? `live:${key}` : id,
      createdAt: entry.createdAt || "",
      sortTs: entry.sortTs || parseStepSortTs(entry.createdAt, Date.now()),
      model: entry.model || "",
      steps: normStepsList,
      isLive: Boolean(entry.isLive),
      msgEl: entry.msgEl || null,
    };
    if (idx >= 0) {
      const prev = st.entries[idx];
      st.entries[idx] = {
        ...prev,
        ...nextObj,
        model: nextObj.model || prev.model,
        msgEl: nextObj.msgEl || prev.msgEl,
        createdAt: nextObj.createdAt || prev.createdAt,
        sortTs: prev.sortTs || nextObj.sortTs,
      };
    } else {
      st.entries.push(nextObj);
    }
    st.entries.sort((a, b) => (a.sortTs || 0) - (b.sortTs || 0));
    if (key === (appState.sessionId || "__default")) renderStepsHistoryUI(key);
  }

  function finalizeLiveStepsInHistory(sid, steps, meta = {}) {
    const appState = window.state || {};
    const key = sid || appState.sessionId || "__default";
    const normStepsList = normSteps(steps);
    if (!normStepsList.length) return;
    const st = getStepsHistoryStore(key);
    const liveId = `live:${key}`;
    const liveIdx = st.entries.findIndex((e) => e.id === liveId);
    const doneId = `done:${Date.now()}:${normStepsList.length}:${(normStepsList[0]?.title || "").slice(0, 24)}`;
    const finalizedEntry = {
      id: doneId,
      createdAt: meta.createdAt || new Date().toISOString(),
      sortTs: meta.sortTs || Date.now(),
      model: meta.model || "",
      steps: normStepsList,
      isLive: false,
      msgEl: meta.msgEl || null,
    };
    if (liveIdx >= 0) {
      const prev = st.entries[liveIdx];
      st.entries[liveIdx] = {
        ...finalizedEntry,
        model: finalizedEntry.model || prev.model,
        msgEl: finalizedEntry.msgEl || prev.msgEl,
      };
    } else {
      st.entries.push(finalizedEntry);
    }
    st.entries.sort((a, b) => (a.sortTs || 0) - (b.sortTs || 0));
    if (key === (appState.sessionId || "__default")) renderStepsHistoryUI(key);
  }

  async function backfillSessionStepsHistory(sid, startBefore) {
    if (!sid || !startBefore || startBefore <= 0) return;
    const appState = window.state || {};
    const st = getStepsHistoryStore(sid);
    if (st.fullLoaded || st.loading) return;
    st.loading = true;
    if (sid === appState.sessionId) renderStepsHistoryUI(sid);
    try {
      let cursor = startBefore;
      let guard = 0;
      while (cursor > 0 && guard < 15) {
        guard += 1;
        const h = typeof window.api === "function"
          ? await window.api(`/api/history?sessionId=${encodeURIComponent(sid)}&before=${cursor}&limit=100`).catch(() => null)
          : null;
        if (!h || !Array.isArray(h.items) || !h.items.length) break;
        for (const it of h.items) {
          if (it.role === "ai" && Array.isArray(it.steps) && it.steps.length) {
            upsertSessionStepsHistory(sid, {
              id: makeStepsHistoryId(it, it.steps),
              createdAt: it.createdAt || "",
              sortTs: parseStepSortTs(it.createdAt, 0),
              model: it.model || "",
              steps: it.steps,
              isLive: false,
              msgEl: null,
            });
          }
        }
        if (!h.hasMore || !h.nextBefore || h.nextBefore >= cursor) break;
        cursor = h.nextBefore;
      }
      st.fullLoaded = true;
    } finally {
      st.loading = false;
      if (sid === (window.state?.sessionId)) renderStepsHistoryUI(sid);
    }
  }

  function jumpToStepsMsg(msgEl) {
    if (!msgEl || !document.body.contains(msgEl)) return;
    if (typeof window.setChatAutoFollow === "function") window.setChatAutoFollow(false);
    const wrap = $("stepsHistWrap");
    if (wrap) wrap.classList.remove("open");
    msgEl.scrollIntoView({ behavior: "smooth", block: "center" });
    const det = msgEl.querySelector("details.msg-steps-archive");
    if (det) det.open = true;
    msgEl.classList.remove("steps-jump-flash");
    void msgEl.offsetWidth;
    msgEl.classList.add("steps-jump-flash");
    setTimeout(() => msgEl.classList.remove("steps-jump-flash"), 1400);
  }

  function formatStepsHistoryTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return fmtLocalTime(iso);
      const now = new Date();
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      if (
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate()
      ) {
        return `${hh}:${mm}`;
      }
      const mo = String(d.getMonth() + 1).padStart(2, "0");
      const da = String(d.getDate()).padStart(2, "0");
      return `${mo}/${da} ${hh}:${mm}`;
    } catch {
      return fmtLocalTime(iso);
    }
  }

  function renderStepsHistoryUI(sid) {
    const appState = window.state || {};
    const targetSid = sid !== undefined ? sid : appState.sessionId;
    const btn = $("stepsHistBtn");
    const badge = $("stepsHistBadge");
    const pop = $("stepsHistPopover");
    if (!btn || !badge || !pop) return;
    const prevScrollTop = pop.querySelector(".shp-list")?.scrollTop || 0;
    const key = targetSid || "__default";
    const st = getStepsHistoryStore(key);
    const allEntries = st.entries || [];
    const totalRuns = allEntries.length;
    const hasLive = allEntries.some((e) => e.isLive);

    badge.textContent = String(totalRuns);
    btn.classList.toggle("has-items", totalRuns > 0);
    btn.classList.toggle("has-live", hasLive);

    let totalSteps = 0;
    let totalDone = 0;
    for (const e of allEntries) {
      for (const s of e.steps) {
        totalSteps += 1;
        if (s.status === "done" || s.status === "skipped") totalDone += 1;
      }
    }

    const filterMode = appState.stepsHistFilter || "all";
    const indexed = allEntries.map((e, i) => ({ entry: e, num: i + 1 }));
    const filtered = indexed.filter(({ entry }) => {
      if (filterMode !== "incomplete") return true;
      return entry.isLive || entry.steps.some((s) => s.status !== "done" && s.status !== "skipped");
    });
    filtered.reverse(); // newest first

    const labelMap = {
      done: ["✓", "已完成"],
      in_progress: ["●", "執行中"],
      pending: ["○", "待執行"],
      skipped: ["−", "已跳過"],
      failed: ["×", "失敗"],
    };

    let listHtml = "";
    if (!filtered.length) {
      listHtml = totalRuns === 0
        ? `<div class="shp-empty">這間對話尚未出現過多步驟任務紀錄（<code>update_steps</code>）。<br>當AI 助手規劃多步驟清單時，所有輪次的進度與歷史都會自動彙整在這裡 ✨</div>`
        : `<div class="shp-empty">太棒了！此對話的 <strong>${totalRuns} 組</strong>執行步驟已全部完成 🎉</div>`;
    } else {
      listHtml = filtered
        .map(({ entry, num }, visIdx) => {
          const steps = entry.steps;
          const tot = steps.length;
          const doneCnt = steps.filter((s) => s.status === "done").length;
          const skipCnt = steps.filter((s) => s.status === "skipped").length;
          const failCnt = steps.filter((s) => s.status === "failed").length;
          const allDone = !entry.isLive && failCnt === 0 && (doneCnt + skipCnt) === tot;
          const cardCls = "shp-card" + (entry.isLive ? " is-live" : allDone ? " all-done" : failCnt > 0 ? " has-fail" : "");
          const shouldOpen = appState.stepsHistExpandAll || entry.isLive || visIdx === 0;

          let durMs = 0;
          for (const s of steps) {
            if (typeof s.durationMs === "number" && s.durationMs > 0) durMs += s.durationMs;
          }
          const metaParts = [];
          const tStr = formatStepsHistoryTime(entry.createdAt);
          if (tStr) metaParts.push(tStr);
          if (durMs >= 100) metaParts.push(`⏱ ${fmtDur(durMs)}`);
          const mShort = shortStepsModelName(entry.model);
          if (mShort) metaParts.push(mShort);

          const pillTxt = entry.isLive
            ? `⚡ 執行中 ${doneCnt}/${tot}`
            : failCnt > 0
              ? `${doneCnt}/${tot} · ${failCnt} 失敗`
              : `${doneCnt}/${tot} steps`;

          const canJump = Boolean(entry.msgEl && document.body.contains(entry.msgEl));
          const rightAction = canJump
            ? `<button type="button" class="shp-jump-btn" data-jump-id="${escHtml(entry.id)}">↗ 定位</button>`
            : `<span class="shp-earlier-tag">${entry.isLive ? "進行中" : "更早歷史"}</span>`;

          const rowsHtml = steps
            .map((s) => {
              const [ic, bdg] = labelMap[s.status] || labelMap.pending;
              const dHtml = typeof s.durationMs === "number" && s.durationMs >= 100
                ? `<span class="lsd-st-dur">⏱ ${fmtDur(s.durationMs)}</span>`
                : "";
              return `<div class="lsd-row is-${s.status}">`
                + `<span class="lsd-st-ico">${ic}</span>`
                + `<span class="lsd-st-title">${escHtml(s.title)}</span>`
                + dHtml
                + `<span class="lsd-st-badge">${bdg}</span>`
                + `</div>`;
            })
            .join("");

          return `<details class="${cardCls}"${shouldOpen ? " open" : ""}>`
            + `<summary class="shp-card-head">`
            +   `<span class="shp-card-left">`
            +     `<span class="shp-caret">▸</span>`
            +     `<span class="shp-idx">#${num}</span>`
            +     `<span class="shp-pill">${escHtml(pillTxt)}</span>`
            +     (metaParts.length ? `<span class="shp-meta">${escHtml(metaParts.join(" · "))}</span>` : "")
            +   `</span>`
            +   `<span class="shp-card-right">${rightAction}</span>`
            + `</summary>`
            + `<div class="shp-card-body">${rowsHtml}</div>`
            + `</details>`;
        })
        .join("");
    }

    const subText = totalRuns
      ? `共 ${totalRuns} 組任務 · ${totalDone}/${totalSteps} 步完成${st.loading ? " · 掃描更早歷史中…" : ""}`
      : (st.loading ? "正在掃描此對話歷史…" : "目前無多步驟紀錄");

    pop.innerHTML =
      `<div class="shp-head">` +
        `<div class="shp-title-col">` +
          `<span class="shp-title">📋 全對話執行步驟紀錄</span>` +
          `<span class="shp-sub">${escHtml(subText)}</span>` +
        `</div>` +
        `<div class="shp-head-actions">` +
          `<button type="button" class="shp-mini-btn ${filterMode === "incomplete" ? "active" : ""}" data-shp-act="filter">${filterMode === "incomplete" ? "顯示全部" : "只看未完"}</button>` +
          `<button type="button" class="shp-mini-btn" data-shp-act="expand">${appState.stepsHistExpandAll ? "收合舊項" : "全部展開"}</button>` +
          `<button type="button" class="shp-mini-btn" data-shp-act="close" title="關閉">✕</button>` +
        `</div>` +
      `</div>` +
      `<div class="shp-list">${listHtml}</div>` +
      `<div class="shp-foot">` +
        `<span>涵蓋本對話從頭至今所有任務清單</span>` +
        `<span>${st.fullLoaded ? "✓ 已掃描全歷史" : (st.loading ? "⏳ 載入中" : "0 額度本機彙整")}</span>` +
      `</div>`;

    const newListEl = pop.querySelector(".shp-list");
    if (newListEl && prevScrollTop > 0) newListEl.scrollTop = prevScrollTop;

    pop.querySelectorAll("[data-jump-id]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const targetId = b.getAttribute("data-jump-id");
        const found = allEntries.find((e) => e.id === targetId);
        if (found?.msgEl) jumpToStepsMsg(found.msgEl);
      });
    });
    pop.querySelectorAll("[data-shp-act]").forEach((b) => {
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const act = b.getAttribute("data-shp-act");
        if (act === "close") {
          $("stepsHistWrap")?.classList.remove("open");
          if (typeof window.syncTopbarPopoverState === "function") window.syncTopbarPopoverState();
        } else if (act === "filter") {
          if (window.state) {
            window.state.stepsHistFilter = window.state.stepsHistFilter === "incomplete" ? "all" : "incomplete";
          }
          renderStepsHistoryUI(key);
        } else if (act === "expand") {
          if (window.state) {
            window.state.stepsHistExpandAll = !window.state.stepsHistExpandAll;
          }
          renderStepsHistoryUI(key);
        }
      });
    });
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.getStepsHistoryStore = getStepsHistoryStore;
  window.parseStepSortTs = parseStepSortTs;
  window.makeStepsHistoryId = makeStepsHistoryId;
  window.upsertSessionStepsHistory = upsertSessionStepsHistory;
  window.finalizeLiveStepsInHistory = finalizeLiveStepsInHistory;
  window.backfillSessionStepsHistory = backfillSessionStepsHistory;
  window.renderStepsHistoryUI = renderStepsHistoryUI;
  window.StepsHistoryUI = {
    getStepsHistoryStore,
    parseStepSortTs,
    makeStepsHistoryId,
    upsertSessionStepsHistory,
    finalizeLiveStepsInHistory,
    backfillSessionStepsHistory,
    renderStepsHistoryUI,
  };
})();
