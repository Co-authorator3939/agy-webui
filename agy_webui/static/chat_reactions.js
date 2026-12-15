/* ============================================================================
 * AGY WebUI — Message Reactions & Floating Messenger Popovers
 * Extracted from agy_webui/index.html (L4787-L5187)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const MSG_REACTIONS_LS_KEY = "agy_msg_reactions_cache_v1";
  const QUICK_REACT_EMOJIS = ["❤️", "😢", "😭", "🥺", "🥵", "🛐", "❓"];

  const sessionReactionsMap = new Map(); // sessionId -> { [msgKey]: string[] }
  const pendingReactionsBySession = new Map(); // sessionId -> Map<`${msgKey}::${emoji}`, item>
  let _activePopoverCtx = null; // { kind: "more"|"react", wrap, role, record, anchorBtn }
  let _popoverOpenScrollTop = 0;
  let _uiBound = false;

  const escHtml = window.AgyCommon.escHtml;

  function stripReply(s) {
    if (typeof window.stripReplyHeader === "function") return window.stripReplyHeader(s);
    return String(s || "");
  }

  function extractAuthorAndTime(wrap, role) {
    if (typeof window.extractCleanAuthorAndTime === "function") {
      return window.extractCleanAuthorAndTime(wrap, role);
    }
    return { author: role === "user" ? "Master" : "AGY", time: "" };
  }

  function fnv1a32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  function computeMsgKey(role, record) {
    const raw = stripReply(record?.rawText || "").replace(/\s+/g, " ").trim();
    const base = raw ? raw.slice(0, 160) : `imgs:${(record?.inlineImages || []).length}`;
    return `${role}_${fnv1a32(base)}`;
  }

  function _readReactionsCacheAll() {
    try {
      const raw = localStorage.getItem(MSG_REACTIONS_LS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function _writeReactionsCacheSession(sid, mapObj) {
    if (!sid) return;
    try {
      const all = _readReactionsCacheAll();
      if (mapObj && Object.keys(mapObj).length) all[sid] = mapObj;
      else delete all[sid];
      localStorage.setItem(MSG_REACTIONS_LS_KEY, JSON.stringify(all));
    } catch {}
  }

  function getSessionReactions(sid) {
    if (!sid) return {};
    if (!sessionReactionsMap.has(sid)) {
      const cached = _readReactionsCacheAll()[sid];
      sessionReactionsMap.set(sid, cached && typeof cached === "object" ? { ...cached } : {});
    }
    return sessionReactionsMap.get(sid);
  }

  function getPendingReactionsMap(sid) {
    const key = sid || "__default__";
    if (!pendingReactionsBySession.has(key)) pendingReactionsBySession.set(key, new Map());
    return pendingReactionsBySession.get(key);
  }

  async function loadSessionReactions(sid) {
    if (!sid) return;
    const cached = _readReactionsCacheAll()[sid];
    if (cached && typeof cached === "object") {
      sessionReactionsMap.set(sid, { ...cached });
      syncAllMsgReactionsInChat();
    }
    try {
      if (typeof window.api !== "function") return;
      const res = await window.api(`/api/reactions?sessionId=${encodeURIComponent(sid)}`);
      if (res && res.ok && res.reactions && typeof res.reactions === "object") {
        sessionReactionsMap.set(sid, { ...res.reactions });
        _writeReactionsCacheSession(sid, res.reactions);
        if (window.state?.sessionId === sid) syncAllMsgReactionsInChat();
      }
    } catch {
      // Graceful fallback to localStorage cache if server hasn't restarted yet
    }
  }

  function syncMsgReactionsEl(wrap, role, record) {
    if (!wrap || !record) return;
    const box = wrap.querySelector(".msg-reactions");
    if (!box) return;
    const sid = window.state?.sessionId || "";
    const msgKey = computeMsgKey(role, record);
    wrap.dataset.msgKey = msgKey;
    const sessMap = getSessionReactions(sid);
    const emojis = Array.isArray(sessMap[msgKey]) ? sessMap[msgKey] : [];
    if (!emojis.length) {
      box.style.display = "none";
      box.innerHTML = "";
      return;
    }
    const pend = getPendingReactionsMap(sid);
    box.style.display = "flex";
    box.innerHTML = "";
    for (const em of emojis) {
      const isPend = pend.has(`${msgKey}::${em}`);
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "msg-react-pill" + (isPend ? " is-pending" : "");
      pill.dataset.emoji = em;
      pill.title = isPend
        ? `已標記 ${em}（下次發話將告知對方；再點一次取消）`
        : `已按 ${em}（再點一次取消）`;
      pill.innerHTML = `<span>${escHtml(em)}</span>${isPend ? '<span class="mrp-dot" aria-hidden="true"></span>' : ""}`;
      box.appendChild(pill);
    }
  }

  function syncAllMsgReactionsInChat() {
    document.querySelectorAll("#chat .msg").forEach((el) => {
      if (el._record) {
        const role = el.classList.contains("user") ? "user" : "ai";
        syncMsgReactionsEl(el, role, el._record);
      }
    });
  }

  function renderPendingReactionsBar() {
    const bar = $("pendingReactionsBar");
    if (!bar) return;
    const sid = window.state?.sessionId || "";
    const pend = getPendingReactionsMap(sid);
    if (!pend.size) {
      bar.classList.remove("show");
      bar.innerHTML = "";
      return;
    }
    bar.classList.add("show");
    bar.innerHTML = `<span class="prb-label">✨ 下次發話將告知反應：</span>`;
    for (const [k, item] of pend.entries()) {
      const chip = document.createElement("span");
      chip.className = "prb-chip";
      const shortSnip = item.snippet.length > 24 ? item.snippet.slice(0, 24) + "…" : item.snippet;
      chip.title = `對「${item.author}：${item.snippet}」按了 ${item.emoji}（點擊跳回原訊息）`;
      const txt = document.createElement("span");
      txt.className = "prb-chip-txt";
      txt.textContent = `${item.emoji} ${shortSnip}`;
      const xBtn = document.createElement("button");
      xBtn.type = "button";
      xBtn.className = "prb-chip-x";
      xBtn.textContent = "×";
      xBtn.title = "這次發話不特別告知（保留畫面上的貼紙）";
      xBtn.onclick = (e) => {
        e.stopPropagation();
        pend.delete(k);
        renderPendingReactionsBar();
        if (item.targetEl && item.targetEl._record) {
          syncMsgReactionsEl(item.targetEl, item.role, item.targetEl._record);
        }
      };
      chip.onclick = () => {
        if (item.targetEl && document.body.contains(item.targetEl) && typeof window.flashJumpMessage === "function") {
          window.flashJumpMessage(item.targetEl);
        }
      };
      chip.append(txt, xBtn);
      bar.appendChild(chip);
    }
  }

  function toggleMessageReaction(wrap, role, record, emoji) {
    const em = String(emoji || "").trim();
    if (!wrap || !record || !em) return;
    const sid = window.state?.sessionId || "";
    const msgKey = computeMsgKey(role, record);
    const sessMap = getSessionReactions(sid);
    const prev = Array.isArray(sessMap[msgKey]) ? [...sessMap[msgKey]] : [];
    const idx = prev.indexOf(em);
    const pend = getPendingReactionsMap(sid);
    const pKey = `${msgKey}::${em}`;
    let next;
    if (idx >= 0) {
      prev.splice(idx, 1);
      next = prev;
      pend.delete(pKey);
    } else {
      next = [...prev, em].slice(0, 12);
      const { author, time } = extractAuthorAndTime(wrap, role);
      const cleanBody = stripReply(record.rawText || "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[*_`~#>]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const fallbackLabel = (record.inlineImages || []).length
        ? "[圖片 / 附件]"
        : ((record.tools && record.tools.size) || record.thoughtText ? "[思考 / 工具執行]" : "[訊息]");
      const snippet = cleanBody ? (cleanBody.length > 48 ? cleanBody.slice(0, 48) + "…" : cleanBody) : fallbackLabel;
      pend.set(pKey, { msgKey, role, author, time, snippet, emoji: em, targetEl: wrap });
    }
    if (next.length) sessMap[msgKey] = next;
    else delete sessMap[msgKey];
    sessionReactionsMap.set(sid, sessMap);
    _writeReactionsCacheSession(sid, sessMap);
    syncMsgReactionsEl(wrap, role, record);
    renderPendingReactionsBar();
    if (sid && typeof window.api === "function") {
      window.api("/api/reactions", { sessionId: sid, msgKey, emojis: next }).catch(() => {});
    }
  }

  function consumePendingReactionsBlock(sid) {
    const pend = getPendingReactionsMap(sid);
    if (!pend.size) return "";
    const grouped = new Map();
    for (const item of pend.values()) {
      const key = item.msgKey || `${item.author}::${item.snippet}`;
      if (!grouped.has(key)) {
        grouped.set(key, { label: `${item.author}：${item.snippet}`, emojis: [] });
      }
      grouped.get(key).emojis.push(item.emoji);
    }
    const lines = [];
    for (const g of grouped.values()) {
      lines.push(`- Master 對「${g.label}」按了 ${g.emojis.join(" ")}`);
    }
    const affected = Array.from(pend.values());
    pend.clear();
    renderPendingReactionsBar();
    for (const it of affected) {
      if (it.targetEl && it.targetEl._record) {
        syncMsgReactionsEl(it.targetEl, it.role, it.targetEl._record);
      }
    }
    return `[☺ 表情反應]\n${lines.join("\n")}\n[/☺]\n`;
  }

  function closeMsgPopovers() {
    $("msgMoreMenu")?.classList.remove("show");
    const rb = $("msgReactBar");
    if (rb) {
      rb.classList.remove("show", "is-expanded");
    }
    if (_activePopoverCtx) {
      _activePopoverCtx.wrap?.classList.remove("menu-open");
      _activePopoverCtx.anchorBtn?.classList.remove("active");
      _activePopoverCtx = null;
    }
  }

  function positionFixedPopover(popEl, anchorBtn, preferAbove = true) {
    const rect = anchorBtn.getBoundingClientRect();
    const chatEl = $("chat");
    const minTop = chatEl ? Math.max(10, Math.round(chatEl.getBoundingClientRect().top) + 6) : 10;
    _popoverOpenScrollTop = chatEl ? chatEl.scrollTop : 0;
    popEl.style.left = "-9999px";
    popEl.style.top = "-9999px";
    popEl.classList.add("show");
    const pw = popEl.offsetWidth || 200;
    const ph = popEl.offsetHeight || 44;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left + rect.width / 2 - pw / 2;
    left = Math.max(10, Math.min(vw - pw - 10, left));
    let top = preferAbove ? rect.top - ph - 8 : rect.bottom + 8;
    if (preferAbove && top < minTop) top = rect.bottom + 8;
    if (!preferAbove && top + ph > vh - 10) top = rect.top - ph - 8;
    top = Math.max(minTop, Math.min(vh - ph - 10, top));
    popEl.style.left = `${Math.round(left)}px`;
    popEl.style.top = `${Math.round(top)}px`;
  }

  function openMsgMoreMenu(anchorBtn, wrap, role, record) {
    const wasSame = _activePopoverCtx && _activePopoverCtx.kind === "more" && _activePopoverCtx.wrap === wrap;
    closeMsgPopovers();
    if (wasSame) return;
    const menu = $("msgMoreMenu");
    if (!menu) return;
    _activePopoverCtx = { kind: "more", wrap, role, record, anchorBtn };
    wrap.classList.add("menu-open");
    anchorBtn.classList.add("active");
    const paired = typeof window.findPairedTurnMsg === "function" ? window.findPairedTurnMsg(wrap, role) : null;
    const sub = menu.querySelector("#mmmForwardBtn .mmm-sub");
    if (sub) sub.textContent = paired ? "預設雙方正文" : "轉發這則";
    positionFixedPopover(menu, anchorBtn, false);
  }

  function renderMsgReactMoreGrid(wrap, role, record) {
    const grid = $("mrbMoreGrid");
    if (!grid) return;
    const sid = window.state?.sessionId || "";
    const msgKey = computeMsgKey(role, record);
    const activeSet = new Set(getSessionReactions(sid)[msgKey] || []);
    const myList = window._getMyEmojis ? window._getMyEmojis() : [];
    const merged = [...new Set([...myList, "👍", "👏", "🔥", "✨", "💜", "🐾", "👀", "😂", "🤣", "😮", "😠", "💖"])];
    grid.innerHTML = "";
    for (const em of merged) {
      if (!em) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mrb-emoji" + (activeSet.has(em) ? " is-active" : "");
      b.textContent = em;
      b.title = `按 ${em}`;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = (e) => {
        e.stopPropagation();
        toggleMessageReaction(wrap, role, record, em);
        closeMsgPopovers();
      };
      grid.appendChild(b);
    }
  }

  function openMsgReactBar(anchorBtn, wrap, role, record) {
    const wasSame = _activePopoverCtx && _activePopoverCtx.kind === "react" && _activePopoverCtx.wrap === wrap;
    closeMsgPopovers();
    if (wasSame) return;
    const bar = $("msgReactBar");
    const row = $("mrbQuickRow");
    if (!bar || !row) return;
    _activePopoverCtx = { kind: "react", wrap, role, record, anchorBtn };
    wrap.classList.add("menu-open");
    anchorBtn.classList.add("active");
    const sid = window.state?.sessionId || "";
    const msgKey = computeMsgKey(role, record);
    const activeSet = new Set(getSessionReactions(sid)[msgKey] || []);
    row.innerHTML = "";
    for (const em of QUICK_REACT_EMOJIS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mrb-emoji" + (activeSet.has(em) ? " is-active" : "");
      b.textContent = em;
      b.title = activeSet.has(em) ? `取消 ${em}` : `按 ${em}（下次發話將告知對方）`;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = (e) => {
        e.stopPropagation();
        toggleMessageReaction(wrap, role, record, em);
        closeMsgPopovers();
      };
      row.appendChild(b);
    }
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "mrb-plus";
    plus.textContent = "+";
    plus.title = "展開我的表情庫選更多表情";
    plus.onmousedown = (e) => e.preventDefault();
    plus.onclick = (e) => {
      e.stopPropagation();
      const exp = bar.classList.toggle("is-expanded");
      plus.classList.toggle("active", exp);
      if (exp) {
        renderMsgReactMoreGrid(wrap, role, record);
        const inp = $("mrbAddInput");
        if (inp) inp.value = "";
      }
      positionFixedPopover(bar, anchorBtn, true);
    };
    row.appendChild(plus);
    bar.classList.remove("is-expanded");
    positionFixedPopover(bar, anchorBtn, true);
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    $("mmmForwardBtn")?.addEventListener("mousedown", (e) => e.preventDefault());
    $("mmmForwardBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!_activePopoverCtx) return;
      const { wrap, role, record } = _activePopoverCtx;
      closeMsgPopovers();
      if (typeof window.openForwardModal === "function") {
        window.openForwardModal(wrap, role, record);
      }
    });
    $("mmmCopyBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!_activePopoverCtx) return;
      const { record } = _activePopoverCtx;
      navigator.clipboard.writeText(record?.rawText || "").catch(() => {});
      const btn = $("mmmCopyBtn");
      if (!btn) return;
      const orig = btn.innerHTML;
      btn.innerHTML = `<span>✅</span><span>已複製全文！</span>`;
      setTimeout(() => {
        btn.innerHTML = orig;
        closeMsgPopovers();
      }, 550);
    });
    $("mrbAddInput")?.addEventListener("input", (e) => {
      if (!_activePopoverCtx) return;
      const val = e.target.value || "";
      const m = val.match(/[\u2600-\u27BF\uD83C-\uDBFF][\uDC00-\uDFFF]?(?:\uFE0F|\u200D[\u2600-\u27BF\uD83C-\uDBFF][\uDC00-\uDFFF]?)*/);
      if (m && m[0]) {
        const em = m[0];
        if (window._learnMyEmojis) window._learnMyEmojis(em);
        const { wrap, role, record } = _activePopoverCtx;
        e.target.value = "";
        toggleMessageReaction(wrap, role, record, em);
        closeMsgPopovers();
      }
    });
    document.addEventListener("click", (e) => {
      if (!_activePopoverCtx) return;
      if (e.target.closest("#msgMoreMenu") || e.target.closest("#msgReactBar") || e.target.closest(".msg-hover-bar")) return;
      closeMsgPopovers();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && _activePopoverCtx) {
        e.preventDefault();
        closeMsgPopovers();
      }
    });
    $("chat")?.addEventListener("scroll", () => {
      if (!_activePopoverCtx) return;
      const chatEl = $("chat");
      if (!chatEl || Math.abs(chatEl.scrollTop - _popoverOpenScrollTop) > 28) {
        closeMsgPopovers();
      }
    }, { passive: true });
  }

  // Auto-bind DOM listeners immediately if DOM is ready, or on DOMContentLoaded
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.loadSessionReactions = loadSessionReactions;
  window.syncMsgReactionsEl = syncMsgReactionsEl;
  window.syncAllMsgReactionsInChat = syncAllMsgReactionsInChat;
  window.renderPendingReactionsBar = renderPendingReactionsBar;
  window.toggleMessageReaction = toggleMessageReaction;
  window.consumePendingReactionsBlock = consumePendingReactionsBlock;
  window.closeMsgPopovers = closeMsgPopovers;
  window.openMsgMoreMenu = openMsgMoreMenu;
  window._getActiveMsgPopoverCtx = () => _activePopoverCtx;
  window.computeMsgKey = computeMsgKey;
  window.openMsgReactBar = openMsgReactBar;
  window.ChatReactionsUI = {
    bindUi,
    loadSessionReactions,
    syncMsgReactionsEl,
    syncAllMsgReactionsInChat,
    renderPendingReactionsBar,
    toggleMessageReaction,
    consumePendingReactionsBlock,
    closeMsgPopovers,
    openMsgMoreMenu,
    computeMsgKey,
    openMsgReactBar,
  };
})();
