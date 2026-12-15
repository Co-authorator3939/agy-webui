/* ============================================================================
 * AGY WebUI — Activity Bar, Detail Panel & Busy Heartbeat Sync
 * Extracted from agy_webui/index.html (L1897-L2448)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let _lastBusySyncAt = 0;
  let _renderTimer = null;
  let _heartbeatTimer = null;
  let _uiBound = false;

  const escHtml = window.AgyCommon.escHtml;

  function fmtSecSafe(ms) {
    if (typeof window.fmtSec === "function") return window.fmtSec(ms);
    const s = Math.max(0, Number(ms || 0)) / 1000;
    if (s < 60) return s.toFixed(1) + "s";
    const m = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }

  function jumpToToolCard(toolCallId) {
    if (!toolCallId) return false;
    const chat = $("chat");
    if (!chat) return false;
    let target = null;
    for (const el of chat.querySelectorAll(".tool-card[data-tool-call-id]")) {
      if (el.dataset.toolCallId === toolCallId) {
        target = el;
        break;
      }
    }
    if (!target) return false;
    if (window.state) window.state.chatAutoFollow = false;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    const outDet = target.querySelector("details.tool-out");
    if (outDet && outDet.style.display !== "none") {
      outDet.open = true;
    }
    target.classList.remove("is-jump-highlight");
    void target.offsetWidth;
    target.classList.add("is-jump-highlight");
    clearTimeout(target._jumpTimer);
    target._jumpTimer = setTimeout(() => target.classList.remove("is-jump-highlight"), 2200);
    return true;
  }

  function toggleActivityDetail(forceState) {
    const act = window.state?.activity;
    if (!act) return;
    const next = typeof forceState === "boolean" ? forceState : !act.detailOpen;
    act.detailOpen = next;
    act._detailRenderSig = "";
    renderActivityBar();
  }

  function initActivityDetailEvents() {
    const head = $("actHead");
    if (head && !head._actBound) {
      head._actBound = true;
      head.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        toggleActivityDetail();
      });
      head.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleActivityDetail();
        }
      });
    }
    const panel = $("actDetailPanel");
    if (panel && !panel._actBound) {
      panel._actBound = true;
      panel.addEventListener("click", (e) => {
        const jumpBtn = e.target.closest("[data-act-jump-id]");
        if (jumpBtn) {
          e.stopPropagation();
          const tid = jumpBtn.getAttribute("data-act-jump-id");
          const ok = jumpToToolCard(tid);
          if (!ok) {
            const orig = jumpBtn.textContent;
            jumpBtn.textContent = "目前對話尚未顯示卡片";
            setTimeout(() => { jumpBtn.textContent = orig; }, 1600);
          }
          return;
        }
        const copyBtn = e.target.closest("[data-act-copy-cmd]");
        if (copyBtn) {
          e.stopPropagation();
          const cmdBox = copyBtn.closest(".act-task-cmd-box");
          const pre = cmdBox?.querySelector(".act-task-cmd");
          const text = pre ? pre.textContent : "";
          if (text && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(text).then(() => {
              copyBtn.textContent = "✓ 已複製";
              setTimeout(() => { copyBtn.textContent = "複製"; }, 1400);
            }).catch(() => {});
          }
          return;
        }
      });
      panel.addEventListener("toggle", (e) => {
        if (e.target && e.target.classList?.contains("act-recent-box") && window.state?.activity) {
          window.state.activity.recentOpen = Boolean(e.target.open);
        }
      }, true);
    }
  }

  function buildActivityDetailStructureSig(act, activeTools, bgTasksList, recentTools, hasTimer) {
    const toolSig = activeTools
      .map((t) => `${t.id}|${t.status}|${t.maxWaitMs}|${t.summary}|${(t.command || "").length}|${(t.outputPreview || "").length}`)
      .join(";");
    const bgSig = bgTasksList
      .map((b) => `${b.key}|${b.status}|${b.endsAt}|${b.summary}|${(b.outputPreview || "").length}`)
      .join(";");
    const recSig = recentTools
      .map((r) => `${r.id}|${r.status}|${r.durationMs}`)
      .join(";");
    return `${window.state?.busy ? 1 : 0}|${act.phase}|${hasTimer ? 1 : 0}|${toolSig}||${bgSig}||${recSig}`;
  }

  function tickActivityDetailLiveValues(now = Date.now()) {
    const appState = window.state;
    const panel = $("actDetailPanel");
    const act = appState?.activity;
    if (!panel || !act || !act.detailOpen) return;

    for (const el of panel.querySelectorAll("[data-act-dur-id]")) {
      const tid = el.getAttribute("data-act-dur-id");
      const t = act.activeTools.get(tid);
      if (!t) continue;
      const elapsed = Math.max(0, now - (t.startedAt || now));
      el.textContent = `⏱ ${fmtSecSafe(elapsed)}`;
      const card = el.closest(".act-task-card");
      if (card && t.maxWaitMs > 0) {
        const over = elapsed > t.maxWaitMs;
        card.classList.toggle("is-bg-over", over);
      }
    }
    for (const el of panel.querySelectorAll("[data-act-over-id]")) {
      const tid = el.getAttribute("data-act-over-id");
      const t = act.activeTools.get(tid);
      if (!t) continue;
      const elapsed = Math.max(0, now - (t.startedAt || now));
      if (t.maxWaitMs > 0) {
        const over = elapsed > t.maxWaitMs;
        const notifyPart = t.notifyTimeoutMs > 0 ? ` · 逾時提醒上限 ${fmtSecSafe(t.notifyTimeoutMs)}` : "";
        const daemonPart = t.isDaemon ? " · 常駐背景服務" : "";
        el.textContent = over
          ? `已超過 ${fmtSecSafe(t.maxWaitMs)} 同步等待（超出 ${fmtSecSafe(elapsed - t.maxWaitMs)}），目前持續於背景執行並等待回傳${notifyPart}${daemonPart}`
          : `同步等待中 · 初始等待上限 ${fmtSecSafe(t.maxWaitMs)}（剩餘 ${fmtSecSafe(t.maxWaitMs - elapsed)} 轉背景）${notifyPart}${daemonPart}`;
      }
    }
    for (const el of panel.querySelectorAll("[data-act-bg-dur-key]")) {
      const key = el.getAttribute("data-act-bg-dur-key");
      const bt = act.bgTasks.get(key);
      if (!bt) continue;
      if (bt.endsAt > 0) {
        const rem = Math.max(0, bt.endsAt - now);
        el.textContent = rem > 0 ? `⏳ 剩餘 ${fmtSecSafe(rem)}` : "✅ 已到期";
      } else {
        el.textContent = `⏱ 已跑 ${fmtSecSafe(Math.max(0, now - (bt.startedAt || now)))}`;
      }
    }
    const timerRemEl = panel.querySelector("[data-act-timer-rem]");
    if (timerRemEl && act.bgTimer) {
      const rem = Math.max(0, act.bgTimer.endsAt - now);
      timerRemEl.textContent = `剩餘 ${fmtSecSafe(rem)} / ${fmtSecSafe(act.bgTimer.totalMs)}`;
    }
    const phaseSub = panel.querySelector("[data-act-phase-sub]");
    if (phaseSub && appState.busy) {
      const totalElapsed = Math.max(0, now - (act.turnStartAt || now));
      const idleMs = Math.max(0, now - (act.lastEventAt || now));
      const hb = idleMs < 2000 ? "即時串流中" : `最後訊號 ${fmtSecSafe(idleMs)} 前`;
      phaseSub.textContent = `${hb} · 本輪總計 ${fmtSecSafe(totalElapsed)}`;
    }
  }

  function renderActivityDetailPanel(now = Date.now()) {
    const appState = window.state;
    const bar = $("activityBar");
    const panel = $("actDetailPanel");
    const head = $("actHead");
    const act = appState?.activity;
    if (!bar || !panel || !act) return;

    bar.classList.toggle("is-expanded", Boolean(act.detailOpen));
    if (head) head.setAttribute("aria-expanded", act.detailOpen ? "true" : "false");
    if (!act.detailOpen) return;

    // Prune expired schedule tasks automatically if way past due
    const activeTools = Array.from(act.activeTools.values());
    const bgTasksList = Array.from(act.bgTasks.values());
    const recentTools = act.recentTools || [];
    const hasTimer = Boolean(!appState.busy && act.bgTimer && act.bgTimer.endsAt > now);

    const sig = buildActivityDetailStructureSig(act, activeTools, bgTasksList, recentTools, hasTimer);
    if (sig === act._detailRenderSig && panel.childElementCount > 0) {
      tickActivityDetailLiveValues(now);
      return;
    }
    act._detailRenderSig = sig;

    const parts = [];

    // 1. Phase / waiting explanation banner
    const overCount = activeTools.filter((t) => t.maxWaitMs > 0 && (now - (t.startedAt || now)) > t.maxWaitMs).length;
    let bannerText = "";
    let bannerWarn = false;
    if (hasTimer) {
      const rem = Math.max(0, act.bgTimer.endsAt - now);
      bannerText = `⏰ 目前沒有佔用模型思考，系統正在等待背景排程倒數結束後自動喚醒。`;
      parts.push(`
        <div class="act-phase-banner">
          <span>${escHtml(bannerText)}</span>
          <span class="act-phase-sub" data-act-timer-rem>剩餘 ${escHtml(fmtSecSafe(rem))} / ${escHtml(fmtSecSafe(act.bgTimer.totalMs))}</span>
        </div>
      `);
    } else if (activeTools.length > 0) {
      if (overCount > 0) {
        bannerWarn = true;
        bannerText = `⏳ 目前共有 ${activeTools.length} 項工具執行中（其中 ${overCount} 項已超過初始同步等待時間，持續在背景等待結果回傳）。`;
      } else {
        bannerText = `🔧 目前共有 ${activeTools.length} 項工具正在執行並等待結果回傳。`;
      }
    } else if (act.phase === "thinking") {
      bannerText = `💭 模型正在進行深度思考（已思考 ${act.thoughtChars} 字），尚未發起下一個工具呼叫。`;
    } else if (act.phase === "streaming") {
      bannerText = `✍️ 模型正在即時輸出回覆文字（已生成 ${act.replyChars} 字）。`;
    } else if (act.phase === "init" || !act.firstSignalAt) {
      bannerText = `🚀 已送出請求，正在等待模型冷/熱啟動並傳回第一個訊號。`;
    } else {
      bannerText = `📝 上一步已完成，模型正在讀取工具結果或撰寫下一個工具呼叫的參數（例如大段程式碼修改，生成完才會顯示工具卡，並非卡住）。`;
    }
    if (!hasTimer) {
      const totalElapsed = Math.max(0, now - (act.turnStartAt || now));
      const idleMs = Math.max(0, now - (act.lastEventAt || now));
      const hb = idleMs < 2000 ? "即時串流中" : `最後訊號 ${fmtSecSafe(idleMs)} 前`;
      const countPills = [
        activeTools.length > 0 ? `<span class="act-sum-chip is-run">⏳ 執行中 ${activeTools.length}</span>` : "",
        bgTasksList.length > 0 ? `<span class="act-sum-chip is-bg">🛰️ 背景 ${bgTasksList.length}</span>` : "",
        recentTools.length > 0 ? `<span class="act-sum-chip is-done">✓ 完成 ${recentTools.length}</span>` : "",
      ].filter(Boolean).join("");
      parts.push(`
        <div class="act-phase-banner${bannerWarn ? " is-warn" : ""}">
          <span class="act-phase-main">${escHtml(bannerText)}</span>
          <span class="act-phase-right">
            ${countPills ? `<span class="act-sum-chips">${countPills}</span>` : ""}
            <span class="act-phase-sub" data-act-phase-sub>${escHtml(hb)} · 本輪總計 ${escHtml(fmtSecSafe(totalElapsed))}</span>
          </span>
        </div>
      `);
    }

    // 2. Active running / waiting tools
    if (activeTools.length > 0) {
      parts.push(`<div class="act-sec-title"><span>⏳ 正在執行 / 等待回傳（${activeTools.length} 項）</span><span>點「跳到工具卡」可直達對話檢視完整輸出</span></div>`);
      parts.push(`<div class="act-task-list">`);
      for (const t of activeTools) {
        const elapsed = Math.max(0, now - (t.startedAt || now));
        const over = t.maxWaitMs > 0 && elapsed > t.maxWaitMs;
        const notifyPart = t.notifyTimeoutMs > 0 ? ` · 逾時提醒上限 ${fmtSecSafe(t.notifyTimeoutMs)}` : "";
        const daemonPart = t.isDaemon ? " · 常駐背景服務" : "";
        let waitNote = "";
        if (t.maxWaitMs > 0) {
          waitNote = over
            ? `已超過 ${fmtSecSafe(t.maxWaitMs)} 同步等待（超出 ${fmtSecSafe(elapsed - t.maxWaitMs)}），目前持續於背景執行並等待回傳${notifyPart}${daemonPart}`
            : `同步等待中 · 初始等待上限 ${fmtSecSafe(t.maxWaitMs)}（剩餘 ${fmtSecSafe(t.maxWaitMs - elapsed)} 轉背景）${notifyPart}${daemonPart}`;
        } else {
          waitNote = `等待工具完成回傳中${notifyPart}${daemonPart}`;
        }
        const cmdHtml = t.command
          ? `<div class="act-task-cmd-box"><pre class="act-task-cmd">${escHtml(t.command)}</pre><button type="button" class="act-task-copy-btn" data-act-copy-cmd="1">複製</button></div>`
          : "";
        const kvHtml = (t.detailLines && t.detailLines.length)
          ? `<div class="act-task-kv-list">${t.detailLines.map((kv) => `<span class="act-task-kv"><b>${escHtml(kv.k)}：</b><span>${escHtml(kv.v)}</span></span>`).join("")}</div>`
          : "";
        const outHtml = t.outputPreview
          ? `<pre class="act-task-out">${escHtml(t.outputPreview)}</pre>`
          : "";
        const jumpHtml = t.id
          ? `<button type="button" class="act-jump-btn" data-act-jump-id="${escHtml(t.id)}" title="捲動並高亮對話中對應的工具卡">🔍 跳到工具卡</button>`
          : "";

        parts.push(`
          <div class="act-task-card${over ? " is-bg-over" : ""}">
            <div class="act-task-top">
              <div class="act-task-title-wrap">
                <span class="act-task-dot" aria-hidden="true"></span>
                <span class="act-task-kind">${escHtml(t.icon || "🔧")} ${escHtml(t.kindLabel || "工具執行")}</span>
                <span class="act-task-name">${escHtml(t.summary || t.title || "工具執行")}</span>
              </div>
              <div class="act-task-top-right">
                <span class="act-task-dur" data-act-dur-id="${escHtml(t.id)}">⏱ ${escHtml(fmtSecSafe(elapsed))}</span>
                ${jumpHtml}
              </div>
            </div>
            <div class="act-task-wait-note" ${t.maxWaitMs > 0 ? `data-act-over-id="${escHtml(t.id)}"` : ""}>${escHtml(waitNote)}</div>
            ${cmdHtml}
            ${kvHtml}
            ${outHtml}
          </div>
        `);
      }
      parts.push(`</div>`);
    }

    // 3. Known background tasks / subagents / timers
    if (bgTasksList.length > 0) {
      parts.push(`<div class="act-sec-title"><span>🛰️ 本輪已轉背景任務 / 排程（${bgTasksList.length} 項）</span><span>系統完成後將自動通知</span></div>`);
      parts.push(`<div class="act-task-list">`);
      for (const bt of bgTasksList) {
        const durText = bt.endsAt > 0
          ? (bt.endsAt > now ? `⏳ 剩餘 ${fmtSecSafe(bt.endsAt - now)}` : "✅ 已到期")
          : `⏱ 已跑 ${fmtSecSafe(Math.max(0, now - (bt.startedAt || now)))}`;
        const cmdHtml = bt.command
          ? `<div class="act-task-cmd-box"><pre class="act-task-cmd">${escHtml(bt.command)}</pre><button type="button" class="act-task-copy-btn" data-act-copy-cmd="1">複製</button></div>`
          : "";
        const kvHtml = (bt.detailLines && bt.detailLines.length)
          ? `<div class="act-task-kv-list">${bt.detailLines.map((kv) => `<span class="act-task-kv"><b>${escHtml(kv.k)}：</b><span>${escHtml(kv.v)}</span></span>`).join("")}</div>`
          : "";
        const outHtml = bt.outputPreview
          ? `<pre class="act-task-out">${escHtml(bt.outputPreview)}</pre>`
          : "";
        const jumpHtml = bt.toolCallId
          ? `<button type="button" class="act-jump-btn" data-act-jump-id="${escHtml(bt.toolCallId)}" title="捲動並高亮對話中對應的工具卡">🔍 跳到工具卡</button>`
          : "";

        parts.push(`
          <div class="act-task-card is-bg-task">
            <div class="act-task-top">
              <div class="act-task-title-wrap">
                <span class="act-task-dot" aria-hidden="true"></span>
                <span class="act-task-kind">${escHtml(bt.icon || "🛰️")} ${escHtml(bt.kindLabel || "背景任務")}</span>
                <span class="act-task-name">${escHtml(bt.summary || bt.title || "背景任務")}</span>
              </div>
              <div class="act-task-top-right">
                <span class="act-task-dur" data-act-bg-dur-key="${escHtml(bt.key)}">${escHtml(durText)}</span>
                ${jumpHtml}
              </div>
            </div>
            <div class="act-task-wait-note">${escHtml(bt.reason || "於背景持續執行中")}</div>
            ${cmdHtml}
            ${kvHtml}
            ${outHtml}
          </div>
        `);
      }
      parts.push(`</div>`);
    } else if (hasTimer && act.bgTimer) {
      const kvHtml = (act.bgTimer.detailLines && act.bgTimer.detailLines.length)
        ? `<div class="act-task-kv-list">${act.bgTimer.detailLines.map((kv) => `<span class="act-task-kv"><b>${escHtml(kv.k)}：</b><span>${escHtml(kv.v)}</span></span>`).join("")}</div>`
        : "";
      const jumpHtml = act.bgTimer.toolCallId
        ? `<div class="act-task-foot"><button type="button" class="act-jump-btn" data-act-jump-id="${escHtml(act.bgTimer.toolCallId)}">🔍 跳到排程工具卡</button></div>`
        : "";
      parts.push(`
        <div class="act-task-card is-bg-task">
          <div class="act-task-top">
            <div class="act-task-title-wrap">
              <span class="act-task-dot" aria-hidden="true"></span>
              <span class="act-task-kind">⏰ 排程倒數</span>
              <span class="act-task-name">${escHtml(act.bgTimer.label || "排程計時")}</span>
            </div>
            <span class="act-task-dur" data-act-timer-rem>剩餘 ${escHtml(fmtSecSafe(Math.max(0, act.bgTimer.endsAt - now)))}</span>
          </div>
          ${kvHtml}
          ${jumpHtml}
        </div>
      `);
    }

    // 4. Recent completed tools in this turn (collapsible)
    if (recentTools.length > 0) {
      const listRev = recentTools.slice().reverse().slice(0, 12);
      const rowsHtml = listRev.map((r) => {
        const ok = r.status === "completed";
        const stCls = ok ? "ok" : "fail";
        const stIcon = ok ? "✓" : "✕";
        const dur = typeof r.durationMs === "number" ? fmtDurCompact(r.durationMs) : "";
        const jumpBtn = r.id
          ? `<button type="button" class="act-jump-btn" data-act-jump-id="${escHtml(r.id)}">定位</button>`
          : "";
        return `
          <div class="act-recent-row">
            <span class="act-recent-st ${stCls}">${stIcon}</span>
            <span>${escHtml(r.icon || "🔧")}</span>
            <span class="act-recent-name" title="${escHtml(r.summary || r.title || "")}">${escHtml(r.summary || r.title || "工具")}</span>
            ${dur ? `<span class="act-recent-dur">⏱ ${escHtml(dur)}</span>` : ""}
            ${jumpBtn}
          </div>
        `;
      }).join("");
      parts.push(`
        <details class="act-recent-box"${act.recentOpen ? " open" : ""}>
          <summary>✅ 本輪已完成工具紀錄（${recentTools.length} 項）</summary>
          <div class="act-recent-list">${rowsHtml}</div>
        </details>
      `);
    }

    panel.innerHTML = parts.join("");
  }

  function fmtDurCompact(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return ms < 100 ? "<0.1s" : `${(ms / 1000).toFixed(1)}s`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }

  function tickLiveToolCardDurations(now = Date.now()) {
    const running = document.querySelectorAll(".tool-card.is-running[data-started-at]");
    for (const card of running) {
      const t0 = Number(card.dataset.startedAt || 0);
      if (!t0) continue;
      const durEl = card.querySelector(".tool-dur-badge");
      if (durEl) {
        durEl.textContent = `⏱ ${fmtDurCompact(now - t0)}`;
        durEl.style.display = "inline-flex";
      }
    }
    if (window.state?.activeAiMsg && typeof window.state.activeAiMsg.tickThoughtDuration === "function") {
      window.state.activeAiMsg.tickThoughtDuration(now);
    }
    const activeStepRows = document.querySelectorAll("#liveStepsBody .lsd-row.is-in_progress[data-started-at]");
    for (const row of activeStepRows) {
      const t0 = Number(row.dataset.startedAt || 0);
      if (!t0) continue;
      const durEl = row.querySelector(".lsd-st-dur");
      if (durEl) durEl.textContent = `⏱ ${fmtDurCompact(Math.max(0, now - t0))}`;
    }
  }

  function renderActivityBar() {
    const appState = window.state;
    const bar = $("activityBar");
    const act = appState?.activity;
    if (!bar || !act) return;
    const now = Date.now();
    if (typeof window.tickActivityTimers === "function") window.tickActivityTimers(now);
    if (appState.busy) tickLiveToolCardDurations(now);
    const pill = $("actDetailPill");
    const lbl = $("actLabel");

    const updatePill = (text, isWarn = false) => {
      if (!pill) return;
      pill.textContent = act.detailOpen ? "收起明細" : text;
      pill.className = "act-detail-pill" + (isWarn && !act.detailOpen ? " is-warn" : "");
    };

    if (!appState.busy) {
      if (act.bgTimer && act.bgTimer.endsAt > now) {
        const rem = act.bgTimer.endsAt - now;
        const pct = Math.max(0, Math.min(100, ((act.bgTimer.totalMs - rem) / act.bgTimer.totalMs) * 100));
        bar.classList.add("show");
        const timersWrap = $("actTimers");
        if (timersWrap) timersWrap.style.display = "none";
        const fullLbl = `⏰ 排程倒數中：${act.bgTimer.label}`;
        if (lbl) {
          lbl.textContent = fullLbl;
          lbl.title = fullLbl;
        }
        const metaEl = $("actMeta");
        if (metaEl) {
          metaEl.textContent = `剩餘 ${fmtSecSafe(rem)} / ${fmtSecSafe(act.bgTimer.totalMs)}`;
          metaEl.className = "activity-meta";
        }
        const fillEl = $("actFill");
        if (fillEl) {
          fillEl.className = "act-fill";
          fillEl.style.width = `${pct.toFixed(1)}%`;
        }
        updatePill("查看排程", false);
        renderActivityDetailPanel(now);
        return;
      }
      act.bgTimer = null;
      act.detailOpen = false;
      act._detailRenderSig = "";
      bar.classList.remove("show", "is-expanded");
      return;
    }

    bar.classList.add("show");
    const timersWrap = $("actTimers");
    if (timersWrap) timersWrap.style.display = "inline-flex";
    if (typeof window.updateActivityTimerPills === "function") window.updateActivityTimerPills();
    if (typeof window.persistTurnTimers === "function") window.persistTurnTimers(appState.sessionId, false);
    const totalElapsed = now - (act.turnStartAt || now);
    const idleMs = now - (act.lastEventAt || now);
    const tools = Array.from(act.activeTools.values());
    const bgCnt = act.bgTasks ? act.bgTasks.size : 0;
    const fill = $("actFill");
    const meta = $("actMeta");

    if (tools.length > 0) {
      // Prefer a running tool that has an explicit timeout
      const primary = tools.find((t) => t.maxWaitMs > 0) || tools[tools.length - 1];
      const tElapsed = now - primary.startedAt;
      const multiTag = tools.length > 1 ? ` (+${tools.length - 1} 並行)` : "";
      if (primary.maxWaitMs > 0) {
        const pct = Math.min(100, (tElapsed / primary.maxWaitMs) * 100);
        const over = tElapsed > primary.maxWaitMs;
        const fullLbl = over
          ? `⏳ 已轉背景執行（持續等待）：${primary.summary}${multiTag}`
          : `🔧 ${primary.isSchedule ? "建立排程" : "指令執行中"}：${primary.summary}${multiTag}`;
        if (lbl) {
          lbl.textContent = fullLbl;
          lbl.title = `${fullLbl}（點擊展開完整指令與等待明細）`;
        }
        if (meta) {
          meta.textContent = over
            ? `當前 ${fmtSecSafe(tElapsed)}（上限 ${fmtSecSafe(primary.maxWaitMs)}）· 總 ${fmtSecSafe(totalElapsed)}`
            : `${fmtSecSafe(tElapsed)} / ${fmtSecSafe(primary.maxWaitMs)} · 總 ${fmtSecSafe(totalElapsed)}`;
          meta.className = over ? "activity-meta stale" : "activity-meta";
        }
        if (fill) {
          fill.className = over ? "act-fill warn indeterminate" : "act-fill";
          fill.style.width = `${pct.toFixed(1)}%`;
        }
        const totalTasks = tools.length + bgCnt;
        const pillText = totalTasks > 1 ? `查看 ${totalTasks} 項` : "點開看詳情";
        updatePill(pillText, over);
        renderActivityDetailPanel(now);
        return;
      }
      const fullLbl = `${primary.icon || "🔧"} ${primary.kindLabel || "工具執行"}：${primary.summary}${multiTag}`;
      if (lbl) {
        lbl.textContent = fullLbl;
        lbl.title = `${fullLbl}（點擊展開詳細執行項目）`;
      }
      if (meta) {
        meta.textContent = `當前 ${fmtSecSafe(tElapsed)} · 總 ${fmtSecSafe(totalElapsed)}`;
        meta.className = idleMs > 45000 ? "activity-meta stuck" : idleMs > 15000 ? "activity-meta stale" : "activity-meta";
      }
      if (fill) {
        fill.className = idleMs > 45000 ? "act-fill warn indeterminate" : "act-fill indeterminate";
      }
      const totalTasks = tools.length + bgCnt;
      updatePill(totalTasks > 1 ? `查看 ${totalTasks} 項` : "查看詳情", idleMs > 45000);
      renderActivityDetailPanel(now);
      return;
    }

    let phaseLbl = "";
    if (act.phase === "thinking") {
      phaseLbl = `💭 深度思考中…（已思考 ${act.thoughtChars} 字）`;
    } else if (act.phase === "streaming") {
      phaseLbl = `✍️ 正在輸出回覆…（已生成 ${act.replyChars} 字）`;
    } else if (act.phase === "init" || !act.firstSignalAt) {
      phaseLbl = `🚀 模型啟動中（等待首個訊號）…`;
    } else {
      phaseLbl = `📝 模型準備下一步中（讀取結果或撰寫工具參數）…`;
    }
    if (bgCnt > 0) phaseLbl += ` · 🛰️ ${bgCnt} 項背景執行中`;
    if (lbl) {
      lbl.textContent = phaseLbl;
      lbl.title = `${phaseLbl}（點擊展開本輪明細）`;
    }

    const hb = idleMs < 2000 ? "串流中" : `最後訊號 ${fmtSecSafe(idleMs)} 前`;
    if (meta) {
      meta.textContent = idleMs > 45000
        ? `⚠️ ${hb}（可能久等，可點強制插話/停止）· 總 ${fmtSecSafe(totalElapsed)}`
        : `${hb} · 總 ${fmtSecSafe(totalElapsed)}`;
      meta.className = idleMs > 45000 ? "activity-meta stuck" : idleMs > 15000 ? "activity-meta stale" : "activity-meta";
    }
    if (fill) {
      fill.className = idleMs > 45000 ? "act-fill warn indeterminate" : "act-fill indeterminate";
    }
    updatePill(bgCnt > 0 ? `背景 ${bgCnt} 項` : "詳情", bgCnt > 0 || idleMs > 45000);
    renderActivityDetailPanel(now);
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    initActivityDetailEvents();

    if (!_renderTimer) {
      _renderTimer = setInterval(renderActivityBar, 250);
    }

    if (!_heartbeatTimer) {
      _heartbeatTimer = setInterval(async () => {
        const appState = window.state;
        if (!appState || !appState.busy || !appState.activity) return;
        const now = Date.now();
        const idleMs = now - (appState.activity.lastEventAt || now);
        if (idleMs > 6000 && (now - _lastBusySyncAt) > 6000) {
          _lastBusySyncAt = now;
          try {
            if (typeof window.api !== "function") return;
            const st = await window.api("/api/status");
            if (!st.promptBusy && window.state?.busy) {
              if (typeof window.setBusy === "function") window.setBusy(false);
              window.state.activeAiMsg = null;
              window.state.activeUserMsg = null;
              if (typeof window.refreshContext === "function") window.refreshContext();
              if (typeof window.refreshQuota === "function") window.refreshQuota(false);
            }
          } catch {}
        }
      }, 2000);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.jumpToToolCard = jumpToToolCard;
  window.toggleActivityDetail = toggleActivityDetail;
  window.initActivityDetailEvents = initActivityDetailEvents;
  window.buildActivityDetailStructureSig = buildActivityDetailStructureSig;
  window.tickActivityDetailLiveValues = tickActivityDetailLiveValues;
  window.renderActivityDetailPanel = renderActivityDetailPanel;
  window.fmtDurCompact = fmtDurCompact;
  window.tickLiveToolCardDurations = tickLiveToolCardDurations;
  window.renderActivityBar = renderActivityBar;
  window.ActivityBarPanelUI = {
    bindUi,
    jumpToToolCard,
    toggleActivityDetail,
    initActivityDetailEvents,
    buildActivityDetailStructureSig,
    tickActivityDetailLiveValues,
    renderActivityDetailPanel,
    fmtDurCompact,
    tickLiveToolCardDurations,
    renderActivityBar,
  };
})();
