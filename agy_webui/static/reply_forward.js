/* ============================================================================
 * AGY WebUI — Reply, Quote, Guard Card & Forward Modal Subsystem
 * Extracted from agy_webui/index.html (L3794-L4332)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const INLINE_QUOTE_RE = /\[(↩ 回覆 |↪ 轉發自 |↩ 批註｜|↩ 引述｜)([^\n]+)\]\n([\s\S]*?)\n\[\/(?:↩|↪)\]/g;
  const INLINE_GUARD_RE = /\[🛡️ ([^\n]+)\]\n([\s\S]*?)\n\[\/🛡️\]/g;
  const INLINE_REACT_BLOCK_RE = /^\[☺ 表情反應\]\n([\s\S]*?)\n\[\/☺\]\s*/;
  const INLINE_REACT_STRIP_RE = /\[☺ 表情反應\]\n[\s\S]*?\n\[\/☺\]\s*/g;
  const QUICK_REACT_EMOJIS = ["❤️", "😢", "😭", "🥺", "🥵", "🛐", "❓"];
  const MSG_REACTIONS_LS_KEY = "agy_msg_reactions_cache_v1";

  /* Forward Modal Picker state (with Default Turn-Pair Support) */
  let _fwdDraftPayload = null;
  let _fwdSinglePayload = null;
  let _fwdPairPayload = null;
  let _fwdAllRooms = [];
  let _uiBound = false;

  const escHtml = window.AgyCommon.escHtml;

  function renderInlineSafe(s) {
    if (typeof window.renderInline === "function") return window.renderInline(s);
    return escHtml(s);
  }

  function parseReactionHeader(raw) {
    const s = String(raw || "").replace(/\r\n/g, "\n");
    const m = s.match(INLINE_REACT_BLOCK_RE);
    if (!m) return null;
    const lines = m[1].split("\n").map((ln) => ln.trim()).filter(Boolean);
    const items = [];
    for (const ln of lines) {
      const rm = ln.match(/^(?:-\s*)?Master\s*對「([^」]+)」按了\s*(.+)$/);
      if (rm) {
        items.push({ targetText: rm[1].trim(), emoji: rm[2].trim(), rawLine: ln });
      } else {
        items.push({ targetText: ln.replace(/^-\s*/, ""), emoji: "✨", rawLine: ln });
      }
    }
    return { items, body: s.slice(m[0].length) };
  }

  function parseReplyQuote(raw) {
    const s = String(raw || "").replace(/\r\n/g, "\n");
    const m = s.match(/^\[(回覆|轉發自) ([^\n\]]+)\]\n((?:>[^\n]*(?:\n|$))+)\n*([\s\S]*)$/);
    if (!m) return null;
    const kind = m[1] === "轉發自" ? "forward" : "reply";
    const header = m[2].trim();
    const quoteText = m[3]
      .split("\n")
      .filter((ln) => ln.trim().startsWith(">"))
      .map((ln) => ln.replace(/^\s*>\s?/, ""))
      .join("\n")
      .trim();
    const body = (m[4] || "").trim();
    const snippet = quoteText.replace(/\s+/g, " ").trim();
    return { kind, header, quoteText, snippet, body };
  }

  function stripReplyHeader(raw) {
    let s = String(raw || "").replace(/\r\n/g, "\n");
    s = s.replace(INLINE_REACT_STRIP_RE, "").trim();
    const rp = parseReplyQuote(s);
    if (rp) s = rp.body;
    s = s.replace(INLINE_QUOTE_RE, " ").replace(INLINE_GUARD_RE, " [附件] ").trim();
    return s;
  }

  function summarizeUserTitleWithQuotes(raw) {
    let s = String(raw || "").replace(/\r\n/g, "\n");
    const rHead = parseReactionHeader(s);
    if (rHead) s = rHead.body.trim();
    const legacy = parseReplyQuote(s);
    if (legacy) {
      return (legacy.kind === "forward" ? "↪ " : "↩ ") + (legacy.body || legacy.snippet);
    }
    let hasFwd = false;
    let hasRep = false;
    let hasGuard = false;
    const stripped = s
      .replace(INLINE_QUOTE_RE, (_, tag) => {
        if (tag.includes("轉發")) hasFwd = true;
        else hasRep = true;
        return " ";
      })
      .replace(INLINE_GUARD_RE, () => {
        hasGuard = true;
        return " ";
      })
      .replace(/\s+/g, " ")
      .trim();
    if (hasFwd || hasRep) {
      const pfx = hasFwd && hasRep ? "↩↪ " : hasFwd ? "↪ " : "↩ ";
      return pfx + (stripped || "[引用回覆 / 轉發]");
    }
    if (hasGuard) {
      return "🛡️ " + (stripped || "[大檔／媒體防呆附件]");
    }
    if (!stripped && rHead && rHead.items.length) {
      return `${rHead.items[0].emoji} [表情反應]`;
    }
    return s;
  }

  function buildGuardCardEl(title, bodyText) {
    const card = document.createElement("div");
    card.className = "msg-guard-card";
    const lines = String(bodyText || "").split("\n").map((l) => l.trim()).filter(Boolean);
    let fileLine = "";
    let specLine = "";
    const rest = [];
    for (const ln of lines) {
      const clean = ln.replace(/^-\s*/, "");
      if (!fileLine && clean.startsWith("檔案：")) fileLine = clean.slice(3).trim();
      else if (!fileLine && clean.startsWith("原始影片：")) fileLine = clean.slice(5).trim();
      else if (!specLine && clean.startsWith("規格：")) specLine = clean.slice(3).trim();
      else rest.push(clean);
    }
    const head = document.createElement("div");
    head.className = "mgc-head";
    head.innerHTML = `<span>🛡️ ${escHtml(title)}</span><span class="mgc-toggle">詳情 ▾</span>`;
    const sum = document.createElement("div");
    sum.className = "mgc-summary";
    sum.innerHTML = (fileLine ? renderInlineSafe(fileLine) : "") + (specLine ? `<span>${escHtml(specLine)}</span>` : "");
    const det = document.createElement("div");
    det.className = "mgc-details";
    for (const r of rest) {
      const row = document.createElement("div");
      row.innerHTML = renderInlineSafe(r);
      det.appendChild(row);
    }
    head.onclick = () => {
      const exp = card.classList.toggle("is-expanded");
      head.querySelector(".mgc-toggle").textContent = exp ? "收起 ▴" : "詳情 ▾";
    };
    card.append(head, sum);
    if (rest.length) card.appendChild(det);
    else head.querySelector(".mgc-toggle").style.display = "none";
    return card;
  }

  function getCurrentSessionTitle() {
    const activeTitleEl = document.querySelector("#sessionList .sess-row.active .sess-title");
    if (activeTitleEl) {
      const clone = activeTitleEl.cloneNode(true);
      clone.querySelectorAll(".sess-running-pill").forEach((n) => n.remove());
      const t = (clone.textContent || "").replace(/\s+/g, " ").trim();
      if (t) return t;
    }
    const info = ($("sessInfo")?.textContent || "").trim();
    if (info) return info.slice(0, 32);
    const sid = window.state?.sessionId;
    return sid ? sid.slice(0, 8) : "原對話";
  }

  function extractCleanAuthorAndTime(wrap, role) {
    const tagTxt = (wrap.querySelector(".role-tag")?.textContent || "").trim();
    const tm = tagTxt.match(/\b(\d{2}:\d{2})\b/);
    const time = tm ? tm[1] : "";
    if (role === "user") return { author: "Master", time };
    let author = tagTxt
      .replace(/\s*·\s*\d{2}:\d{2}\b/g, "")
      .replace(/\s*·\s*0額度[\s\S]*$/g, "")
      .replace(/\s*\(0額度\)[\s\S]*$/g, "")
      .replace(/\s*·\s*⚡[\s\S]*$/g, "")
      .replace(/\s*·\s*🧠[\s\S]*$/g, "")
      .trim();
    if (!author) author = "AGY";
    return { author, time };
  }

  function extractQuoteFromMsg(wrap, record, maxLen = 600) {
    let selectedText = "";
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const r = sel.getRangeAt(0);
      if (wrap.contains(r.commonAncestorContainer)) {
        selectedText = sel.toString().trim();
      }
    }
    const baseBody = stripReplyHeader(record?.rawText || "").trim();
    let fullQuote = selectedText || baseBody || "[圖片 / 附件]";
    if (fullQuote.length > maxLen) {
      fullQuote = fullQuote.slice(0, maxLen).trimEnd() + "…";
    }
    const preview = fullQuote.replace(/\s+/g, " ").trim();
    return { fullQuote, preview, isSelection: Boolean(selectedText) };
  }

  function serializeQuoteChip(q) {
    const quotedLines = String(q.fullQuote || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((ln) => `> ${ln}`)
      .join("\n");
    const isFwd = q.kind === "forward";
    const openTag = isFwd ? `↪ 轉發自 ${q.headerTag}` : `↩ 回覆 ${q.headerTag}`;
    const closeTag = isFwd ? "/↪" : "/↩";
    return `[${openTag}]\n${quotedLines}\n[${closeTag}]`;
  }

  function flashJumpMessage(el) {
    if (!el) return;
    if (typeof window.setChatAutoFollow === "function") window.setChatAutoFollow(false);
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("msg-jump-flash");
    void el.offsetWidth;
    el.classList.add("msg-jump-flash");
    setTimeout(() => el.classList.remove("msg-jump-flash"), 1150);
  }

  function findReplySourceEl(fromMsgEl, replyInfo) {
    if (fromMsgEl?._replyTargetEl && document.body.contains(fromMsgEl._replyTargetEl)) {
      return fromMsgEl._replyTargetEl;
    }
    const chatEl = $("chat");
    if (!chatEl || !replyInfo) return null;
    const wantTime = (replyInfo.header.match(/\b(\d{2}:\d{2})\b/) || [])[1] || "";
    const wantMaster = /^Master\b/i.test(replyInfo.header);
    const needle = (replyInfo.snippet || "").replace(/…$/, "").trim().slice(0, 36);
    const msgs = Array.from(chatEl.querySelectorAll(".msg"));
    const endIdx = fromMsgEl ? msgs.indexOf(fromMsgEl) : msgs.length;
    const limit = endIdx >= 0 ? endIdx : msgs.length;
    let best = null;
    let bestScore = 0;
    for (let i = limit - 1; i >= 0; i--) {
      const m = msgs[i];
      const isUser = m.classList.contains("user");
      const raw = stripReplyHeader((m._record && m._record.rawText) || (m.querySelector(".msg-body")?.textContent || ""));
      const flat = raw.replace(/\s+/g, " ").trim();
      const tagTxt = m.querySelector(".role-tag")?.textContent || "";
      let score = 0;
      if (needle && flat.includes(needle)) score += 6;
      else if (needle && needle.length >= 12 && flat.includes(needle.slice(0, 14))) score += 3;
      if (wantMaster === isUser) score += 2;
      if (wantTime && tagTxt.includes(wantTime)) score += 2;
      if (score > bestScore && score >= 4) {
        bestScore = score;
        best = m;
        if (score >= 10) break;
      }
    }
    return best;
  }

  function buildQuoteCardEl(wrap, kind, header, quoteText) {
    const isFwd = kind === "forward";
    const snippet = quoteText.replace(/\s+/g, " ").trim();
    const snip = snippet.length > 140 ? snippet.slice(0, 140) + "…" : snippet;
    const card = document.createElement("div");
    card.className = "msg-reply-ref" + (isFwd ? " is-forward" : "");
    card.title = isFwd
      ? "點擊展開／收合完整轉發內容"
      : `點擊跳回原訊息：\n${quoteText}`;
    card.innerHTML =
      `<div class="mrr-row">` +
      `<span class="mrr-icon">${isFwd ? "↪" : "↩"}</span>` +
      `<span class="mrr-author">${isFwd ? "轉發自 " : "回覆 "}${escHtml(header)}</span>` +
      `<span class="mrr-snippet">${escHtml(snip)}</span>` +
      `</div>` +
      `<div class="mrr-full">${escHtml(quoteText)}</div>`;
    card.onclick = () => {
      if (isFwd) {
        card.classList.toggle("is-expanded");
      } else {
        const target = findReplySourceEl(wrap, { header, snippet });
        if (target) flashJumpMessage(target);
        else card.classList.toggle("is-expanded");
      }
    };
    return card;
  }

  function syncReplyTargetHighlights() {
    const activeEls = new Set();
    const qMap = window.richQuotesMap;
    if (qMap && typeof qMap.values === "function") {
      for (const q of qMap.values()) {
        if (q.targetEl && document.body.contains(q.targetEl)) activeEls.add(q.targetEl);
      }
    }
    document.querySelectorAll("#chat .msg.msg-reply-target").forEach((el) => {
      if (!activeEls.has(el)) el.classList.remove("msg-reply-target");
    });
    for (const el of activeEls) el.classList.add("msg-reply-target");
  }

  function clearReplyTarget() {
    document.querySelectorAll("#chat .msg.msg-reply-target").forEach((el) => el.classList.remove("msg-reply-target"));
  }

  function setReplyTarget(wrap, role, record) {
    if (!wrap) return;
    const { fullQuote, preview, isSelection } = extractQuoteFromMsg(wrap, record, 600);
    const { author, time } = extractCleanAuthorAndTime(wrap, role);
    const headerTag = (time ? `${author} · ${time}` : author) + (isSelection ? "（節錄）" : "");
    const id = typeof window.allocAttachSeq === "function" ? window.allocAttachSeq() : Date.now();
    const item = {
      id,
      kind: "reply",
      targetEl: wrap,
      author,
      time,
      headerTag,
      fullQuote,
      preview,
      isSelection,
    };
    if (window.richQuotesMap) window.richQuotesMap.set(id, item);
    if (typeof window.insertRichQuoteChip === "function") window.insertRichQuoteChip(item);
    syncReplyTargetHighlights();
  }

  function insertForwardChipPayload(payload) {
    const id = typeof window.allocAttachSeq === "function" ? window.allocAttachSeq() : Date.now();
    const item = {
      id,
      kind: "forward",
      targetEl: null,
      ...payload,
    };
    if (window.richQuotesMap) window.richQuotesMap.set(id, item);
    if (typeof window.insertRichQuoteChip === "function") window.insertRichQuoteChip(item);
  }

  function closeForwardModal() {
    $("forwardModal")?.classList.remove("show");
    _fwdDraftPayload = null;
    _fwdSinglePayload = null;
    _fwdPairPayload = null;
  }

  function updateForwardPreview(payload) {
    if (!payload) return;
    _fwdDraftPayload = { ...payload };
    const pvBox = $("fwdPreviewBox");
    if (!pvBox) return;
    pvBox.innerHTML =
      `<div class="fwd-pv-head">↪ 來源：<strong>${escHtml(payload.headerTag || "")}</strong> · ${(payload.fullQuote || "").length} 字</div>` +
      `<div class="fwd-pv-body">${escHtml((payload.preview || "").length > 260 ? payload.preview.slice(0, 260) + "…" : (payload.preview || ""))}</div>`;
  }

  function renderForwardRoomList(filterText = "") {
    const box = $("fwdRoomList");
    if (!box) return;
    const appState = window.state || {};
    const q = String(filterText || "").trim().toLowerCase();
    const filtered = _fwdAllRooms.filter((r) => {
      if (!q) return true;
      return (r.title || "").toLowerCase().includes(q)
        || (r.section || "").toLowerCase().includes(q)
        || (r.meta || "").toLowerCase().includes(q);
    });
    if (!filtered.length) {
      box.innerHTML = `<div class="fwd-empty">找不到符合的對話房間</div>`;
      return;
    }
    let html = "";
    let lastSec = "";
    for (const r of filtered) {
      if (r.section !== lastSec) {
        lastSec = r.section;
        html += `<div class="fwd-sec-hdr">${escHtml(r.section)}</div>`;
      }
      const isCur = r.isChatroom ? (window.ChatroomsUI?.isOpen?.() && r.sessionId === appState._activeChatroomId) : (r.sessionId === appState.sessionId && !window.ChatroomsUI?.isOpen?.());
      const isBusy = r.isChatroom ? Boolean(r.busy) : appState.busySessions?.has(r.sessionId);
      html += `
        <button type="button" class="fwd-room-item${isCur ? " is-current" : ""}" data-sid="${escHtml(r.sessionId)}" data-is-cr="${r.isChatroom ? "1" : "0"}">
          <div class="fwd-room-main">
            <div class="fwd-room-title">${escHtml(r.title)}${isCur ? ' <span class="fwd-cur-tag">目前對話</span>' : ""}${isBusy ? ' <span class="fwd-busy-tag">⚡ 執行中</span>' : ""}</div>
            ${r.meta ? `<div class="fwd-room-meta">${escHtml(r.meta)}</div>` : ""}
          </div>
          <span class="fwd-room-go">切過去並嵌入 →</span>
        </button>`;
    }
    box.innerHTML = html;
  }

  async function openForwardModalWithPayload(payload, pairOpts = null) {
    const modal = $("forwardModal");
    if (!modal || !payload) return;
    const toggleWrap = $("fwdPairToggleWrap");
    const pairCheck = $("fwdPairCheck");
    if (pairOpts && pairOpts.pairPayload) {
      _fwdSinglePayload = { ...payload };
      _fwdPairPayload = { ...pairOpts.pairPayload };
      const defaultPair = Boolean(pairOpts.defaultPair);
      if (toggleWrap) toggleWrap.style.display = "flex";
      if (pairCheck) pairCheck.checked = defaultPair;
      updateForwardPreview(defaultPair ? _fwdPairPayload : _fwdSinglePayload);
    } else {
      _fwdSinglePayload = { ...payload };
      _fwdPairPayload = null;
      if (toggleWrap) toggleWrap.style.display = "none";
      updateForwardPreview(_fwdSinglePayload);
    }
    const stayBtn = $("fwdStayHereBtn");
    if (stayBtn) stayBtn.style.display = window.ChatroomsUI?.isOpen?.() ? "none" : "";
    const searchEl = $("fwdSearchInput");
    if (searchEl) searchEl.value = "";
    const listBox = $("fwdRoomList");
    if (listBox) listBox.innerHTML = `<div class="fwd-empty">載入對話清單中…</div>`;
    modal.classList.add("show");
    setTimeout(() => searchEl?.focus(), 30);

    try {
      if (typeof window.api !== "function") throw new Error("window.api 尚未就緒");
      const cwd = ($("cwdInput")?.value || "").trim();
      const data = await window.api(`/api/sessions/tree?cwd=${encodeURIComponent(cwd)}&archived=0`);
      const rooms = [];
      const seen = new Set();
      const pushRoom = (section, sessionId, title, meta = "", extra = {}) => {
        const key = (extra.isChatroom ? "cr:" : "s:") + sessionId;
        if (!sessionId || seen.has(key)) return;
        seen.add(key);
        rooms.push({ section, sessionId, title: title || sessionId.slice(0, 8), meta, ...extra });
      };
      const crAll = data.chatrooms?.all || [];
      for (const cr of crAll) {
        const sec = cr.kind === "dm" ? "💌 成員私訊" : "🏠 助手空間（客廳 / 群組）";
        pushRoom(sec, cr.id, `${cr.emoji || "💬"} ${cr.name}`, cr.kind === "dm" ? "1對1 私訊" : `${cr.members?.length || 0} 位成員`, { isChatroom: true, busy: cr.busy });
      }
      for (const s of data.pinned || []) {
        pushRoom("📌 置頂對話", s.sessionId, s.title, s.model || "");
      }
      for (const lr of data.localRooms || []) {
        pushRoom("🏠 本地模型 (0額度)", lr.sessionId, lr.title, lr.model || "Strata");
      }
      for (const cr of data.catRooms || []) {
        if (cr.sessionId) pushRoom("🐱 每日工作筆記小屋", cr.sessionId, cr.roomTitle || cr.name, cr.name || "");
      }
      for (const s of data.sessions || []) {
        pushRoom("💬 其他對話", s.sessionId, s.title, s.model || "");
      }
      _fwdAllRooms = rooms;
      renderForwardRoomList("");
    } catch (err) {
      if (listBox) listBox.innerHTML = `<div class="fwd-empty">讀取對話清單失敗：${escHtml(err.message)}</div>`;
    }
  }

  function findPairedTurnMsg(wrap, role) {
    if (!wrap) return null;
    if (role === "ai") {
      let cur = wrap.previousElementSibling;
      while (cur) {
        if (cur.classList?.contains("msg")) {
          return cur.classList.contains("user") ? cur : null;
        }
        cur = cur.previousElementSibling;
      }
    } else if (role === "user") {
      let cur = wrap.nextElementSibling;
      while (cur) {
        if (cur.classList?.contains("msg")) {
          return cur.classList.contains("ai") ? cur : null;
        }
        cur = cur.nextElementSibling;
      }
    }
    return null;
  }

  async function openForwardModal(wrap, role, record) {
    const appState = window.state || {};
    const { fullQuote, preview, isSelection } = extractQuoteFromMsg(wrap, record, 4000);
    const { author, time } = extractCleanAuthorAndTime(wrap, role);
    const sourceRoomTitle = getCurrentSessionTitle();
    const cleanRoom = sourceRoomTitle.length > 26 ? sourceRoomTitle.slice(0, 26) + "…" : sourceRoomTitle;
    const parts = [cleanRoom, author];
    if (time) parts.push(time);
    const headerTag = parts.join(" · ") + (isSelection ? "（節錄）" : "");
    const singlePayload = {
      sourceSessionId: appState.sessionId || "",
      sourceRoomTitle,
      role,
      author,
      time,
      headerTag,
      fullQuote,
      preview,
      isSelection,
    };

    let pairPayload = null;
    const pairedEl = findPairedTurnMsg(wrap, role);
    if (pairedEl && pairedEl._record) {
      const userEl = role === "user" ? wrap : pairedEl;
      const aiEl = role === "ai" ? wrap : pairedEl;
      const uBody = stripReplyHeader(userEl._record.rawText || "").trim() || "[圖片 / 附件]";
      const aBody = stripReplyHeader(aiEl._record.rawText || "").trim() || "[圖片 / 附件]";
      const uClean = uBody.length > 2400 ? uBody.slice(0, 2400).trimEnd() + "…" : uBody;
      const aClean = aBody.length > 3600 ? aBody.slice(0, 3600).trimEnd() + "…" : aBody;
      const aiMeta = extractCleanAuthorAndTime(aiEl, "ai");
      const pairTime = aiMeta.time || time;
      const pairParts = [cleanRoom, `Master & ${aiMeta.author}`];
      if (pairTime) pairParts.push(pairTime);
      const pairFull = `[Master]\n${uClean}\n\n[${aiMeta.author}]\n${aClean}`;
      const stripMdInline = (s) => s
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[*_`~#>]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const uOne = stripMdInline(uClean).slice(0, 60);
      const aOne = stripMdInline(aClean).slice(0, 120);
      pairPayload = {
        sourceSessionId: appState.sessionId || "",
        sourceRoomTitle,
        role: "pair",
        author: `Master & ${aiMeta.author}`,
        time: pairTime,
        headerTag: pairParts.join(" · "),
        fullQuote: pairFull,
        preview: `Master：${uOne} ｜ ${aiMeta.author}：${aOne}`,
        isSelection: false,
      };
    }
    return openForwardModalWithPayload(singlePayload, pairPayload ? { pairPayload, defaultPair: !isSelection } : null);
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    $("fwdPairCheck")?.addEventListener("change", () => {
      if (!_fwdSinglePayload) return;
      const usePair = Boolean($("fwdPairCheck")?.checked && _fwdPairPayload);
      updateForwardPreview(usePair ? _fwdPairPayload : _fwdSinglePayload);
    });

    $("fwdCloseBtn")?.addEventListener("click", closeForwardModal);
    $("forwardModal")?.addEventListener("click", (e) => {
      if (e.target === $("forwardModal")) closeForwardModal();
    });
    $("fwdStayHereBtn")?.addEventListener("click", () => {
      if (!_fwdDraftPayload) return;
      const payload = { ..._fwdDraftPayload };
      closeForwardModal();
      insertForwardChipPayload(payload);
    });
    $("fwdSearchInput")?.addEventListener("input", (e) => renderForwardRoomList(e.target.value));
    $("fwdRoomList")?.addEventListener("click", async (e) => {
      const btn = e.target?.closest?.("button.fwd-room-item[data-sid]");
      if (!btn || !_fwdDraftPayload) return;
      const targetSid = btn.dataset.sid;
      const isCr = btn.dataset.isCr === "1";
      const payload = { ..._fwdDraftPayload };
      closeForwardModal();
      if (isCr && window.ChatroomsUI?.receiveForward) {
        await window.ChatroomsUI.receiveForward(targetSid, payload);
        return;
      }
      if (window.ChatroomsUI?.closeRoomView) window.ChatroomsUI.closeRoomView();
      if (window.V05?.switchView) window.V05.switchView("chat");
      if (targetSid && targetSid !== window.state?.sessionId && typeof window.attachSession === "function") {
        await window.attachSession(targetSid, { keepPendingForward: true }).catch((err) => {
          if (typeof window.log === "function") window.log("[forward] " + err.message);
        });
      }
      insertForwardChipPayload(payload);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && $("forwardModal")?.classList.contains("show")) {
        e.preventDefault();
        closeForwardModal();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose constants + top-level API for zero-diff callers in index.html + structured namespace
  window.INLINE_QUOTE_RE = INLINE_QUOTE_RE;
  window.INLINE_GUARD_RE = INLINE_GUARD_RE;
  window.INLINE_REACT_BLOCK_RE = INLINE_REACT_BLOCK_RE;
  window.INLINE_REACT_STRIP_RE = INLINE_REACT_STRIP_RE;
  window.QUICK_REACT_EMOJIS = QUICK_REACT_EMOJIS;
  window.MSG_REACTIONS_LS_KEY = MSG_REACTIONS_LS_KEY;

  window.parseReactionHeader = parseReactionHeader;
  window.parseReplyQuote = parseReplyQuote;
  window.stripReplyHeader = stripReplyHeader;
  window.summarizeUserTitleWithQuotes = summarizeUserTitleWithQuotes;
  window.buildGuardCardEl = buildGuardCardEl;
  window.getCurrentSessionTitle = getCurrentSessionTitle;
  window.extractCleanAuthorAndTime = extractCleanAuthorAndTime;
  window.extractQuoteFromMsg = extractQuoteFromMsg;
  window.serializeQuoteChip = serializeQuoteChip;
  window.flashJumpMessage = flashJumpMessage;
  window.findReplySourceEl = findReplySourceEl;
  window.buildQuoteCardEl = buildQuoteCardEl;
  window.syncReplyTargetHighlights = syncReplyTargetHighlights;
  window.clearReplyTarget = clearReplyTarget;
  window.setReplyTarget = setReplyTarget;
  window.insertForwardChipPayload = insertForwardChipPayload;
  window.closeForwardModal = closeForwardModal;
  window.updateForwardPreview = updateForwardPreview;
  window.renderForwardRoomList = renderForwardRoomList;
  window.openForwardModalWithPayload = openForwardModalWithPayload;
  window.findPairedTurnMsg = findPairedTurnMsg;
  window.openForwardModal = openForwardModal;

  window.ReplyForwardUI = {
    bindUi,
    INLINE_QUOTE_RE,
    INLINE_GUARD_RE,
    INLINE_REACT_BLOCK_RE,
    INLINE_REACT_STRIP_RE,
    QUICK_REACT_EMOJIS,
    MSG_REACTIONS_LS_KEY,
    parseReactionHeader,
    parseReplyQuote,
    stripReplyHeader,
    summarizeUserTitleWithQuotes,
    buildGuardCardEl,
    getCurrentSessionTitle,
    extractCleanAuthorAndTime,
    extractQuoteFromMsg,
    serializeQuoteChip,
    flashJumpMessage,
    findReplySourceEl,
    buildQuoteCardEl,
    syncReplyTargetHighlights,
    clearReplyTarget,
    setReplyTarget,
    insertForwardChipPayload,
    closeForwardModal,
    updateForwardPreview,
    renderForwardRoomList,
    openForwardModalWithPayload,
    findPairedTurnMsg,
    openForwardModal,
  };
})();
