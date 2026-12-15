/* ============================================================================
 * AGY WebUI — Live Local Todo Dock (Above Composer, Local Strata Only)
 * Displays structured `todo_write` checklists in real time without touching
 * cloud AGY CLI sessions.
 * ============================================================================ */
(() => {
  "use strict";

  let currentSessionId = "";
  let currentTodos = [];
  let currentGoal = null;
  let collapsed = true;
  let userExpandedOnce = false;
  let dismissedForKey = "";

  function ensureStyles() {
    if (document.getElementById("localTodoDockStyles")) return;
    const style = document.createElement("style");
    style.id = "localTodoDockStyles";
    style.textContent = `
      .local-todo-dock {
        position: absolute;
        left: 50%;
        bottom: 10px;
        transform: translateX(-50%);
        width: min(540px, calc(100% - 28px));
        z-index: 42;
        display: none;
        margin: 0;
        border-radius: 11px;
        border: 1px solid rgba(139, 92, 246, 0.42);
        background: rgba(18, 22, 36, 0.94);
        backdrop-filter: blur(10px);
        box-shadow: 0 10px 30px rgba(2, 6, 23, 0.56);
        overflow: hidden;
        font-size: 12.5px;
      }
      .local-todo-dock.is-collapsed {
        width: auto;
        max-width: min(540px, calc(100% - 28px));
      }
      .local-todo-dock.is-visible {
        display: block;
      }
      .local-todo-dock.is-all-done {
        border-color: rgba(52, 211, 153, 0.38);
      }
      .ltd-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 11px;
        cursor: pointer;
        user-select: none;
        background: rgba(139, 92, 246, 0.08);
      }
      .local-todo-dock.is-all-done .ltd-head {
        background: rgba(52, 211, 153, 0.08);
      }
      .ltd-head:hover {
        background: rgba(139, 92, 246, 0.14);
      }
      .ltd-title {
        font-weight: 600;
        color: #e2e8f0;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        white-space: nowrap;
      }
      .ltd-stats {
        color: #94a3b8;
        font-size: 11.5px;
        white-space: nowrap;
      }
      .ltd-stats strong {
        color: #c4b5fd;
        font-weight: 600;
      }
      .local-todo-dock.is-all-done .ltd-stats strong {
        color: #6ee7b7;
      }
      .ltd-bar-wrap {
        flex: 1;
        min-width: 48px;
        max-width: 160px;
        height: 5px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.18);
        overflow: hidden;
        margin-left: auto;
      }
      .ltd-bar-fill {
        height: 100%;
        border-radius: 999px;
        background: linear-gradient(90deg, #8b5cf6, #38bdf8);
        transition: width 0.25s ease;
      }
      .local-todo-dock.is-all-done .ltd-bar-fill {
        background: linear-gradient(90deg, #10b981, #34d399);
      }
      .ltd-pct {
        font-size: 11px;
        color: #94a3b8;
        min-width: 32px;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      .ltd-btn {
        border: none;
        background: transparent;
        color: #94a3b8;
        cursor: pointer;
        padding: 2px 5px;
        border-radius: 5px;
        font-size: 12px;
        line-height: 1;
      }
      .ltd-btn:hover {
        color: #f8fafc;
        background: rgba(148, 163, 184, 0.16);
      }
      .ltd-list {
        max-height: 168px;
        overflow-y: auto;
        padding: 6px 12px 8px 12px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        border-top: 1px solid rgba(148, 163, 184, 0.12);
      }
      .local-todo-dock.is-collapsed .ltd-list {
        display: none;
      }
      .ltd-item {
        display: flex;
        align-items: flex-start;
        gap: 7px;
        line-height: 1.45;
        color: #cbd5e1;
      }
      .ltd-item.is-completed {
        color: #64748b;
        text-decoration: line-through;
      }
      .ltd-item.is-cancelled {
        color: #475569;
        text-decoration: line-through;
      }
      .ltd-item.is-in-progress {
        color: #f1f5f9;
        font-weight: 500;
      }
      .ltd-ico {
        flex-shrink: 0;
        width: 16px;
        text-align: center;
        font-size: 12px;
        margin-top: 1px;
      }
      .ltd-text {
        flex: 1;
        word-break: break-word;
      }
      .ltd-tag {
        flex-shrink: 0;
        font-size: 10.5px;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(139, 92, 246, 0.22);
        color: #ddd6fe;
        margin-top: 1px;
      }
      .ltd-goal-strip {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 7px 11px;
        background: linear-gradient(90deg, rgba(99, 102, 241, 0.14), rgba(56, 189, 248, 0.08));
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      }
      .ltd-goal-strip.is-completed {
        background: linear-gradient(90deg, rgba(16, 185, 129, 0.14), rgba(52, 211, 153, 0.06));
      }
      .ltd-goal-strip.is-blocked {
        background: linear-gradient(90deg, rgba(244, 63, 94, 0.16), rgba(251, 113, 133, 0.06));
      }
      .ltd-goal-strip.is-paused {
        background: linear-gradient(90deg, rgba(245, 158, 11, 0.14), rgba(251, 191, 36, 0.05));
      }
      .ltd-goal-badge {
        flex-shrink: 0;
        font-size: 10.5px;
        font-weight: 600;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(139, 92, 246, 0.28);
        color: #ede9fe;
        white-space: nowrap;
      }
      .ltd-goal-strip.is-completed .ltd-goal-badge {
        background: rgba(16, 185, 129, 0.26);
        color: #a7f3d0;
      }
      .ltd-goal-strip.is-blocked .ltd-goal-badge {
        background: rgba(244, 63, 94, 0.28);
        color: #fecdd3;
      }
      .ltd-goal-strip.is-paused .ltd-goal-badge {
        background: rgba(245, 158, 11, 0.26);
        color: #fde68a;
      }
      .ltd-goal-body {
        flex: 1;
        min-width: 0;
      }
      .ltd-goal-obj {
        color: #f1f5f9;
        font-weight: 500;
        line-height: 1.38;
        word-break: break-word;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      #localTodoDock.is-collapsed .ltd-goal-strip {
        display: none;
      }
      .ltd-inline-goal-pill {
        display: none;
        font-size: 11px;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(139, 92, 246, 0.24);
        color: #ddd6fe;
        white-space: nowrap;
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #localTodoDock.is-collapsed .ltd-inline-goal-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      #localTodoDock.is-all-done .ltd-inline-goal-pill {
        background: rgba(16, 185, 129, 0.22);
        color: #a7f3d0;
      }
      #chat {
        padding-bottom: 40px !important;
      }
      .ltd-goal-sub {
        margin-top: 2px;
        font-size: 11px;
        color: #94a3b8;
        line-height: 1.35;
        word-break: break-word;
      }
      .ltd-goal-meta {
        flex-shrink: 0;
        font-size: 11px;
        color: #94a3b8;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .local-sources-strip {
        margin-top: 10px;
        padding-top: 9px;
        border-top: 1px dashed rgba(148, 163, 184, 0.22);
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .lss-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11.5px;
        color: #94a3b8;
      }
      .lss-head-left {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        color: #cbd5e1;
      }
      .lss-toggle {
        border: 1px solid rgba(99, 102, 241, 0.35);
        background: rgba(99, 102, 241, 0.12);
        color: #c7d2fe;
        border-radius: 999px;
        padding: 1px 8px;
        font-size: 11px;
        cursor: pointer;
        transition: background 0.15s ease;
      }
      .lss-toggle:hover {
        background: rgba(99, 102, 241, 0.24);
      }
      .lss-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .lss-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        max-width: 100%;
        padding: 4px 9px;
        border-radius: 8px;
        border: 1px solid rgba(56, 189, 248, 0.28);
        background: rgba(15, 23, 42, 0.72);
        color: #7dd3fc;
        text-decoration: none;
        font-size: 11.5px;
        line-height: 1.3;
        transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
      }
      .lss-pill:hover {
        border-color: rgba(56, 189, 248, 0.65);
        background: rgba(30, 41, 59, 0.92);
        color: #bae6fd;
        transform: translateY(-1px);
      }
      .lss-pill.is-fetched {
        border-color: rgba(52, 211, 153, 0.38);
        background: rgba(6, 78, 59, 0.24);
      }
      .lss-pill.is-fetched:hover {
        border-color: rgba(52, 211, 153, 0.75);
        background: rgba(6, 78, 59, 0.42);
      }
      .lss-idx {
        color: #94a3b8;
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
      }
      .lss-title {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 240px;
        color: #e2e8f0;
      }
      .lss-dom {
        color: #7dd3fc;
        font-size: 11px;
        flex-shrink: 0;
      }
      .lss-full-badge {
        font-size: 10px;
        padding: 0 5px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.22);
        color: #6ee7b7;
        border: 1px solid rgba(16, 185, 129, 0.35);
        flex-shrink: 0;
      }
      .lss-pill.is-hidden {
        display: none;
      }
    `;
    document.head.appendChild(style);
  }
  ensureStyles();

  const esc = window.AgyCommon.escHtml;

  function ensureHost() {
    ensureStyles();
    let el = document.getElementById("localTodoDock");
    if (el) return el;
    const stage = document.getElementById("chatStage") || document.querySelector("footer.composer .composer-inner");
    if (!stage) return null;
    el = document.createElement("div");
    el.id = "localTodoDock";
    el.className = "local-todo-dock";
    el.setAttribute("aria-label", "本地任務進度清單");
    stage.appendChild(el);
    return el;
  }

  function stateKey(sid, list, goal) {
    const tPart = (list || []).map((t) => `${t.id || ""}|${t.status || ""}|${t.content || ""}`).join(";");
    const gPart =
      goal && goal.objective
        ? `${goal.id || ""}|${goal.revision || 0}|${goal.status || ""}|${goal.rounds_used || 0}|${goal.objective}`
        : "";
    return `${sid}:${gPart}::${tPart}`;
  }

  function render() {
    const el = ensureHost();
    if (!el) return;
    const sid = currentSessionId || "";
    const isLocal = sid.startsWith("local_") || sid.startsWith("local:");
    const list = Array.isArray(currentTodos) ? currentTodos.filter((t) => t && t.content) : [];
    const goal = currentGoal && typeof currentGoal === "object" && currentGoal.objective ? currentGoal : null;

    if (!isLocal || (!list.length && !goal)) {
      el.classList.remove("is-visible");
      el.innerHTML = "";
      return;
    }

    const key = stateKey(sid, list, goal);
    if (dismissedForKey && dismissedForKey === key) {
      el.classList.remove("is-visible");
      return;
    }

    const total = list.length;
    const done = list.filter((t) => t.status === "completed").length;
    const inProg = list.filter((t) => t.status === "in_progress").length;
    const pending = list.filter((t) => t.status === "pending").length;
    const pct = total > 0 ? Math.round((done / total) * 100) : goal && goal.status === "completed" ? 100 : 0;
    const allDone =
      (total > 0 && done === total && (!goal || goal.status === "completed")) ||
      (total === 0 && goal && goal.status === "completed");
    if (allDone && !userExpandedOnce) {
      collapsed = true;
    }

    el.classList.add("is-visible");
    el.classList.toggle("is-collapsed", collapsed);
    el.classList.toggle("is-all-done", allDone);

    let goalHtml = "";
    let inlineGoalPill = "";
    if (goal) {
      const gst = String(goal.status || "active");
      const badgeMap = {
        active: "🎯 長期目標",
        paused: "⏸ 已暫停",
        completed: "✅ 目標達成",
        blocked: "⚠ 已阻塞",
      };
      const used = Number(goal.rounds_used || 0);
      const maxR = Number(goal.max_goal_rounds || 12);
      const metaLabel =
        gst === "completed"
          ? "已結案"
          : gst === "paused"
          ? "已暫停"
          : gst === "blocked"
          ? "待排除"
          : used > 0
          ? `第 ${used}/${maxR} 輪`
          : "進行中";
      const subText =
        gst === "blocked" && goal.blocked_reason
          ? `卡點：${goal.blocked_reason}`
          : goal.summary
          ? `進度：${goal.summary}`
          : "";
      inlineGoalPill = `<span class="ltd-inline-goal-pill" title="${esc(goal.objective)}">${badgeMap[gst] || "🎯 目標"} · ${esc(goal.objective)}</span>`;
      goalHtml = `
        <div class="ltd-goal-strip is-${esc(gst)}">
          <span class="ltd-goal-badge">${badgeMap[gst] || "🎯 目標"}</span>
          <div class="ltd-goal-body">
            <div class="ltd-goal-obj">${esc(goal.objective)}</div>
            ${subText ? `<div class="ltd-goal-sub">${esc(subText)}</div>` : ""}
          </div>
          <span class="ltd-goal-meta">${esc(metaLabel)}</span>
          ${!list.length ? `<button type="button" class="ltd-btn" id="ltdCollapseBtnOnly" title="${collapsed ? "展開" : "收合"}">${collapsed ? "▸" : "▾"}</button><button type="button" class="ltd-btn" id="ltdHideBtn" title="暫時隱藏（有新進度時自動再顯示）">×</button>` : ""}
        </div>
      `;
    }

    let todoBlockHtml = "";
    if (list.length) {
      const statParts = [];
      if (inProg > 0) statParts.push(`<strong>${inProg} 進行中</strong>`);
      if (pending > 0) statParts.push(`${pending} 待處理`);
      if (done > 0) statParts.push(`${done} 已完成`);
      const statsHtml = statParts.join(" · ") || `${total} 項`;

      const icoMap = {
        completed: "✅",
        in_progress: "🔄",
        pending: "⬜",
        cancelled: "✕",
      };

      const rowsHtml = list
        .map((t) => {
          const st = String(t.status || "pending");
          const cls =
            st === "completed"
              ? "is-completed"
              : st === "in_progress"
              ? "is-in-progress"
              : st === "cancelled"
              ? "is-cancelled"
              : "";
          const tag = st === "in_progress" ? `<span class="ltd-tag">進行中</span>` : "";
          return `<div class="ltd-item ${cls}"><span class="ltd-ico">${icoMap[st] || "⬜"}</span><span class="ltd-text">${esc(t.content)}</span>${tag}</div>`;
        })
        .join("");

      todoBlockHtml = `
        <div class="ltd-head" id="ltdToggleHead" title="點擊展開／收合任務清單">
          ${inlineGoalPill}
          <span class="ltd-title">📋 任務</span>
          <span class="ltd-stats">${statsHtml}</span>
          <div class="ltd-bar-wrap"><div class="ltd-bar-fill" style="width:${pct}%"></div></div>
          <span class="ltd-pct">${pct}%</span>
          <button type="button" class="ltd-btn" id="ltdCollapseBtn" title="${collapsed ? "展開" : "收合"}">${collapsed ? "▸" : "▾"}</button>
          <button type="button" class="ltd-btn" id="ltdHideBtn" title="暫時隱藏（有新進度時自動再顯示）">×</button>
        </div>
        <div class="ltd-list">${rowsHtml}</div>
      `;
    } else if (goal && collapsed) {
      todoBlockHtml = `
        <div class="ltd-head" id="ltdToggleHead" title="點擊展開／收合長期目標">
          ${inlineGoalPill}
          <span class="ltd-stats" style="margin-left:auto;">${esc(goal.status === "completed" ? "已結案" : "進行中")}</span>
          <button type="button" class="ltd-btn" id="ltdCollapseBtn" title="展開">▸</button>
          <button type="button" class="ltd-btn" id="ltdHideBtn" title="暫時隱藏">×</button>
        </div>
      `;
    }

    const chatEl = document.getElementById("chat");
    const wasNearBottom = Boolean(
      chatEl && (chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 280)
    );
    el.innerHTML = `${goalHtml}${todoBlockHtml}`;
    if (wasNearBottom && chatEl) {
      requestAnimationFrame(() => {
        chatEl.scrollTop = chatEl.scrollHeight;
      });
    }

    const head = el.querySelector("#ltdToggleHead");
    const hideBtn = el.querySelector("#ltdHideBtn");
    if (head) {
      head.addEventListener("click", (e) => {
        if (e.target && e.target.closest("#ltdHideBtn")) return;
        collapsed = !collapsed;
        if (!collapsed) userExpandedOnce = true;
        render();
      });
    }
    const collapseOnly = el.querySelector("#ltdCollapseBtnOnly");
    if (collapseOnly) {
      collapseOnly.addEventListener("click", (e) => {
        e.stopPropagation();
        collapsed = !collapsed;
        if (!collapsed) userExpandedOnce = true;
        render();
      });
    }
    if (hideBtn) {
      hideBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dismissedForKey = key;
        render();
      });
    }
  }

  function setTodos(sessionId, todos) {
    const sid = String(sessionId || "");
    const activeSid = (window.state && window.state.sessionId) || "";
    if (activeSid && sid && sid !== activeSid) return;
    currentSessionId = sid || activeSid;
    currentTodos = Array.isArray(todos) ? todos : [];
    const newKey = stateKey(currentSessionId, currentTodos, currentGoal);
    if (dismissedForKey && dismissedForKey !== newKey) {
      dismissedForKey = "";
    }
    render();
  }

  function setGoal(sessionId, goal) {
    const sid = String(sessionId || "");
    const activeSid = (window.state && window.state.sessionId) || "";
    if (activeSid && sid && sid !== activeSid) return;
    currentSessionId = sid || activeSid;
    currentGoal = goal && typeof goal === "object" && goal.objective ? goal : null;
    const newKey = stateKey(currentSessionId, currentTodos, currentGoal);
    if (dismissedForKey && dismissedForKey !== newKey) {
      dismissedForKey = "";
    }
    render();
  }

  function syncSession(sessionId, todos, goal) {
    currentSessionId = String(sessionId || "");
    currentTodos = Array.isArray(todos) ? todos : [];
    currentGoal = goal && typeof goal === "object" && goal.objective ? goal : null;
    dismissedForKey = "";
    render();
  }

  window.LocalTodoDock = {
    setTodos,
    setGoal,
    syncSession,
    clear: () => {
      currentTodos = [];
      currentGoal = null;
      render();
    },
  };
})();
