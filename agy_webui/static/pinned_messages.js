/* ============================================================================
 * AGY WebUI — Discord / Messenger Style Pinned Messages Plugin
 * - Adds "📌 釘選訊息 / 取消釘選" inside #msgMoreMenu
 * - Adds a topbar "📌" button + floating "已釘選的訊息" popover panel
 * - Click any pinned card to smoothly jump & highlight the original message
 * - Persists to backend (/api/pinned-messages) with localStorage fallback
 * ============================================================================ */
(() => {
  "use strict";

  const LS_KEY = "agy_pinned_messages_v1";
  const MIGRATED_LS_KEY = "agy_pinned_migrated_v1";
  const pinsBySession = new Map(); // sessionId -> Array<{ msgKey, role, author, time, preview, filePath, charCount, pinnedAt }>
  const pinCardsMap = new Map(); // pinCardId -> { id, msgKey, author, time, brief, filePath, charCount, note }
  const pinMutationSeq = new Map(); // sessionId -> monotonic sequence to guard against out-of-order toggle/unpin responses
  let _pinCardSeq = 1;
  let _lastLoadedSid = "";
  let _panelOpen = false;

  const $ = (id) => document.getElementById(id);

  function escHtml(s) {
    if (window.AgyCommon?.escHtml) return window.AgyCommon.escHtml(s);
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function injectStyles() {
    if ($("pinnedMsgsStyle")) return;
    const st = document.createElement("style");
    st.id = "pinnedMsgsStyle";
    st.textContent = `
      .pin-top-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
      }
      .pin-top-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 30px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(30, 41, 59, 0.72);
        color: #cbd5e1;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.14s, border-color 0.14s, color 0.14s;
      }
      .pin-top-btn:hover {
        background: rgba(51, 65, 85, 0.9);
        border-color: rgba(129, 140, 248, 0.55);
        color: #f8fafc;
      }
      .pin-top-btn.has-pins {
        border-color: rgba(129, 140, 248, 0.55);
        color: #e0e7ff;
      }
      .pin-top-btn.is-open {
        background: rgba(79, 70, 229, 0.35);
        border-color: #818cf8;
        color: #fff;
      }
      .pin-top-count {
        display: none;
        min-width: 17px;
        height: 17px;
        padding: 0 5px;
        border-radius: 999px;
        background: #6366f1;
        color: #fff;
        font-size: 11px;
        line-height: 17px;
        text-align: center;
        font-weight: 700;
      }
      .pin-top-btn.has-pins .pin-top-count {
        display: inline-block;
      }
      .pin-popover {
        position: fixed;
        top: 56px;
        right: 18px;
        width: 390px;
        max-width: calc(100vw - 28px);
        max-height: min(74vh, 620px);
        display: none;
        flex-direction: column;
        background: #111827;
        border: 1px solid rgba(129, 140, 248, 0.35);
        border-radius: 14px;
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.62);
        z-index: 1200;
        overflow: hidden;
      }
      .pin-popover.show {
        display: flex;
      }
      .pin-pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 14px;
        background: #0f172a;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
      }
      .pin-pop-title {
        display: flex;
        align-items: center;
        gap: 7px;
        font-size: 14px;
        font-weight: 700;
        color: #f1f5f9;
      }
      .pin-pop-close {
        width: 26px;
        height: 26px;
        border-radius: 7px;
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 15px;
        cursor: pointer;
      }
      .pin-pop-close:hover {
        background: rgba(148, 163, 184, 0.15);
        color: #fff;
      }
      .pin-pop-body {
        overflow-y: auto;
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .pin-empty {
        padding: 28px 14px;
        text-align: center;
        color: #94a3b8;
        font-size: 13px;
        line-height: 1.6;
      }
      .pin-card {
        background: #1e293b;
        border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 11px;
        padding: 10px 12px;
        cursor: pointer;
        transition: border-color 0.14s, background 0.14s;
      }
      .pin-card:hover {
        background: #243247;
        border-color: rgba(129, 140, 248, 0.55);
      }
      .pin-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 6px;
      }
      .pin-card-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        font-size: 12px;
      }
      .pin-card-author {
        font-weight: 700;
        color: #c7d2fe;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .pin-card-author.is-user {
        color: #7dd3fc;
      }
      .pin-card-time {
        color: #94a3b8;
        font-size: 11px;
        white-space: nowrap;
      }
      .pin-card-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .pin-act-btn {
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(15, 23, 42, 0.72);
        color: #cbd5e1;
        border-radius: 6px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
      }
      .pin-act-btn:hover {
        background: #4f46e5;
        border-color: #818cf8;
        color: #fff;
      }
      .pin-act-btn.primary {
        background: rgba(79, 70, 229, 0.35);
        border-color: rgba(129, 140, 248, 0.65);
        color: #e0e7ff;
        font-weight: 600;
      }
      .pin-act-btn.primary:hover {
        background: #4f46e5;
        border-color: #818cf8;
        color: #fff;
      }
      .pin-act-btn.danger:hover {
        background: #dc2626;
        border-color: #f87171;
      }
      .pin-card-text {
        font-size: 12.5px;
        color: #e2e8f0;
        line-height: 1.55;
        word-break: break-word;
        max-height: 150px;
        overflow: hidden;
        position: relative;
      }
      .pin-card-text.is-expanded {
        max-height: none;
      }
      .pin-card-text.has-overflow:not(.is-expanded)::after {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 36px;
        background: linear-gradient(transparent, #1e293b);
        pointer-events: none;
      }
      .pin-card:hover .pin-card-text.has-overflow:not(.is-expanded)::after {
        background: linear-gradient(transparent, #243247);
      }
      .pin-card-text p { margin: 0 0 6px 0; }
      .pin-card-text p:last-child { margin-bottom: 0; }
      .pin-card-text h1, .pin-card-text h2, .pin-card-text h3, .pin-card-text h4 {
        font-size: 13px;
        font-weight: 700;
        color: #c7d2fe;
        margin: 8px 0 4px 0;
      }
      .pin-card-text h1:first-child, .pin-card-text h2:first-child, .pin-card-text h3:first-child { margin-top: 0; }
      .pin-card-text ul, .pin-card-text ol { margin: 4px 0 6px 18px; padding: 0; }
      .pin-card-text li { margin-bottom: 2px; }
      .pin-card-text code {
        background: rgba(15, 23, 42, 0.75);
        padding: 1px 4px;
        border-radius: 4px;
        font-size: 11.5px;
        color: #93c5fd;
      }
      .pin-card-text hr { display: none; }
      .pin-expand-btn {
        margin-top: 6px;
        padding: 2px 8px;
        border: 1px solid rgba(129, 140, 248, 0.35);
        background: rgba(99, 102, 241, 0.14);
        color: #c7d2fe;
        border-radius: 6px;
        font-size: 11px;
        cursor: pointer;
      }
      .pin-expand-btn:hover {
        background: rgba(99, 102, 241, 0.3);
        color: #fff;
      }
      .msg-pinned-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin: 0 0 4px 2px;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(99, 102, 241, 0.18);
        border: 1px solid rgba(129, 140, 248, 0.4);
        color: #c7d2fe;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        user-select: none;
      }
      .msg-pinned-pill:hover {
        background: rgba(99, 102, 241, 0.34);
      }
      .pin-jump-flash {
        animation: pinFlashGlow 1.6s ease;
      }
      @keyframes pinFlashGlow {
        0% { box-shadow: 0 0 0 0 rgba(129, 140, 248, 0.9); outline: 2px solid #818cf8; outline-offset: 3px; }
        45% { box-shadow: 0 0 24px 4px rgba(129, 140, 248, 0.45); outline: 2px solid #818cf8; outline-offset: 3px; }
        100% { box-shadow: 0 0 0 0 rgba(129, 140, 248, 0); outline: 2px solid transparent; outline-offset: 3px; }
      }
      /* 酷酷的輸入框內嵌「📌 釘選記憶指標卡」（對齊 .qa-card 視覺語言） */
      .rich-pin-card {
        display: inline-flex;
        flex-direction: column;
        gap: 5px;
        margin: 4px 6px 5px 0;
        padding: 6px 8px 7px;
        background: rgba(24, 30, 46, 0.96);
        border: 1px solid rgba(167, 139, 250, 0.55);
        border-left: 3px solid #a78bfa;
        border-radius: 9px;
        user-select: none;
        min-width: 260px;
        max-width: min(460px, 100%);
        vertical-align: top;
        box-sizing: border-box;
        font-family: inherit;
      }
      .rpc-head {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .rpc-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 6px;
        background: rgba(109, 40, 217, 0.45);
        border: 1px solid rgba(167, 139, 250, 0.45);
        color: #ede9fe;
        font-size: 11.5px;
        font-weight: 700;
        white-space: nowrap;
        flex-shrink: 0;
        cursor: pointer;
      }
      .rpc-badge:hover {
        background: rgba(124, 58, 237, 0.65);
      }
      .rpc-brief {
        color: #e2e8f0;
        font-size: 12px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
        flex: 1;
      }
      .rpc-del {
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 14px;
        line-height: 1;
        padding: 2px 5px;
        border-radius: 5px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .rpc-del:hover {
        background: rgba(239, 68, 68, 0.22);
        color: #fca5a5;
      }
      .rpc-path-row {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        color: #a5b4fc;
        background: rgba(15, 23, 42, 0.68);
        border: 1px solid rgba(129, 140, 248, 0.22);
        border-radius: 6px;
        padding: 3px 7px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .rpc-path-row.is-warn {
        color: #fcd34d;
        border-color: rgba(251, 191, 36, 0.35);
      }
      .rpc-note {
        width: 100%;
        box-sizing: border-box;
        background: rgba(15, 23, 42, 0.82);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 6px;
        color: #f1f5f9;
        font-size: 12px;
        padding: 4px 8px;
        outline: none;
        font-family: inherit;
      }
      .rpc-note:focus {
        border-color: #a78bfa;
        box-shadow: 0 0 0 1px rgba(167, 139, 250, 0.35);
      }
      .rpc-note::placeholder {
        color: #64748b;
      }
      /* 發送後在聊天泡泡內的指標卡 */
      .hist-pin-card {
        display: flex;
        flex-direction: column;
        gap: 5px;
        margin: 4px 0 6px;
        padding: 7px 10px;
        background: rgba(24, 30, 46, 0.9);
        border: 1px solid rgba(167, 139, 250, 0.45);
        border-left: 3px solid #a78bfa;
        border-radius: 9px;
        max-width: 100%;
        box-sizing: border-box;
      }
      .hpc-head {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
        font-size: 12px;
      }
      .hpc-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 6px;
        background: rgba(109, 40, 217, 0.45);
        border: 1px solid rgba(167, 139, 250, 0.45);
        color: #ede9fe;
        font-size: 11.5px;
        font-weight: 700;
      }
      .hpc-brief {
        color: #e2e8f0;
        font-size: 12.5px;
        line-height: 1.45;
      }
      .hpc-path {
        font-size: 11px;
        color: #a5b4fc;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        background: rgba(15, 23, 42, 0.65);
        border: 1px solid rgba(129, 140, 248, 0.22);
        border-radius: 5px;
        padding: 2px 7px;
        word-break: break-all;
      }
      .hpc-note {
        font-size: 12.5px;
        color: #f8fafc;
        padding-top: 3px;
        border-top: 1px dashed rgba(148, 163, 184, 0.2);
      }
    `;
    document.head.appendChild(st);
  }

  function readCacheAll() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeCacheSession(sid, list) {
    if (!sid) return;
    try {
      const all = readCacheAll();
      if (Array.isArray(list) && list.length) all[sid] = list;
      else delete all[sid];
      localStorage.setItem(LS_KEY, JSON.stringify(all));
    } catch {}
  }

  function readMigratedMap() {
    try {
      const raw = localStorage.getItem(MIGRATED_LS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function markSessionMigrated(sid) {
    if (!sid) return;
    try {
      const m = readMigratedMap();
      if (m[sid]) return;
      m[sid] = 1;
      localStorage.setItem(MIGRATED_LS_KEY, JSON.stringify(m));
    } catch {}
  }

  function getSessionPins(sid) {
    if (!sid) return [];
    if (!pinsBySession.has(sid)) {
      const cached = readCacheAll()[sid];
      pinsBySession.set(sid, Array.isArray(cached) ? cached : []);
    }
    return pinsBySession.get(sid);
  }

  function setSessionPins(sid, list) {
    if (!sid) return;
    const clean = Array.isArray(list) ? list : [];
    pinsBySession.set(sid, clean);
    writeCacheSession(sid, clean);
    updateTopButton();
    syncBadgesInChat();
    if (_panelOpen) renderPopoverBody();
  }

  async function postPinnedApi(payload) {
    if (window.AgyCommon?.apiPost) {
      return await window.AgyCommon.apiPost("/api/pinned-messages", payload);
    }
    const token = window.AgyCommon?.getCsrfToken?.() || document.querySelector('meta[name="agy-csrf"]')?.content || "";
    const headers = { "Content-Type": "application/json" };
    if (token) headers["X-AGY-Token"] = token;
    const r = await fetch("/api/pinned-messages", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    return r.ok ? await r.json() : null;
  }

  async function loadSessionPins(sid) {
    if (!sid) {
      updateTopButton();
      return;
    }
    _lastLoadedSid = sid;
    const cached = readCacheAll()[sid];
    if (Array.isArray(cached)) {
      pinsBySession.set(sid, cached);
      updateTopButton();
      syncBadgesInChat();
    }
    try {
      const r = await fetch(`/api/pinned-messages?sessionId=${encodeURIComponent(sid)}`);
      if (!r.ok) return;
      const data = await r.json();
      if (data && data.ok && Array.isArray(data.pins)) {
        // Migrate legacy localStorage-only pins to backend disk archive at most once per session
        const alreadyMigrated = Boolean(readMigratedMap()[sid]);
        if (data.pins.length === 0 && !alreadyMigrated && Array.isArray(cached) && cached.length > 0) {
          let synced = null;
          for (const legacy of [...cached].reverse()) {
            try {
              const res = await postPinnedApi({ sessionId: sid, action: "pin", item: legacy });
              if (res && res.ok && Array.isArray(res.pins)) synced = res.pins;
            } catch {}
          }
          markSessionMigrated(sid);
          if (synced) {
            if ((window.state?.sessionId || "") === sid) setSessionPins(sid, synced);
            else {
              pinsBySession.set(sid, synced);
              writeCacheSession(sid, synced);
            }
            return;
          }
        }
        markSessionMigrated(sid);
        if ((window.state?.sessionId || "") === sid) {
          setSessionPins(sid, data.pins);
        } else {
          pinsBySession.set(sid, data.pins);
          writeCacheSession(sid, data.pins);
        }
      }
    } catch {
      // Graceful fallback to localStorage cache
    }
  }

  function getMsgKeyForCtx(ctx) {
    if (!ctx) return "";
    if (ctx.wrap?.dataset?.msgKey) return ctx.wrap.dataset.msgKey;
    if (typeof window.computeMsgKey === "function") {
      const k = window.computeMsgKey(ctx.role, ctx.record);
      if (ctx.wrap && k) ctx.wrap.dataset.msgKey = k;
      return k;
    }
    const txt = String(ctx.record?.rawText || ctx.wrap?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160);
    return `${ctx.role || "msg"}_${txt.length}_${txt.slice(0, 24)}`;
  }

  function buildPinItemFromCtx(ctx) {
    const msgKey = getMsgKeyForCtx(ctx);
    const meta = typeof window.extractCleanAuthorAndTime === "function"
      ? window.extractCleanAuthorAndTime(ctx.wrap, ctx.role)
      : { author: ctx.role === "user" ? "Master" : "AGY", time: "" };
    const raw = typeof window.stripReplyHeader === "function"
      ? window.stripReplyHeader(ctx.record?.rawText || "")
      : String(ctx.record?.rawText || "");
    const cleanText = raw.trim() || String(ctx.wrap?.querySelector(".msg-body, .bubble")?.innerText || "").trim() || "[圖片／附件訊息]";
    return {
      msgKey,
      role: ctx.role || "assistant",
      author: meta.author || (ctx.role === "user" ? "Master" : "AGY"),
      time: meta.time || "",
      preview: cleanText.slice(0, 4000),
      fullText: cleanText,
      charCount: cleanText.length,
      filePath: "",
      pinnedAt: Math.floor(Date.now() / 1000),
    };
  }

  async function togglePin(ctx) {
    const sid = window.state?.sessionId || "";
    if (!sid || !ctx) return;
    const item = buildPinItemFromCtx(ctx);
    if (!item.msgKey) return;

    const seq = (pinMutationSeq.get(sid) || 0) + 1;
    pinMutationSeq.set(sid, seq);

    const cur = [...getSessionPins(sid)];
    const idx = cur.findIndex((x) => x.msgKey === item.msgKey);
    const action = idx >= 0 ? "unpin" : "pin";
    if (idx >= 0) cur.splice(idx, 1);
    else cur.unshift(item);
    setSessionPins(sid, cur);

    try {
      const data = await postPinnedApi({ sessionId: sid, action, item });
      if (data && data.ok && Array.isArray(data.pins) && pinMutationSeq.get(sid) === seq) {
        if ((window.state?.sessionId || "") === sid) setSessionPins(sid, data.pins);
        else {
          pinsBySession.set(sid, data.pins);
          writeCacheSession(sid, data.pins);
        }
      }
    } catch {}
  }

  async function unpinByKey(msgKey) {
    const sid = window.state?.sessionId || "";
    if (!sid || !msgKey) return;
    const seq = (pinMutationSeq.get(sid) || 0) + 1;
    pinMutationSeq.set(sid, seq);
    const cur = getSessionPins(sid).filter((x) => x.msgKey !== msgKey);
    setSessionPins(sid, cur);
    try {
      const data = await postPinnedApi({ sessionId: sid, action: "unpin", item: { msgKey } });
      if (data && data.ok && Array.isArray(data.pins) && pinMutationSeq.get(sid) === seq) {
        if ((window.state?.sessionId || "") === sid) setSessionPins(sid, data.pins);
        else {
          pinsBySession.set(sid, data.pins);
          writeCacheSession(sid, data.pins);
        }
      }
    } catch {}
  }

  function findMessageWrapByKey(msgKey, previewFallback) {
    const chat = $("chat");
    if (!chat) return null;
    if (msgKey) {
      const exact = chat.querySelector(`[data-msg-key="${CSS.escape(msgKey)}"]`);
      if (exact) return exact;
    }
    // Fallback: match by cleaned snippet text WITHOUT trailing ellipsis so long messages still match
    const snippet = cleanPinBrief(previewFallback || "", 32, false);
    if (!snippet) return null;
    const candidates = chat.querySelectorAll("[data-msg-key], .msg, .msg-row");
    for (const w of candidates) {
      const txt = (w.innerText || "").replace(/\s+/g, " ");
      if (txt.includes(snippet)) return w;
    }
    return null;
  }

  async function waitUntilLoadMoreSettled(prevBtn, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // 原本那顆按鈕已被 upsertLoadMoreButton 換掉，或已解除 disabled
      if (!prevBtn.isConnected || !prevBtn.disabled) return;
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  async function jumpToPinned(pin, jumpBtn) {
    const startSid = window.state?.sessionId || "";
    let wrap = findMessageWrapByKey(pin.msgKey, pin.preview);
    // 若不在目前視窗內，自動一頁一頁等非同步載入完成，一路往更早歷史翻找（最多 40 頁）
    if (!wrap) {
      const chat = $("chat");
      for (let step = 0; step < 40; step++) {
        if ((window.state?.sessionId || "") !== startSid) {
          if (jumpBtn) jumpBtn.textContent = "跳轉";
          return false;
        }
        let moreBtn = chat?.querySelector(".load-more-btn");
        if (!moreBtn) break;
        if (moreBtn.disabled) {
          await waitUntilLoadMoreSettled(moreBtn, 5000);
          if ((window.state?.sessionId || "") !== startSid) {
            if (jumpBtn) jumpBtn.textContent = "跳轉";
            return false;
          }
          moreBtn = chat?.querySelector(".load-more-btn");
          if (!moreBtn) break;
        }
        if (jumpBtn) jumpBtn.textContent = `翻找中 (${step + 1})…`;
        moreBtn.click();
        await waitUntilLoadMoreSettled(moreBtn, 5000);
        // 給 DOM 渲染一幀時間
        await new Promise((r) => setTimeout(r, 40));
        if ((window.state?.sessionId || "") !== startSid) {
          if (jumpBtn) jumpBtn.textContent = "跳轉";
          return false;
        }
        wrap = findMessageWrapByKey(pin.msgKey, pin.preview);
        if (wrap) break;
      }
      if (jumpBtn) jumpBtn.textContent = "跳轉";
    }
    if (!wrap) {
      return false;
    }
    if (typeof window.setChatAutoFollow === "function") window.setChatAutoFollow(false);
    wrap.scrollIntoView({ behavior: "auto", block: "center" });
    setTimeout(() => {
      wrap.scrollIntoView({ behavior: "smooth", block: "center" });
      const target = wrap.querySelector(".bubble") || wrap;
      target.classList.remove("pin-jump-flash");
      void target.offsetWidth;
      target.classList.add("pin-jump-flash");
    }, 90);
    closePopover();
    return true;
  }

  function syncBadgesInChat() {
    const chat = $("chat");
    if (!chat) return;
    const sid = window.state?.sessionId || "";
    const pinSet = new Set(getSessionPins(sid).map((x) => x.msgKey));
    for (const w of chat.querySelectorAll("[data-msg-key]")) {
      const k = w.dataset.msgKey || "";
      const isPinned = k && pinSet.has(k);
      let pill = w.querySelector(":scope > .msg-pinned-pill");
      if (isPinned) {
        if (!pill) {
          pill = document.createElement("div");
          pill.className = "msg-pinned-pill";
          pill.textContent = "📌 已釘選";
          pill.title = "查看本對話所有已釘選訊息";
          pill.addEventListener("click", (e) => {
            e.stopPropagation();
            openPopover();
          });
          w.insertBefore(pill, w.firstChild);
        }
      } else if (pill) {
        pill.remove();
      }
    }
  }

  function updateTopButton() {
    const btn = $("pinnedMsgsBtn");
    const cntEl = $("pinnedMsgsCount");
    if (!btn || !cntEl) return;
    const sid = window.state?.sessionId || "";
    const count = getSessionPins(sid).length;
    btn.classList.toggle("has-pins", count > 0);
    btn.classList.toggle("is-open", _panelOpen);
    cntEl.textContent = String(count);
    btn.title = count > 0 ? `查看已釘選的訊息（${count} 則）` : "已釘選的訊息（目前無）";
  }

  function cleanPinBrief(raw, maxLen = 72, addEllipsis = true) {
    const s = String(raw || "")
      .replace(/\r\n/g, "\n")
      .replace(/^\s*(?:---+|___+|\*\*\*+)\s*$/gm, "")
      .replace(/^[#>*\-\s]+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (s.length <= maxLen) return s;
    return addEllipsis ? s.slice(0, maxLen) + "…" : s.slice(0, maxLen);
  }

  function shortPathLabel(fp) {
    if (!fp) return "";
    const norm = String(fp).replace(/\\/g, "/");
    const parts = norm.split("/");
    return parts[parts.length - 1] || norm;
  }

  async function ensurePinArchived(pin) {
    if (pin && pin.filePath) return pin;
    const sid = window.state?.sessionId || "";
    if (!sid || !pin?.msgKey) return pin;
    try {
      const data = await postPinnedApi({ sessionId: sid, action: "pin", item: pin });
      if (data && data.ok && Array.isArray(data.pins)) {
        setSessionPins(sid, data.pins);
        const updated = data.pins.find((x) => x.msgKey === pin.msgKey);
        if (updated) return updated;
      }
    } catch {}
    return pin;
  }

  function shortAuthorName(author, role) {
    const a = String(author || "").replace(/^AGY\s*·\s*/i, "").trim();
    return a || (role === "user" ? "Master" : "AGY");
  }

  async function insertPinRefToComposer(pin) {
    const ed = $("input");
    if (!ed) return false;
    const archivedPin = await ensurePinArchived(pin);
    const id = _pinCardSeq++;
    const author = archivedPin.author || (archivedPin.role === "user" ? "Master" : "AGY");
    const shortAuthor = shortAuthorName(author, archivedPin.role);
    const time = archivedPin.time || "";
    const brief = cleanPinBrief(archivedPin.preview || archivedPin.fullText || "", 68);
    const filePath = String(archivedPin.filePath || "").trim();
    const charCount = Number(archivedPin.charCount || (archivedPin.preview || "").length || 0);

    const rec = {
      id,
      msgKey: archivedPin.msgKey || "",
      author,
      time,
      brief,
      filePath,
      charCount,
      note: "",
    };
    pinCardsMap.set(id, rec);

    const card = document.createElement("span");
    card.className = "rich-pin-card";
    card.contentEditable = "false";
    card.dataset.pinCardId = String(id);

    const head = document.createElement("div");
    head.className = "rpc-head";

    const badge = document.createElement("span");
    badge.className = "rpc-badge";
    badge.textContent = `📌 ${shortAuthor}${time ? " · " + time : ""}`;
    badge.title = "點擊跳回原訊息";
    badge.addEventListener("click", (e) => {
      e.stopPropagation();
      jumpToPinned(archivedPin);
    });

    const briefEl = document.createElement("span");
    briefEl.className = "rpc-brief";
    briefEl.textContent = brief ? `「${brief}」` : "已釘選記憶";
    briefEl.title = brief;

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "rpc-del";
    delBtn.textContent = "×";
    delBtn.title = "移除這張記憶指標卡";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      pinCardsMap.delete(id);
      card.remove();
      if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    });

    head.append(badge, briefEl, delBtn);

    const pathRow = document.createElement("div");
    pathRow.className = "rpc-path-row" + (filePath ? "" : " is-warn");
    if (filePath) {
      pathRow.textContent = `📄 指標：${shortPathLabel(filePath)}${charCount ? `（${charCount} 字，AI 直接 read_file 無損讀原檔）` : ""}`;
      pathRow.title = `完整原檔路徑：${filePath}`;
    } else {
      pathRow.textContent = "⚠️ 尚未取得磁碟路徑（請重整或重試釘選以落盤 .md）";
    }

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.className = "rpc-note";
    noteInput.placeholder = "寫補充說明…（留空即純指標）";
    noteInput.addEventListener("input", () => {
      rec.note = noteInput.value;
    });
    noteInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.stopPropagation();
      }
      if (e.key === "Backspace" && !noteInput.value) {
        e.stopPropagation();
      }
    });
    noteInput.addEventListener("mousedown", (e) => e.stopPropagation());
    noteInput.addEventListener("click", (e) => e.stopPropagation());

    card.append(head, pathRow, noteInput);

    if (typeof window.insertNodeAtRichCursor === "function") {
      window.insertNodeAtRichCursor(card);
    } else {
      ed.appendChild(card);
      ed.appendChild(document.createTextNode("\u200B"));
      if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    }
    closePopover();
    setTimeout(() => noteInput.focus(), 10);
    return true;
  }

  function serializePinCardById(pinCardId) {
    const rec = pinCardsMap.get(Number(pinCardId));
    if (!rec) return "";
    const timePart = rec.time ? ` · ${rec.time}` : "";
    const lines = [`[📌 釘選記憶指標｜${rec.author}${timePart}]`];
    if (rec.brief) lines.push(`- 標題：${rec.brief}`);
    if (rec.filePath) {
      const charInfo = rec.charCount ? `，共 ${rec.charCount} 字` : "";
      lines.push(`- 完整原檔（請直接 read_file 讀取${charInfo}）：${rec.filePath}`);
    } else {
      lines.push(`- 狀態：尚無磁碟檔（msgKey: ${rec.msgKey}）`);
    }
    const note = String(rec.note || "").trim();
    if (note) lines.push(`- 補充說明：${note}`);
    lines.push("[/📌]");
    return lines.join("\n");
  }

  function clearPinCards() {
    pinCardsMap.clear();
  }

  function buildHistoryPinCardEl(wrap, header, body) {
    const card = document.createElement("div");
    card.className = "hist-pin-card";
    const lines = String(body || "").split("\n").map((l) => l.trim()).filter(Boolean);
    let brief = "";
    let filePath = "";
    let note = "";
    const extra = [];
    for (const ln of lines) {
      if (/^-\s*標題：/.test(ln)) brief = ln.replace(/^-\s*標題：/, "").trim();
      else if (/^-\s*完整原檔/.test(ln)) filePath = ln.replace(/^-\s*完整原檔[^：]*：/, "").trim();
      else if (/^-\s*補充說明：/.test(ln)) note = ln.replace(/^-\s*補充說明：/, "").trim();
      else extra.push(ln.replace(/^>\s?/, ""));
    }
    if (!brief && extra.length) brief = cleanPinBrief(extra.join(" "), 120);

    const head = document.createElement("div");
    head.className = "hpc-head";
    const badge = document.createElement("span");
    badge.className = "hpc-badge";
    badge.textContent = `📌 ${String(header || "釘選記憶指標").replace(/^釘選記憶指標｜/, "").replace(/^引用已釘選記憶｜/, "")}`;
    head.appendChild(badge);
    card.appendChild(head);

    if (brief) {
      const bEl = document.createElement("div");
      bEl.className = "hpc-brief";
      bEl.textContent = `「${brief}」`;
      card.appendChild(bEl);
    }
    if (filePath) {
      const pEl = document.createElement("div");
      pEl.className = "hpc-path";
      pEl.textContent = `📄 ${filePath}`;
      pEl.title = "AI 可直接透過 read_file 無損讀取此原檔";
      card.appendChild(pEl);
    }
    if (note) {
      const nEl = document.createElement("div");
      nEl.className = "hpc-note";
      nEl.textContent = note;
      card.appendChild(nEl);
    }
    return card;
  }

  function renderPinMarkdown(raw) {
    const cleaned = String(raw || "")
      .replace(/\r\n/g, "\n")
      .replace(/^\s*(?:---+|___+|\*\*\*+)\s*$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!cleaned) return "";
    if (typeof window.renderMarkdown === "function") {
      try {
        return window.renderMarkdown(cleaned);
      } catch {}
    }
    // Lightweight clean fallback if global renderMarkdown isn't exposed
    return cleaned
      .split("\n")
      .map((ln) => {
        const s = escHtml(ln)
          .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
          .replace(/`([^`]+)`/g, "<code>$1</code>");
        if (/^#{1,4}\s+/.test(ln)) return `<h3>${s.replace(/^#{1,4}\s+/, "")}</h3>`;
        return s ? `<p>${s}</p>` : "";
      })
      .join("");
  }

  function renderPopoverBody() {
    const body = $("pinnedMsgsBody");
    if (!body) return;
    const sid = window.state?.sessionId || "";
    const pins = getSessionPins(sid);
    if (!pins.length) {
      body.innerHTML = `<div class="pin-empty">這個對話還沒有釘選任何訊息 📌<br/>滑鼠移到任一則訊息點「⋯」→「📌 釘選訊息」就能收進這裡！</div>`;
      return;
    }
    body.innerHTML = "";
    for (const pin of pins) {
      const card = document.createElement("div");
      card.className = "pin-card";
      const isUser = pin.role === "user";
      card.innerHTML = `
        <div class="pin-card-head">
          <div class="pin-card-meta">
            <span class="pin-card-author ${isUser ? "is-user" : ""}">${escHtml(pin.author || (isUser ? "Master" : "AGY"))}</span>
            ${pin.time ? `<span class="pin-card-time">${escHtml(pin.time)}</span>` : ""}
          </div>
          <div class="pin-card-actions">
            <button type="button" class="pin-act-btn primary js-pin-quote" title="將摘要與無損原文路徑插入輸入框，直接交給 AI 精讀">↪ 引用給 AI</button>
            <button type="button" class="pin-act-btn js-pin-jump" title="跳轉到原訊息">跳轉</button>
            <button type="button" class="pin-act-btn js-pin-copy" title="複製訊息預覽內容（完整無損原文請見已存 .md 檔）">複製</button>
            <button type="button" class="pin-act-btn danger js-pin-del" title="取消釘選">✕</button>
          </div>
        </div>
        <div class="pin-card-text">${renderPinMarkdown(pin.preview || "")}</div>
      `;
      const textEl = card.querySelector(".pin-card-text");
      requestAnimationFrame(() => {
        if (textEl && textEl.scrollHeight > 158) {
          textEl.classList.add("has-overflow");
          const expBtn = document.createElement("button");
          expBtn.type = "button";
          expBtn.className = "pin-expand-btn";
          expBtn.textContent = "展開全文";
          expBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const expanded = textEl.classList.toggle("is-expanded");
            expBtn.textContent = expanded ? "收合" : "展開全文";
          });
          card.appendChild(expBtn);
        }
      });
      card.addEventListener("click", async () => {
        const jumpBtn = card.querySelector(".js-pin-jump");
        if (!(await jumpToPinned(pin, jumpBtn))) {
          if (jumpBtn) {
            jumpBtn.textContent = "更早歷史未載入";
            setTimeout(() => { jumpBtn.textContent = "跳轉"; }, 1800);
          }
        }
      });
      card.querySelector(".js-pin-quote")?.addEventListener("click", (e) => {
        e.stopPropagation();
        insertPinRefToComposer(pin);
      });
      card.querySelector(".js-pin-jump")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        const btnEl = e.currentTarget;
        if (!(await jumpToPinned(pin, btnEl))) {
          btnEl.textContent = "更早歷史未載入";
          setTimeout(() => { btnEl.textContent = "跳轉"; }, 1800);
        }
      });
      card.querySelector(".js-pin-copy")?.addEventListener("click", (e) => {
        e.stopPropagation();
        const b = e.currentTarget;
        navigator.clipboard?.writeText(pin.preview || "").then(() => {
          b.textContent = "已複製";
          setTimeout(() => { b.textContent = "複製"; }, 1200);
        }).catch(() => {});
      });
      card.querySelector(".js-pin-del")?.addEventListener("click", (e) => {
        e.stopPropagation();
        unpinByKey(pin.msgKey);
      });
      body.appendChild(card);
    }
  }

  function openPopover() {
    const pop = $("pinnedMsgsPopover");
    if (!pop) return;
    _panelOpen = true;
    renderPopoverBody();
    pop.classList.add("show");
    const btn = $("pinnedMsgsBtn");
    if (btn) {
      const r = btn.getBoundingClientRect();
      const popW = Math.min(390, window.innerWidth - 28);
      const left = Math.max(14, Math.min(r.left, window.innerWidth - popW - 14));
      pop.style.left = `${Math.round(left)}px`;
      pop.style.right = "auto";
      pop.style.top = `${Math.round(r.bottom + 8)}px`;
    }
    updateTopButton();
  }

  function closePopover() {
    const pop = $("pinnedMsgsPopover");
    if (!pop) return;
    _panelOpen = false;
    pop.classList.remove("show");
    updateTopButton();
  }

  function mountUI() {
    injectStyles();

    // 1. Add "📌 釘選訊息" item into #msgMoreMenu
    const moreMenu = $("msgMoreMenu");
    if (moreMenu && !$("mmmPinBtn")) {
      const btn = document.createElement("button");
      btn.id = "mmmPinBtn";
      btn.className = "mmm-item";
      btn.type = "button";
      btn.innerHTML = `<span>📌</span><span class="mmm-pin-label">釘選訊息</span>`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const ctx = typeof window._getActiveMsgPopoverCtx === "function" ? window._getActiveMsgPopoverCtx() : null;
        if (ctx) togglePin(ctx);
        if (typeof window.closeMsgPopovers === "function") window.closeMsgPopovers();
      });
      moreMenu.insertBefore(btn, moreMenu.firstChild);

      // Update label dynamically whenever #msgMoreMenu becomes visible
      const mo = new MutationObserver(() => {
        if (!moreMenu.classList.contains("show")) return;
        const ctx = typeof window._getActiveMsgPopoverCtx === "function" ? window._getActiveMsgPopoverCtx() : null;
        const sid = window.state?.sessionId || "";
        const k = getMsgKeyForCtx(ctx);
        const isPinned = k && getSessionPins(sid).some((x) => x.msgKey === k);
        const lbl = btn.querySelector(".mmm-pin-label");
        if (lbl) lbl.textContent = isPinned ? "取消釘選" : "釘選訊息";
      });
      mo.observe(moreMenu, { attributes: true, attributeFilter: ["class"] });
    }

    // 2. Mount topbar "📌" button right beside #compactWrap
    const compactWrap = $("compactWrap");
    if (compactWrap && !$("pinnedMsgsBtn")) {
      const wrap = document.createElement("div");
      wrap.className = "pin-top-wrap";
      wrap.innerHTML = `
        <button id="pinnedMsgsBtn" class="pin-top-btn" type="button" title="已釘選的訊息">
          <span>📌</span>
          <span id="pinnedMsgsCount" class="pin-top-count">0</span>
        </button>
      `;
      compactWrap.parentNode.insertBefore(wrap, compactWrap.nextSibling);
      $("pinnedMsgsBtn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        if (_panelOpen) closePopover();
        else openPopover();
      });
    }

    // 3. Mount floating "已釘選的訊息" popover panel
    if (!$("pinnedMsgsPopover")) {
      const pop = document.createElement("div");
      pop.id = "pinnedMsgsPopover";
      pop.className = "pin-popover";
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", "已釘選的訊息");
      pop.innerHTML = `
        <div class="pin-pop-head">
          <div class="pin-pop-title"><span>📌</span><span>已釘選的訊息</span></div>
          <button id="pinnedMsgsCloseBtn" class="pin-pop-close" type="button" title="關閉">✕</button>
        </div>
        <div id="pinnedMsgsBody" class="pin-pop-body"></div>
      `;
      document.body.appendChild(pop);
      $("pinnedMsgsCloseBtn")?.addEventListener("click", closePopover);
      document.addEventListener("click", (e) => {
        if (!_panelOpen) return;
        if (pop.contains(e.target)) return;
        if ($("pinnedMsgsBtn")?.contains(e.target)) return;
        if (e.target?.closest?.(".msg-pinned-pill")) return;
        closePopover();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && _panelOpen) closePopover();
      });
    }

    // 4. Observe chat DOM and sessionId changes to keep pins & badges in sync
    const chat = $("chat");
    if (chat) {
      let badgeTimer = null;
      const chatObs = new MutationObserver(() => {
        const curSid = window.state?.sessionId || "";
        if (curSid && curSid !== _lastLoadedSid) {
          loadSessionPins(curSid);
        }
        clearTimeout(badgeTimer);
        badgeTimer = setTimeout(syncBadgesInChat, 120);
      });
      chatObs.observe(chat, { childList: true });
    }

    // Periodic lightweight sessionId check (for quick switching before chat renders)
    setInterval(() => {
      const curSid = window.state?.sessionId || "";
      if (curSid && curSid !== _lastLoadedSid) {
        loadSessionPins(curSid);
      }
    }, 600);

    if (window.state?.sessionId) {
      loadSessionPins(window.state.sessionId);
    } else {
      updateTopButton();
    }
  }

  window.PinnedMessagesUI = {
    open: openPopover,
    close: closePopover,
    reload: () => loadSessionPins(window.state?.sessionId || ""),
    getPins: () => getSessionPins(window.state?.sessionId || ""),
    serializePinCardById,
    buildHistoryPinCardEl,
    clearPinCards,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountUI);
  } else {
    mountUI();
  }
})();
