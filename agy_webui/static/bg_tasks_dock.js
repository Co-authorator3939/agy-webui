/* ============================================================================
 * AGY WebUI — Right-Edge Floating Background Tasks & Process Monitor Dock
 * ----------------------------------------------------------------------------
 * 獨立零侵入模組：停靠在右側助手空間頭像列正下方，整合：
 *  1) 活躍任務（當前對話背景/常駐任務 + 全局 ACP/子代理/本地/系統任務 + 強制中止）
 *  2) 本機程序（PID / RAM / Port / 命令列 + 兩段確認安全強殺 + 核心防誤殺保護）
 *  3) 排程器（每日排程狀態與上次執行摘要 + 立即執行）
 * ============================================================================ */
(() => {
  "use strict";

  const POS_LS_KEY = "agy_bg_tasks_dock_pos_v1";
  const TAB_LS_KEY = "agy_bg_tasks_dock_tab_v1";
  const STYLE_ID = "agy-bg-tasks-dock-style";

  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = `
      body.mod-off-bgtasksdock .bgd-head-wrap,
      body.mod-off-bgtasksdock .bgd-panel {
        display: none !important;
      }
      .bgd-head-wrap {
        position: fixed;
        right: 18px;
        top: 104px;
        z-index: 63;
        display: flex;
        align-items: center;
        justify-content: center;
        pointer-events: auto;
        transition: top 0.16s ease, opacity 0.16s ease;
      }
      .bgd-head-wrap.is-idle { opacity: 0.62; }
      .bgd-head-wrap.is-idle:hover { opacity: 1; }
      .bgd-head-wrap.is-idle .bgd-head-btn {
        border-color: rgba(148, 163, 184, 0.36);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.35);
      }
      .bgd-head-btn {
        position: relative;
        width: 44px;
        height: 44px;
        border-radius: 50%;
        border: 2px solid rgba(56, 189, 248, 0.58);
        background: radial-gradient(circle at 30% 25%, rgba(30, 58, 95, 0.96), rgba(15, 23, 42, 0.96));
        color: #e2e8f0;
        font-size: 20px;
        line-height: 1;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 8px 22px rgba(0, 0, 0, 0.45), 0 0 14px rgba(56, 189, 248, 0.22);
        transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
      }
      .bgd-head-btn:hover {
        transform: scale(1.09);
        border-color: #7dd3fc;
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55), 0 0 18px rgba(56, 189, 248, 0.4);
      }
      .bgd-head-btn.is-open {
        border-color: #34d399;
        box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.22), 0 8px 22px rgba(0, 0, 0, 0.5);
      }
      .bgd-head-dot {
        position: absolute;
        left: -1px;
        bottom: 0;
        width: 11px;
        height: 11px;
        border-radius: 50%;
        background: #34d399;
        border: 2px solid #0f131a;
        animation: bgdPulse 1.3s ease-in-out infinite;
      }
      .bgd-head-badge {
        position: absolute;
        top: -3px;
        right: -3px;
        min-width: 19px;
        height: 19px;
        padding: 0 5px;
        border-radius: 999px;
        background: #0ea5e9;
        color: #fff;
        font-size: 10.5px;
        font-weight: 700;
        border: 2px solid #0f131a;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .bgd-head-tip {
        position: absolute;
        right: calc(100% + 10px);
        top: 50%;
        transform: translateY(-50%);
        padding: 5px 10px;
        border-radius: 8px;
        background: rgba(15, 21, 32, 0.96);
        border: 1px solid rgba(148, 163, 184, 0.34);
        color: #f1f5f9;
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        pointer-events: none;
        opacity: 0;
        transition: opacity 0.14s ease;
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.48);
      }
      .bgd-head-wrap:hover .bgd-head-tip { opacity: 1; }
      @keyframes bgdPulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.22); opacity: 0.72; }
      }

      /* Floating Window */
      .bgd-win {
        position: fixed;
        right: 76px;
        top: 146px;
        width: 448px;
        max-width: calc(100vw - 96px);
        height: 500px;
        min-width: 340px;
        min-height: 290px;
        max-height: calc(100vh - 100px);
        z-index: 1210;
        display: none;
        flex-direction: column;
        border-radius: 14px;
        background: rgba(15, 21, 33, 0.97);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        border: 1px solid rgba(56, 189, 248, 0.36);
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        color: #e2e8f0;
        overflow: hidden;
        resize: both;
      }
      .bgd-win.is-open { display: flex; }
      .bgd-win-head {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: linear-gradient(180deg, rgba(30, 41, 59, 0.94), rgba(20, 28, 44, 0.94));
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        cursor: move;
        user-select: none;
      }
      .bgd-win-title {
        display: flex;
        align-items: center;
        gap: 7px;
        font-size: 13px;
        font-weight: 700;
        color: #f1f5f9;
        min-width: 0;
      }
      .bgd-win-sub {
        font-size: 11px;
        font-weight: 600;
        padding: 1px 8px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.16);
        color: #6ee7b7;
        border: 1px solid rgba(52, 211, 153, 0.34);
        white-space: nowrap;
      }
      .bgd-win-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .bgd-icon-btn {
        border: 0;
        background: transparent;
        color: #94a3b8;
        font-size: 13px;
        width: 26px;
        height: 26px;
        border-radius: 7px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: background 0.14s, color 0.14s;
      }
      .bgd-icon-btn:hover {
        background: rgba(148, 163, 184, 0.16);
        color: #f8fafc;
      }

      /* Telemetry Summary Strip */
      .bgd-summary {
        flex: 0 0 auto;
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 6px;
        padding: 8px 10px 6px;
        background: rgba(12, 18, 30, 0.72);
        border-bottom: 1px solid rgba(148, 163, 184, 0.12);
      }
      .bgd-stat {
        background: rgba(24, 34, 52, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.15);
        border-radius: 8px;
        padding: 5px 8px;
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
      }
      .bgd-stat-label {
        font-size: 10.5px;
        color: #94a3b8;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .bgd-stat-val {
        font-size: 12.5px;
        font-weight: 700;
        color: #f1f5f9;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .bgd-stat-val.is-hot { color: #34d399; }

      /* Tabs */
      .bgd-tabs {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        background: rgba(15, 22, 36, 0.85);
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      }
      .bgd-tab {
        flex: 1 1 0;
        border: 1px solid rgba(148, 163, 184, 0.18);
        background: rgba(24, 34, 52, 0.65);
        color: #94a3b8;
        font-size: 11.5px;
        font-weight: 600;
        padding: 5px 6px;
        border-radius: 8px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        transition: background 0.14s, color 0.14s, border-color 0.14s;
        white-space: nowrap;
      }
      .bgd-tab:hover {
        color: #e2e8f0;
        border-color: rgba(125, 211, 252, 0.35);
      }
      .bgd-tab.is-active {
        background: rgba(14, 165, 233, 0.18);
        border-color: rgba(56, 189, 248, 0.5);
        color: #e0f2fe;
      }
      .bgd-tab-cnt {
        font-size: 10px;
        padding: 0 5px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.2);
        color: #cbd5e1;
      }
      .bgd-tab.is-active .bgd-tab-cnt {
        background: rgba(56, 189, 248, 0.28);
        color: #bae6fd;
      }

      .bgd-win-body {
        flex: 1 1 auto;
        overflow-y: auto;
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .bgd-sec-title {
        font-size: 11px;
        font-weight: 700;
        color: #94a3b8;
        letter-spacing: 0.03em;
        padding: 2px 2px 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .bgd-empty {
        text-align: center;
        color: #94a3b8;
        font-size: 12px;
        padding: 18px 12px;
        line-height: 1.65;
        background: rgba(20, 29, 45, 0.55);
        border: 1px dashed rgba(148, 163, 184, 0.22);
        border-radius: 10px;
      }
      .bgd-banner {
        font-size: 11.5px;
        line-height: 1.5;
        padding: 8px 10px;
        border-radius: 9px;
        background: rgba(245, 158, 11, 0.12);
        border: 1px solid rgba(251, 191, 36, 0.34);
        color: #fde68a;
      }
      .bgd-toast {
        font-size: 11.5px;
        padding: 6px 10px;
        border-radius: 8px;
        background: rgba(16, 185, 129, 0.16);
        border: 1px solid rgba(52, 211, 153, 0.38);
        color: #a7f3d0;
      }
      .bgd-toast.is-err {
        background: rgba(239, 68, 68, 0.16);
        border-color: rgba(248, 113, 113, 0.42);
        color: #fecaca;
      }

      .bgd-card {
        border-radius: 10px;
        background: rgba(24, 33, 50, 0.92);
        border: 1px solid rgba(148, 163, 184, 0.18);
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .bgd-card.is-daemon {
        border-color: rgba(52, 211, 153, 0.36);
        background: rgba(18, 34, 44, 0.92);
      }
      .bgd-card.is-protected {
        border-color: rgba(148, 163, 184, 0.22);
        background: rgba(19, 26, 39, 0.78);
      }
      .bgd-card-top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
      }
      .bgd-card-title-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 5px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .bgd-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #34d399;
        box-shadow: 0 0 8px rgba(52, 211, 153, 0.75);
        flex: 0 0 auto;
      }
      .bgd-dot.is-idle {
        background: #64748b;
        box-shadow: none;
      }
      .bgd-pill {
        font-size: 10.5px;
        font-weight: 600;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.15);
        color: #7dd3fc;
        border: 1px solid rgba(56, 189, 248, 0.3);
        white-space: nowrap;
      }
      .bgd-pill.is-port {
        background: rgba(168, 85, 247, 0.16);
        color: #d8b4fe;
        border-color: rgba(192, 132, 252, 0.34);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }
      .bgd-pill.is-safe {
        background: rgba(100, 116, 139, 0.2);
        color: #cbd5e1;
        border-color: rgba(148, 163, 184, 0.34);
      }
      .bgd-card.is-daemon .bgd-pill:not(.is-port):not(.is-safe) {
        background: rgba(16, 185, 129, 0.16);
        color: #6ee7b7;
        border-color: rgba(52, 211, 153, 0.34);
      }
      .bgd-card-name {
        font-size: 12.5px;
        font-weight: 700;
        color: #f1f5f9;
        word-break: break-word;
      }
      .bgd-dur {
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        color: #93c5fd;
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .bgd-meta-line {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
        font-size: 11px;
        color: #94a3b8;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }
      .bgd-cmd {
        margin: 0;
        padding: 5px 8px;
        border-radius: 7px;
        background: rgba(9, 13, 22, 0.85);
        border: 1px solid rgba(148, 163, 184, 0.14);
        color: #cbd5e1;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-all;
        max-height: 66px;
        overflow-y: auto;
      }
      .bgd-out {
        margin: 0;
        padding: 6px 8px;
        border-radius: 7px;
        background: rgba(10, 16, 28, 0.72);
        border-left: 2px solid rgba(56, 189, 248, 0.45);
        color: #94a3b8;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 86px;
        overflow-y: auto;
      }
      .bgd-card-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        flex-wrap: wrap;
      }
      .bgd-note {
        font-size: 11px;
        color: #94a3b8;
        flex: 1 1 auto;
        min-width: 120px;
      }
      .bgd-btns {
        display: flex;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
      }
      .bgd-mini-btn {
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.85);
        color: #cbd5e1;
        font-size: 11px;
        padding: 2px 8px;
        border-radius: 6px;
        cursor: pointer;
        transition: background 0.14s, border-color 0.14s, color 0.14s;
        white-space: nowrap;
      }
      .bgd-mini-btn:hover {
        background: rgba(56, 189, 248, 0.18);
        border-color: rgba(56, 189, 248, 0.48);
        color: #f8fafc;
      }
      .bgd-mini-btn.is-danger {
        border-color: rgba(248, 113, 113, 0.4);
        background: rgba(127, 29, 29, 0.35);
        color: #fca5a5;
      }
      .bgd-mini-btn.is-danger:hover {
        background: rgba(220, 38, 38, 0.32);
        border-color: rgba(248, 113, 113, 0.72);
        color: #fff;
      }
      .bgd-mini-btn.is-confirm {
        border-color: #f87171;
        background: #dc2626;
        color: #fff;
        font-weight: 700;
      }
      .bgd-log-box {
        margin: 4px 0 0;
        padding: 7px 8px;
        border-radius: 7px;
        background: #090d16;
        border: 1px solid rgba(56, 189, 248, 0.28);
        color: #e2e8f0;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 140px;
        overflow-y: auto;
      }
      .bgd-win-foot {
        flex: 0 0 auto;
        padding: 6px 12px;
        border-top: 1px solid rgba(148, 163, 184, 0.14);
        background: rgba(13, 18, 28, 0.92);
        font-size: 11px;
        color: #94a3b8;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
    `;
    document.head.appendChild(st);
  }

  const escHtml = window.AgyCommon.escHtml;

  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 60) return `${m}m ${rem}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function extractLogPath(text) {
    if (!text) return "";
    const m = String(text).match(/file:\/\/\/([^\s\n"'<>]+\.log)/i);
    if (m && m[1]) return decodeURIComponent(m[1]);
    const m2 = String(text).match(/([A-Za-z]:[\\/][^\s\n"'<>]+\.log)/i);
    return m2 && m2[1] ? m2[1] : "";
  }

  function extractJsonField(rawText, key) {
    if (!rawText) return "";
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
    const m = String(rawText).match(re);
    if (!m || !m[1]) return "";
    let val = m[1];
    try {
      val = JSON.parse(`"${val}"`);
    } catch {
      val = val.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      try {
        const inner = JSON.parse(val);
        if (typeof inner === "string") val = inner;
      } catch {
        val = val.slice(1, -1);
      }
    }
    return val.trim();
  }

  function parseClockToMs(clockStr, nowMs) {
    if (!clockStr) return 0;
    const parts = clockStr.split(":").map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return 0;
    const d = new Date(nowMs);
    d.setHours(parts[0], parts[1], parts[2], 0);
    let ts = d.getTime();
    if (ts > nowMs + 60000) ts -= 86400000;
    return ts;
  }

  // ── 1. 建立右側懸浮氣泡與可拖曳視窗 ────────────────────────────────────────
  const headWrap = document.createElement("div");
  headWrap.id = "bgTasksDockHead";
  headWrap.className = "bgd-head-wrap";
  headWrap.innerHTML = `
    <span class="bgd-head-tip" id="bgdHeadTip">後台任務與服務監視</span>
    <button type="button" class="bgd-head-btn" id="bgdHeadBtn" aria-label="檢視後台任務與背景服務">
      <span>🛰️</span>
      <span class="bgd-head-dot" id="bgdHeadDot"></span>
      <span class="bgd-head-badge" id="bgdHeadBadge">0</span>
    </button>
  `;
  document.body.appendChild(headWrap);

  const winEl = document.createElement("div");
  winEl.id = "bgTasksDockWin";
  winEl.className = "bgd-win";
  winEl.innerHTML = `
    <div class="bgd-win-head" id="bgdWinHead">
      <div class="bgd-win-title">
        <span>🛰️ 後台任務與服務監視</span>
        <span class="bgd-win-sub" id="bgdWinSub">待命中</span>
      </div>
      <div class="bgd-win-actions">
        <button type="button" class="bgd-icon-btn" id="bgdRefreshBtn" title="立即重新整理全部資料">↻</button>
        <button type="button" class="bgd-icon-btn" id="bgdMinBtn" title="收成右側氣泡">—</button>
      </div>
    </div>
    <div class="bgd-summary" id="bgdSummary">
      <div class="bgd-stat">
        <span class="bgd-stat-label">⚡ 活躍 / ACP</span>
        <span class="bgd-stat-val" id="bgdStatActive">0 · 0/3</span>
      </div>
      <div class="bgd-stat">
        <span class="bgd-stat-label">🌐 對話背景服務</span>
        <span class="bgd-stat-val" id="bgdStatProcs">--</span>
      </div>
      <div class="bgd-stat">
        <span class="bgd-stat-label">⏰ 啟用排程</span>
        <span class="bgd-stat-val" id="bgdStatSched">--</span>
      </div>
    </div>
    <div class="bgd-tabs" id="bgdTabs">
      <button type="button" class="bgd-tab" data-tab="active">⚡ 活躍任務 <span class="bgd-tab-cnt" id="bgdCntActive">0</span></button>
      <button type="button" class="bgd-tab" data-tab="procs">🌐 背景服務 <span class="bgd-tab-cnt" id="bgdCntProcs">-</span></button>
      <button type="button" class="bgd-tab" data-tab="sched">⏰ 排程器 <span class="bgd-tab-cnt" id="bgdCntSched">-</span></button>
    </div>
    <div class="bgd-win-body" id="bgdWinBody"></div>
    <div class="bgd-win-foot">
      <span id="bgdFootStatus">重整頁面不會中斷獨立背景服務，點擊來源對話可快速跳回</span>
      <span>按標題列可拖曳</span>
    </div>
  `;
  document.body.appendChild(winEl);

  const headBtn = headWrap.querySelector("#bgdHeadBtn");
  const headTip = headWrap.querySelector("#bgdHeadTip");
  const headBadge = headWrap.querySelector("#bgdHeadBadge");
  const winHead = winEl.querySelector("#bgdWinHead");
  const winSub = winEl.querySelector("#bgdWinSub");
  const winBody = winEl.querySelector("#bgdWinBody");
  const minBtn = winEl.querySelector("#bgdMinBtn");
  const refreshBtn = winEl.querySelector("#bgdRefreshBtn");
  const statActive = winEl.querySelector("#bgdStatActive");
  const statProcs = winEl.querySelector("#bgdStatProcs");
  const statSched = winEl.querySelector("#bgdStatSched");
  const cntActive = winEl.querySelector("#bgdCntActive");
  const cntProcs = winEl.querySelector("#bgdCntProcs");
  const cntSched = winEl.querySelector("#bgdCntSched");
  const footStatus = winEl.querySelector("#bgdFootStatus");

  let isOpen = false;
  let activeTab = localStorage.getItem(TAB_LS_KEY) || "active";
  if (!["active", "procs", "sched"].includes(activeTab)) activeTab = "active";
  let lastSig = "";
  const openLogs = new Map();
  let confirmKillPid = 0;
  let confirmKillTimer = null;
  let toastMsg = null; // { text, isErr, until }

  // 遠端 API 快取
  const remoteState = {
    pool: null,
    procs: [],
    procsSupported: true,
    procsError: "",
    procsUpdatedAt: 0,
    killableCount: 0,
    schedules: [],
    lastFetchAt: 0,
    fetching: false,
  };

  function showToast(text, isErr = false) {
    toastMsg = { text, isErr, until: Date.now() + 4500 };
    lastSig = "";
    renderTasks(true);
  }

  function syncTabButtons() {
    winEl.querySelectorAll(".bgd-tab").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.tab === activeTab);
    });
  }
  syncTabButtons();

  winEl.querySelectorAll(".bgd-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab || "active";
      try { localStorage.setItem(TAB_LS_KEY, activeTab); } catch {}
      syncTabButtons();
      lastSig = "";
      if (activeTab === "procs" && Date.now() - remoteState.procsUpdatedAt > 2500) {
        fetchRemoteTelemetry(true);
      } else {
        renderTasks(true);
      }
    });
  });

  // 還原上次拖曳位置
  try {
    const saved = JSON.parse(localStorage.getItem(POS_LS_KEY) || "null");
    if (saved && typeof saved.left === "number" && typeof saved.top === "number") {
      winEl.style.left = `${Math.max(12, Math.min(window.innerWidth - 360, saved.left))}px`;
      winEl.style.top = `${Math.max(56, Math.min(window.innerHeight - 220, saved.top))}px`;
      winEl.style.right = "auto";
    }
  } catch {}

  async function fetchRemoteTelemetry(force = false) {
    if (remoteState.fetching && !force) return;
    const now = Date.now();
    if (!force && now - remoteState.lastFetchAt < 3500) return;
    remoteState.fetching = true;
    remoteState.lastFetchAt = now;
    try {
      const [poolRes, procRes, schedRes] = await Promise.allSettled([
        fetch("/api/pool"),
        fetch(`/api/bg-processes${force ? "?force=1" : ""}`),
        fetch("/api/schedules"),
      ]);

      if (poolRes.status === "fulfilled" && poolRes.value.ok) {
        const j = await poolRes.value.json();
        if (j && j.pool) remoteState.pool = j.pool;
      }

      if (procRes.status === "fulfilled") {
        if (procRes.value.status === 404) {
          remoteState.procsSupported = false;
          remoteState.procsError = "後端進程 API 尚未載入（下次重啟 WebUI 後即自動啟用）";
        } else if (procRes.value.ok) {
          const j = await procRes.value.json();
          remoteState.procsSupported = true;
          remoteState.procsError = "";
          remoteState.procs = Array.isArray(j.processes) ? j.processes : [];
          remoteState.killableCount = Number(j.killableCount || 0);
          remoteState.procsUpdatedAt = Date.now();
        }
      }

      if (schedRes.status === "fulfilled" && schedRes.value.ok) {
        const j = await schedRes.value.json();
        remoteState.schedules = Array.isArray(j.tasks) ? j.tasks : [];
      }
    } catch {
      // 網路暫時異常不中斷 UI
    } finally {
      remoteState.fetching = false;
      renderTasks(true);
    }
  }

  function setOpen(next) {
    isOpen = Boolean(next);
    winEl.classList.toggle("is-open", isOpen);
    headBtn.classList.toggle("is-open", isOpen);
    if (isOpen) {
      lastSig = "";
      renderTasks(true);
      fetchRemoteTelemetry(true);
    }
  }

  headBtn.addEventListener("click", () => setOpen(!isOpen));
  minBtn.addEventListener("click", () => setOpen(false));
  refreshBtn.addEventListener("click", () => {
    lastSig = "";
    fetchRemoteTelemetry(true);
  });

  // 拖曳視窗標題列
  let dragState = null;
  winHead.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    const rect = winEl.getBoundingClientRect();
    dragState = { startX: e.clientX, startY: e.clientY, origLeft: rect.left, origTop: rect.top };
    winEl.style.left = `${rect.left}px`;
    winEl.style.top = `${rect.top}px`;
    winEl.style.right = "auto";
    winHead.setPointerCapture(e.pointerId);
  });
  winHead.addEventListener("pointermove", (e) => {
    if (!dragState) return;
    const nl = Math.max(8, Math.min(window.innerWidth - 180, dragState.origLeft + (e.clientX - dragState.startX)));
    const nt = Math.max(48, Math.min(window.innerHeight - 100, dragState.origTop + (e.clientY - dragState.startY)));
    winEl.style.left = `${Math.round(nl)}px`;
    winEl.style.top = `${Math.round(nt)}px`;
  });
  winHead.addEventListener("pointerup", () => {
    if (!dragState) return;
    dragState = null;
    try {
      const rect = winEl.getBoundingClientRect();
      localStorage.setItem(POS_LS_KEY, JSON.stringify({ left: Math.round(rect.left), top: Math.round(rect.top) }));
    } catch {}
  });

  // ── 2. 收集當前對話的後台任務（state + DOM 還原） ───────────────────────────
  function collectChatBackgroundTasks() {
    const now = Date.now();
    const out = [];
    const seen = new Set();
    const act = window.state?.activity;

    if (act && act.bgTasks && act.bgTasks.size > 0) {
      for (const bt of act.bgTasks.values()) {
        const key = String(bt.key || bt.toolCallId || bt.summary || out.length);
        seen.add(key);
        if (bt.toolCallId) seen.add(String(bt.toolCallId));
        out.push({
          key,
          title: bt.summary || bt.title || "背景任務",
          kindLabel: bt.isDaemon ? "常駐服務" : (bt.kindLabel || "背景任務"),
          icon: bt.icon || (bt.isDaemon ? "📡" : "🛰️"),
          isDaemon: Boolean(bt.isDaemon),
          startedAt: bt.startedAt || now,
          endsAt: bt.endsAt || 0,
          command: bt.command || "",
          outputPreview: bt.outputPreview || "",
          reason: bt.reason || (bt.isDaemon ? "背景常駐運行中" : "背景執行中，完成將自動通知"),
          toolCallId: bt.toolCallId || "",
          logPath: extractLogPath(bt.outputPreview || ""),
        });
      }
    }

    if (act && act.activeTools && act.activeTools.size > 0) {
      for (const t of act.activeTools.values()) {
        const elapsed = Math.max(0, now - (t.startedAt || now));
        const isBg = Boolean(t.isDaemon) || (t.maxWaitMs > 0 && elapsed > t.maxWaitMs + 500);
        if (!isBg) continue;
        const key = String(t.id || t.summary || out.length);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          key,
          title: t.summary || t.title || "背景工具",
          kindLabel: t.isDaemon ? "常駐服務" : (t.kindLabel || "背景執行"),
          icon: t.icon || "🛰️",
          isDaemon: Boolean(t.isDaemon),
          startedAt: t.startedAt || now,
          endsAt: 0,
          command: t.command || "",
          outputPreview: t.outputPreview || "",
          reason: t.isDaemon ? "背景常駐運行中" : "已轉入背景執行",
          toolCallId: t.id || "",
          logPath: extractLogPath(t.outputPreview || ""),
        });
      }
    }

    if (act && act.bgTimer && act.bgTimer.endsAt > now) {
      const key = "bg-timer-" + (act.bgTimer.toolCallId || act.bgTimer.endsAt);
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          key,
          title: act.bgTimer.label || "排程計時器",
          kindLabel: "排程倒數",
          icon: "⏱️",
          isDaemon: false,
          startedAt: now,
          endsAt: act.bgTimer.endsAt,
          command: "",
          outputPreview: "",
          reason: "到期後將自動喚醒對話",
          toolCallId: act.bgTimer.toolCallId || "",
          logPath: "",
        });
      }
    }

    const chatEl = document.getElementById("chat");
    if (chatEl) {
      const cards = chatEl.querySelectorAll(".tool-card");
      const liveDaemons = new Map();
      const killedTaskIds = new Set();

      cards.forEach((card, idx) => {
        const rawText = card.textContent || "";
        const rawTitle = String(card.dataset.rawTitle || "").toLowerCase();
        const isManageTask = rawTitle.includes("manage_task");
        const mKillAction = rawText.match(/"Action"\s*:\s*"?(?:\\")?(kill_all|kill)(?:\\")?"?/i);
        if (isManageTask || mKillAction) {
          const action = mKillAction ? mKillAction[1].toLowerCase() : "";
          const mKill = rawText.match(/task-\d+/gi);
          let matchedById = false;
          if (mKill) {
            for (const kid of mKill) {
              const kidLow = kid.toLowerCase();
              killedTaskIds.add(kidLow);
              for (const [k, v] of liveDaemons.entries()) {
                if (v.taskShortId && v.taskShortId === kidLow) {
                  liveDaemons.delete(k);
                  matchedById = true;
                }
              }
            }
          }
          if (action === "kill_all") {
            liveDaemons.clear();
          } else if ((action === "kill" || (isManageTask && mKill)) && !matchedById && liveDaemons.size > 0) {
            // Historical daemon cards from /api/history omit rawOutput (and thus task-XXXXX);
            // consume the most recent preceding daemon without a known taskShortId.
            let lastUnknownKey = null;
            for (const [k, v] of liveDaemons.entries()) {
              if (!v.taskShortId) lastUnknownKey = k;
            }
            if (lastUnknownKey !== null) liveDaemons.delete(lastUnknownKey);
          }
          return;
        }
        const isDaemon = /"IsDaemon"\s*:\s*"?true"?/i.test(rawText);
        const statusEl = card.querySelector(".tool-status, .tc-status, [data-status]");
        const statusTxt = String(statusEl ? statusEl.textContent : card.dataset.status || "").toLowerCase();
        const isInProgress = statusTxt.includes("in_progress") || statusTxt.includes("running");
        const isBgText = /running as a background task/i.test(rawText);
        if (!isDaemon && !(isInProgress && isBgText)) return;

        const mTask = rawText.match(/task-\d+/i);
        const taskShortId = mTask ? mTask[0].toLowerCase() : "";
        const detailEl = card.querySelector(".t-detail");
        const argText = detailEl ? (detailEl.textContent || rawText) : rawText;
        const sumClean = extractJsonField(argText, "toolSummary");
        const cmdClean = extractJsonField(argText, "CommandLine");
        let titleTxt = sumClean || (cmdClean ? cmdClean.slice(0, 64) : (isDaemon ? "常駐背景服務" : "背景任務"));
        const timeEl = card.querySelector(".tool-time, .tc-time, time");
        const mClock = timeEl ? String(timeEl.textContent || "").match(/\b(\d{2}:\d{2}:\d{2})\b/) : null;
        const clockTs = mClock ? parseClockToMs(mClock[1], now) : 0;
        const clockNote = mClock ? `啟動於 ${mClock[1]}` : (isDaemon ? "背景常駐服務運行中" : "背景執行中");
        const normCmd = cmdClean.replace(/\\\\+/g, "\\").replace(/\s+/g, " ").trim().toLowerCase();
        const dedupKey = normCmd ? `cmd:${normCmd}` : (taskShortId || card.dataset.toolCallId || `dom-tool-${idx}`);

        const isDead =
          statusTxt.includes("cancel") ||
          statusTxt.includes("fail") ||
          statusTxt.includes("error") ||
          card.classList.contains("is-failed") ||
          card.classList.contains("is-error") ||
          card.classList.contains("is-err") ||
          /tool execution was cancel|was canceled|was cancelled|command exited with code|process exited/i.test(rawText);
        if (isDead) {
          if (liveDaemons.has(dedupKey)) liveDaemons.delete(dedupKey);
          if (taskShortId) killedTaskIds.add(taskShortId);
          return;
        }

        liveDaemons.set(dedupKey, {
          key: card.dataset.toolCallId || dedupKey,
          taskShortId,
          title: titleTxt.slice(0, 80),
          kindLabel: isDaemon ? "常駐服務" : "背景任務",
          icon: isDaemon ? "📡" : "🛰️",
          isDaemon,
          startedAt: clockTs || now,
          hasExactStart: Boolean(clockTs),
          endsAt: 0,
          command: cmdClean,
          outputPreview: "",
          reason: `${clockNote}${taskShortId ? ` · ${taskShortId}` : ""}`,
          toolCallId: card.dataset.toolCallId || "",
          logPath: extractLogPath(rawText),
          domCard: card,
        });
      });

      for (const t of liveDaemons.values()) {
        if (t.taskShortId && killedTaskIds.has(t.taskShortId)) continue;
        if (seen.has(t.key) || (t.toolCallId && seen.has(t.toolCallId))) continue;
        seen.add(t.key);
        out.push(t);
      }
    }

    return out;
  }

  // ── 3. 動態對齊右側「助手空間頭像列」正下方 ────────────────────────────────────
  function syncRailPosition() {
    let targetTop = 104;
    const dockBtn = document.getElementById("chatDockBtn");
    if (dockBtn) {
      const r = dockBtn.getBoundingClientRect();
      if (r.height > 0) targetTop = Math.max(targetTop, Math.round(r.bottom + 12));
    }
    const headsRail = document.querySelector(".cd-heads-rail");
    if (headsRail) {
      const items = headsRail.querySelectorAll(".cd-head-item");
      if (items.length > 0) {
        const hr = headsRail.getBoundingClientRect();
        if (hr.height > 0) targetTop = Math.max(targetTop, Math.round(hr.bottom + 12));
      }
    }
    const miniPill = document.querySelector(".agy-sp-pill.is-visible.is-minimized:not(.is-dock)");
    if (miniPill) {
      const mr = miniPill.getBoundingClientRect();
      if (mr.height > 0 && mr.right > window.innerWidth - 90) {
        targetTop = Math.max(targetTop, Math.round(mr.bottom + 10));
      }
    }
    headWrap.style.top = `${Math.min(window.innerHeight - 96, targetTop)}px`;
  }

  // ── 4. 渲染三個分頁內容 ────────────────────────────────────────────────────
  function renderActiveTab(chatTasks, pool, now) {
    const parts = [];
    const acpRuns = Array.isArray(pool?.acpRuns) ? pool.acpRuns : [];
    const localRuns = Array.isArray(pool?.localRuns) ? pool.localRuns : [];
    const subRuns = Array.isArray(pool?.subagentRuns) ? pool.subagentRuns : [];
    const bgJobs = Array.isArray(pool?.bgJobItems) ? pool.bgJobItems : [];
    const sysJobs = Array.isArray(pool?.systemJobs) ? pool.systemJobs : [];

    if (chatTasks.length > 0) {
      parts.push(`<div class="bgd-sec-title"><span>📡 當前對話背景任務 (${chatTasks.length})</span></div>`);
      for (const t of chatTasks) {
        const durText = t.endsAt > 0
          ? (t.endsAt > now ? `⏳ ${fmtDur(t.endsAt - now)}` : "✅ 到期")
          : (t.hasExactStart === false ? "🟢 運行中" : `⏱ ${fmtDur(now - t.startedAt)}`);
        const logState = openLogs.get(t.key);
        parts.push(`
          <div class="bgd-card ${t.isDaemon ? "is-daemon" : ""}" data-bgd-key="${escHtml(t.key)}">
            <div class="bgd-card-top">
              <div class="bgd-card-title-row">
                <span class="bgd-dot"></span>
                <span class="bgd-pill">${escHtml(t.icon)} ${escHtml(t.kindLabel)}</span>
                <span class="bgd-card-name">${escHtml(t.title)}</span>
              </div>
              <span class="bgd-dur" data-bgd-dur="${escHtml(t.key)}">${escHtml(durText)}</span>
            </div>
            ${t.command ? `<pre class="bgd-cmd">${escHtml(t.command)}</pre>` : ""}
            ${t.outputPreview ? `<pre class="bgd-out">${escHtml(t.outputPreview.slice(0, 500))}</pre>` : ""}
            ${logState ? `<pre class="bgd-log-box">${escHtml(logState.loading ? "讀取即時日誌中…" : (logState.text || "(日誌目前為空)"))}</pre>` : ""}
            <div class="bgd-card-foot">
              <span class="bgd-note">${escHtml(t.reason)}</span>
              <div class="bgd-btns">
                ${t.logPath ? `<button type="button" class="bgd-mini-btn" data-bgd-log="${escHtml(t.key)}" data-bgd-path="${escHtml(t.logPath)}">${logState ? "🔄 刷新日誌" : "📄 看日誌"}</button>` : ""}
                ${(t.toolCallId || t.domCard) ? `<button type="button" class="bgd-mini-btn" data-bgd-jump="${escHtml(t.key)}">🔍 跳到工具卡</button>` : ""}
              </div>
            </div>
          </div>
        `);
      }
    }

    const globalRuns = [
      ...acpRuns.map((r) => ({ ...r, _kind: "ACP 對話", _icon: "⚡" })),
      ...localRuns.map((r) => ({ ...r, _kind: "本地模型", _icon: "🏠" })),
    ];
    if (globalRuns.length > 0) {
      parts.push(`<div class="bgd-sec-title"><span>⚡ 全局執行中對話 (${globalRuns.length})</span></div>`);
      for (const r of globalRuns) {
        const sid = String(r.sessionId || "");
        const tools = Array.isArray(r.activeTools) ? r.activeTools : [];
        const toolLine = tools.length
          ? tools.map((x) => (typeof x === "string" ? x : (x.title || x.name || "工具執行中"))).slice(0, 2).join(" / ")
          : "模型思考 / 生成中";
        parts.push(`
          <div class="bgd-card is-daemon">
            <div class="bgd-card-top">
              <div class="bgd-card-title-row">
                <span class="bgd-dot"></span>
                <span class="bgd-pill">${escHtml(r._icon)} ${escHtml(r._kind)}</span>
                <span class="bgd-card-name">${escHtml(r.title || sid.slice(0, 8))}</span>
              </div>
              <span class="bgd-dur">⏱ ${fmtDur((r.elapsedSec || 0) * 1000)}</span>
            </div>
            <div class="bgd-meta-line">
              <span>Model: ${escHtml(r.model || "-")}</span>
              ${r.workerId ? `<span>Worker #${escHtml(r.workerId)}</span>` : ""}
              <span>SID: ${escHtml(sid.slice(0, 8))}</span>
            </div>
            <div class="bgd-out">${escHtml(toolLine)}</div>
            <div class="bgd-card-foot">
              <span class="bgd-note">可直接強制中止此對話的進行中回合</span>
              <div class="bgd-btns">
                ${sid ? `<button type="button" class="bgd-mini-btn is-danger" data-bgd-cancel-sid="${escHtml(sid)}">🛑 強制中止</button>` : ""}
              </div>
            </div>
          </div>
        `);
      }
    }

    if (subRuns.length > 0 || bgJobs.length > 0 || sysJobs.length > 0) {
      parts.push(`<div class="bgd-sec-title"><span>🧩 子代理與系統任務</span></div>`);
      for (const s of [...subRuns, ...bgJobs, ...sysJobs]) {
        const label = typeof s === "string" ? s : (s.title || s.name || s.role || s.kind || "背景工作");
        const detail = typeof s === "object" ? (s.status || s.model || s.sessionId || "") : "";
        parts.push(`
          <div class="bgd-card">
            <div class="bgd-card-top">
              <div class="bgd-card-title-row">
                <span class="bgd-dot"></span>
                <span class="bgd-pill">🧩 系統任務</span>
                <span class="bgd-card-name">${escHtml(label)}</span>
              </div>
            </div>
            ${detail ? `<div class="bgd-note">${escHtml(detail)}</div>` : ""}
          </div>
        `);
      }
    }

    if (parts.length === 0) {
      const workers = pool ? `${pool.activeWorkers || 0}/${pool.maxWorkers || 3}` : "--";
      const attached = pool?.attachedSessions ? Object.keys(pool.attachedSessions).length : 0;
      parts.push(`
        <div class="bgd-empty">
          目前沒有進行中的對話背景任務。<br/>
          連線池待命中（Worker ${escHtml(workers)} · 掛載對話 ${attached} · 排隊 ${pool?.globalQueuedCount || 0}）<br/>
          <div style="margin-top:10px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="bgd-mini-btn" data-bgd-goto="procs">🖥️ 查看本機背景程序</button>
            <button type="button" class="bgd-mini-btn" data-bgd-goto="sched">⏰ 查看每日排程</button>
          </div>
        </div>
      `);
    }
    return parts.join("");
  }

  function renderProcsTab(now) {
    if (!remoteState.procsSupported) {
      return `
        <div class="bgd-banner">
          ⚠️ ${escHtml(remoteState.procsError || "背景服務監控 API 尚未載入")}<br/>
          請重啟 <code>server.py</code> 後重新整理，即可追蹤對話開啟的獨立 Web / 檔案伺服器、網路中轉與隧道服務。
        </div>
      `;
    }
    const procs = remoteState.procs || [];
    if (!procs.length) {
      return `
        <div class="bgd-empty">
          目前沒有運行中的對話背景服務 ✨<br/>
          <span style="font-size:11px;opacity:.75;display:inline-block;margin-top:6px;line-height:1.5">
            對話裡啟動的網路中轉、臨時 Web / 檔案伺服器或隧道會獨立運行並顯示於此；<br/>
            即使 Ctrl+F5 重整頁面也不會中斷，且會保留是哪個對話拉起來的。
          </span>
        </div>
      `;
    }

    const parts = [
      `<div class="bgd-sec-title"><span>🌐 運行中的背景服務 (${procs.length} 項)</span><span>獨立運行 · 重整不中斷</span></div>`,
    ];
    for (const p of procs) {
      const pid = Number(p.pid || 0);
      const portsHtml = (p.ports || []).map((pt) => `<span class="bgd-pill is-port">:${pt}</span>`).join("");
      let ageStr = "";
      if (p.createdAt) {
        const ts = Date.parse(p.createdAt);
        if (!Number.isNaN(ts)) ageStr = `⏱ ${fmtDur(now - ts)}`;
      }
      const isConfirming = confirmKillPid === pid;
      const actionBtn = p.canKill
        ? `<button type="button" class="bgd-mini-btn ${isConfirming ? "is-confirm" : "is-danger"}" data-bgd-kill-pid="${pid}">${isConfirming ? `⚠️ 確認停止 ${pid}` : "⏹ 停止服務"}</button>`
        : `<span class="bgd-pill is-safe" title="${escHtml(p.protectReason || "受保護服務")}">🛡️ 核心保護</span>`;

      const sid = String(p.sessionId || "").trim();
      const stitle = String(p.sessionTitle || "").trim();
      const originHtml = sid
        ? `<button type="button" class="bgd-mini-btn" data-bgd-jump-sid="${escHtml(sid)}" title="切換回啟動此服務的對話">💬 ${escHtml(stitle || sid.slice(0, 8))}</button>`
        : `<span class="bgd-note">📂 獨立背景服務（未記錄來源對話）</span>`;

      parts.push(`
        <div class="bgd-card ${p.ports && p.ports.length ? "is-daemon" : ""}">
          <div class="bgd-card-top">
            <div class="bgd-card-title-row">
              <span class="bgd-dot"></span>
              <span class="bgd-pill">${escHtml(p.icon || "🌐")} ${escHtml(p.categoryLabel || "背景服務")}</span>
              <span class="bgd-card-name">${escHtml(p.title || p.name)}</span>
              ${portsHtml}
            </div>
            <span class="bgd-dur">${escHtml(ageStr)}</span>
          </div>
          <div class="bgd-meta-line">
            <span>PID ${pid}</span>
            <span>RAM ${Number(p.ramMb || 0).toFixed(1)} MB</span>
          </div>
          ${p.cmd ? `<pre class="bgd-cmd">${escHtml(p.cmd)}</pre>` : ""}
          <div class="bgd-card-foot">
            ${originHtml}
            <div class="bgd-btns">${actionBtn}</div>
          </div>
        </div>
      `);
    }
    return parts.join("");
  }

  function renderSchedTab() {
    const list = remoteState.schedules || [];
    if (!list.length) {
      return `<div class="bgd-empty">目前尚未設定自動化排程任務 ⏰</div>`;
    }
    const parts = [
      `<div class="bgd-sec-title"><span>⏰ 每日自動化排程 (${list.filter((x) => x.enabled).length}/${list.length} 啟用)</span></div>`,
    ];
    for (const s of list) {
      const running = Boolean(s.running);
      parts.push(`
        <div class="bgd-card ${running ? "is-daemon" : (s.enabled ? "" : "is-protected")}">
          <div class="bgd-card-top">
            <div class="bgd-card-title-row">
              <span class="bgd-dot ${running ? "" : "is-idle"}"></span>
              <span class="bgd-pill">${running ? "🟢 執行中" : `⏰ ${escHtml(s.time || "--:--")}`}</span>
              <span class="bgd-card-name">${escHtml(s.name || s.id)}</span>
            </div>
            <span class="bgd-dur">${s.enabled ? "已啟用" : "停用"}</span>
          </div>
          <div class="bgd-meta-line">
            <span>模型: ${escHtml(s.model || "預設")}</span>
            ${s.lastRunAt ? `<span>上次: ${escHtml(s.lastRunAt)}</span>` : ""}
          </div>
          ${s.lastStatus ? `<div class="bgd-out">${escHtml(String(s.lastStatus).length > 180 ? String(s.lastStatus).slice(0, 180) + "…" : String(s.lastStatus))}</div>` : ""}
          <div class="bgd-card-foot">
            <span class="bgd-note">${escHtml(s.lastReport ? `報告：${s.lastReport}` : (s.kind || "排程任務"))}</span>
            <div class="bgd-btns">
              <button type="button" class="bgd-mini-btn" data-bgd-run-sched="${escHtml(s.id)}" ${running ? "disabled" : ""}>▶ 立即跑</button>
            </div>
          </div>
        </div>
      `);
    }
    return parts.join("");
  }

  // ── 5. 主渲染流程與互動綁定 ────────────────────────────────────────────────
  function renderTasks(force) {
    syncRailPosition();
    const now = Date.now();
    const chatTasks = collectChatBackgroundTasks();
    const pool = remoteState.pool;
    const poolActive = Number(pool?.totalActiveAll || 0);
    const totalActive = Math.max(chatTasks.length, poolActive);

    headWrap.classList.toggle("is-idle", totalActive === 0 && !isOpen);
    headBadge.textContent = String(totalActive);
    headBadge.style.display = totalActive > 0 ? "inline-flex" : "none";
    headWrap.querySelector("#bgdHeadDot").style.display = totalActive > 0 ? "block" : "none";
    headTip.textContent = totalActive > 0
      ? `後台監視 · ${totalActive} 項活躍 / ${remoteState.procs.length} 個背景服務`
      : (remoteState.procs.length > 0 ? `後台監視 · ${remoteState.procs.length} 個背景服務運行中` : "後台任務與服務監視");
    winSub.textContent = totalActive > 0 ? `${totalActive} 項活躍中` : (remoteState.procs.length > 0 ? `${remoteState.procs.length} 個服務運行中` : "系統待命中");

    // 更新總覽摘要與分頁計數
    const maxW = pool?.maxWorkers ?? 3;
    const busyW = pool?.busyCount ?? 0;
    statActive.textContent = `${totalActive} 項 · ACP ${busyW}/${maxW}`;
    statActive.classList.toggle("is-hot", totalActive > 0);
    statProcs.textContent = remoteState.procsSupported
      ? `${remoteState.procs.length} 運行中`
      : "待重啟啟用";
    statProcs.classList.toggle("is-hot", remoteState.procs.length > 0);
    const enabledSched = remoteState.schedules.filter((x) => x.enabled).length;
    const runningSched = remoteState.schedules.filter((x) => x.running).length;
    statSched.textContent = remoteState.schedules.length
      ? `${enabledSched} 啟用${runningSched ? ` (${runningSched}跑)` : ""}`
      : "--";

    cntActive.textContent = String(totalActive);
    cntProcs.textContent = remoteState.procsSupported ? String(remoteState.procs.length) : "!";
    cntSched.textContent = String(remoteState.schedules.length || 0);

    if (!isOpen) return;

    if (toastMsg && now > toastMsg.until) toastMsg = null;

    const sig = [
      activeTab,
      confirmKillPid,
      toastMsg ? toastMsg.text : "",
      chatTasks.map((t) => `${t.key}|${t.title}|${openLogs.has(t.key) ? (openLogs.get(t.key).loading ? "L" : (openLogs.get(t.key).text || "").length) : "0"}`).join(";"),
      pool ? `${pool.busyCount}|${(pool.acpRuns || []).length}|${(pool.localRuns || []).length}|${(pool.bgJobItems || []).length}` : "np",
      remoteState.procsSupported ? `${remoteState.procsUpdatedAt}|${remoteState.procs.length}` : "ns",
      remoteState.schedules.length,
    ].join("::");

    if (!force && sig === lastSig) {
      for (const t of chatTasks) {
        const durEl = winBody.querySelector(`[data-bgd-dur="${CSS.escape(t.key)}"]`);
        if (durEl) {
          durEl.textContent = t.endsAt > 0
            ? (t.endsAt > now ? `⏳ ${fmtDur(t.endsAt - now)}` : "✅ 到期")
            : (t.hasExactStart === false ? "🟢 運行中" : `⏱ ${fmtDur(now - t.startedAt)}`);
        }
      }
      return;
    }
    lastSig = sig;

    const toastHtml = toastMsg
      ? `<div class="bgd-toast ${toastMsg.isErr ? "is-err" : ""}">${escHtml(toastMsg.text)}</div>`
      : "";

    let bodyHtml = "";
    if (activeTab === "active") bodyHtml = renderActiveTab(chatTasks, pool, now);
    else if (activeTab === "procs") bodyHtml = renderProcsTab(now);
    else bodyHtml = renderSchedTab();

    winBody.innerHTML = toastHtml + bodyHtml;

    if (activeTab === "procs") {
      footStatus.textContent = "獨立背景服務不受重整影響；點「💬 對話名」可跳回，連點兩下「⏹ 停止服務」關閉";
    } else if (activeTab === "sched") {
      footStatus.textContent = "顯示 WebUI 內建自動化排程與上次執行結果";
    } else {
      footStatus.textContent = "整合當前對話背景任務與全局 ACP / 本地模型執行狀態";
    }

    // 綁定互動事件
    winBody.querySelectorAll("[data-bgd-goto]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.getAttribute("data-bgd-goto") || "procs";
        try { localStorage.setItem(TAB_LS_KEY, activeTab); } catch {}
        syncTabButtons();
        lastSig = "";
        fetchRemoteTelemetry(true);
      });
    });

    winBody.querySelectorAll("[data-bgd-log]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.getAttribute("data-bgd-log");
        const path = btn.getAttribute("data-bgd-path");
        if (!key || !path) return;
        openLogs.set(key, { loading: true, path, text: "" });
        renderTasks(true);
        try {
          const r = await fetch(`/api/file/preview?path=${encodeURIComponent(path)}`);
          const j = await r.json();
          const txt = j.content || j.text || j.preview || j.error || "(無法讀取日誌)";
          openLogs.set(key, { loading: false, path, text: String(txt).split("\n").slice(-30).join("\n") });
        } catch (err) {
          openLogs.set(key, { loading: false, path, text: `讀取失敗：${err}` });
        }
        renderTasks(true);
      });
    });

    winBody.querySelectorAll("[data-bgd-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-bgd-jump");
        const targetTask = chatTasks.find((x) => x.key === key);
        if (!targetTask) return;
        let el = targetTask.domCard || null;
        if (!el && targetTask.toolCallId) {
          el = document.querySelector(`[data-tool-call-id="${CSS.escape(targetTask.toolCallId)}"]`);
        }
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          el.style.outline = "2px solid #38bdf8";
          el.style.outlineOffset = "3px";
          setTimeout(() => { el.style.outline = ""; el.style.outlineOffset = ""; }, 1400);
        }
      });
    });

    winBody.querySelectorAll("[data-bgd-cancel-sid]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.getAttribute("data-bgd-cancel-sid");
        if (!sid) return;
        btn.disabled = true;
        btn.textContent = "中止中…";
        try {
          const r = await fetch("/api/cancel", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-AGY-Token": window.AgyCommon?.getCsrfToken?.() || "",
            },
            body: JSON.stringify({ sessionId: sid }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.ok !== false) showToast(`已送出強制中止訊號給對話 ${sid.slice(0, 8)}`);
          else showToast(j.error || `中止請求失敗 (HTTP ${r.status})`, true);
        } catch (e) {
          showToast(`中止失敗：${e}`, true);
        }
        fetchRemoteTelemetry(true);
      });
    });

    winBody.querySelectorAll("[data-bgd-kill-pid]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = Number(btn.getAttribute("data-bgd-kill-pid") || 0);
        if (!pid) return;
        if (confirmKillPid !== pid) {
          confirmKillPid = pid;
          if (confirmKillTimer) clearTimeout(confirmKillTimer);
          confirmKillTimer = setTimeout(() => {
            if (confirmKillPid === pid) {
              confirmKillPid = 0;
              lastSig = "";
              renderTasks(true);
            }
          }, 3500);
          lastSig = "";
          renderTasks(true);
          return;
        }
        confirmKillPid = 0;
        if (confirmKillTimer) { clearTimeout(confirmKillTimer); confirmKillTimer = null; }
        btn.disabled = true;
        btn.textContent = "終止中…";
        try {
          const r = await fetch("/api/bg-processes/kill", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-AGY-Token": window.AgyCommon?.getCsrfToken?.() || "",
            },
            body: JSON.stringify({ pid }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.ok) showToast(`✅ ${j.message || `已停止服務 PID ${pid}`}`);
          else showToast(`❌ ${j.error || `停止 PID ${pid} 失敗 (HTTP ${r.status})`}`, true);
        } catch (e) {
          showToast(`❌ 停止服務失敗：${e}`, true);
        }
        fetchRemoteTelemetry(true);
      });
    });

    winBody.querySelectorAll("[data-bgd-jump-sid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.getAttribute("data-bgd-jump-sid") || "";
        if (!sid) return;
        try {
          if (window.V05 && typeof window.V05.switchView === "function") window.V05.switchView("chat");
          if (typeof window.attachSession === "function") window.attachSession(sid);
          showToast(`💬 已切換回來源對話`);
        } catch (e) {
          showToast(`❌ 切換對話失敗：${e}`, true);
        }
      });
    });

    winBody.querySelectorAll("[data-bgd-run-sched]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const tid = btn.getAttribute("data-bgd-run-sched");
        if (!tid) return;
        btn.disabled = true;
        btn.textContent = "啟動中…";
        try {
          const r = await fetch("/api/schedules/run", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-AGY-Token": window.AgyCommon?.getCsrfToken?.() || "",
            },
            body: JSON.stringify({ id: tid }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j.ok !== false) showToast(`✅ 已觸發排程 ${tid} 立即執行`);
          else showToast(`❌ ${j.error || `無法觸發排程 ${tid} (HTTP ${r.status})`}`, true);
        } catch (e) {
          showToast(`❌ 觸發失敗：${e}`, true);
        }
        fetchRemoteTelemetry(true);
      });
    });
  }

  // 每秒同步對話計時；開啟視窗時每 4 秒同步後端池與進程
  setInterval(() => {
    renderTasks(false);
    if (isOpen && Date.now() - remoteState.lastFetchAt >= 4000) {
      fetchRemoteTelemetry(false);
    }
  }, 1000);
  window.addEventListener("resize", syncRailPosition, { passive: true });
  setTimeout(() => {
    renderTasks(true);
    fetchRemoteTelemetry(false);
  }, 700);

  window.AgyBgTasksDock = {
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    refresh: () => fetchRemoteTelemetry(true),
    setTab: (tab) => {
      if (["active", "procs", "sched"].includes(tab)) {
        activeTab = tab;
        syncTabButtons();
        lastSig = "";
        fetchRemoteTelemetry(true);
      }
    },
  };
})();
