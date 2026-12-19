/* ============================================================================
 * AGY WebUI — Multi-Quote Inline Dual-Cell Annotation Boxes (Scheme B)
 *           + Cross-Zone Selection Toolbar + 0-Quota Strata Inline Explain
 *           + Active-Note Emoji Routing + Card Reordering & Caret Anchoring
 * ============================================================================ */
(() => {
  "use strict";

  const EXPLAIN_SIZE_LS = "agy_strata_explain_size_v1";
  const annotationsMap = new Map(); // id -> { id, source, fullQuote, preview, note, targetEl, isThinking }
  let nextAnnotSeq = 1;
  let selBarEl = null;
  let explainPopEl = null;
  let pendingSel = null; // { text, source, targetEl, isThinking, rect }
  let selTimer = null;
  let explainAbortSeq = 0;
  let explainInteracting = false;

  // Active annotation input tracking (for Emoji picker routing) & reorder/delete state
  let lastFocusedNoteEl = null;
  let draggingCardEl = null;
  let armedDeleteCardEl = null;
  let richInputBound = false;

  function $id(id) {
    return document.getElementById(id);
  }

  const escHtml = window.AgyCommon.escHtml;

  function ensureOrderStyles() {
    if (document.getElementById("qaOrderStylePatch")) return;
    const style = document.createElement("style");
    style.id = "qaOrderStylePatch";
    style.textContent = `
      .qa-card {
        margin: 4px 6px 5px 0;
        position: relative;
        transition: border-color 0.14s, box-shadow 0.14s, opacity 0.14s;
      }
      .qa-card.is-wide {
        margin: 5px 0;
      }
      .qa-card-head {
        cursor: grab;
        user-select: none;
        touch-action: none;
      }
      .qa-card-head:active {
        cursor: grabbing;
      }
      .qa-card.is-dragging {
        opacity: 0.32 !important;
        border-style: dashed !important;
        border-color: rgba(167, 139, 250, 0.78) !important;
        background: rgba(167, 139, 250, 0.08) !important;
        cursor: grabbing;
      }
      .qa-drag-ghost {
        position: fixed;
        z-index: 9999;
        pointer-events: none;
        opacity: 0.92;
        transform: scale(1.015);
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1.5px rgba(167, 139, 250, 0.85) !important;
        border-radius: 10px;
        transition: none !important;
        margin: 0 !important;
      }
      body.qa-is-pointer-dragging,
      body.qa-is-pointer-dragging * {
        cursor: grabbing !important;
        user-select: none !important;
      }
      .qa-card.qa-drop-before {
        box-shadow: 0 -2px 0 0 #a78bfa;
      }
      .qa-card.qa-drop-after {
        box-shadow: 0 2px 0 0 #a78bfa;
      }
      .qa-card.qa-del-armed {
        border-color: rgba(248, 81, 73, 0.85) !important;
        box-shadow: 0 0 0 2px rgba(248, 81, 73, 0.28);
      }
      .qa-head-actions {
        display: inline-flex;
        align-items: center;
        gap: 1px;
        margin-left: auto;
        flex-shrink: 0;
      }
      .qa-move-btn {
        border: none;
        background: transparent;
        color: #94a3b8;
        font-size: 10px;
        line-height: 1;
        cursor: pointer;
        padding: 2px 4px;
        border-radius: 4px;
        flex-shrink: 0;
      }
      .qa-move-btn:hover:not(:disabled) {
        background: rgba(167, 139, 250, 0.2);
        color: #e2e8f0;
      }
      .qa-move-btn:disabled {
        opacity: 0.28;
        cursor: default;
      }
      .qa-head-actions .qa-del {
        margin-left: 1px;
      }
    `;
    document.head.appendChild(style);
  }

  function clearArmedDelete() {
    if (armedDeleteCardEl) {
      armedDeleteCardEl.classList.remove("qa-del-armed");
      armedDeleteCardEl = null;
    }
  }

  function isLocalStrataOnline() {
    if (window.state?.localProvider?.online === true && window.state?.localProvider?.enabled !== false) {
      return true;
    }
    const dot = document.querySelector("#localProviderCard .local-dot.on, .local-group-hdr .local-dot.on");
    return Boolean(dot);
  }

  function isTextSafeForDelimiter(str) {
    // Prevent accidental premature closing or separator collision
    return String(str || "")
      .replace(/\r\n/g, "\n")
      .replace(/\[\/↩\]/g, "[\u200B/↩]")
      .replace(/(^|\n)---(?=\n|$)/g, "$1-\u200B--");
  }

  function serializeAnnotationItem(item) {
    if (!item) return "";
    const src = String(item.source || "引述").replace(/[\r\n\]]+/g, " ").trim() || "引述";
    const safeQuote = isTextSafeForDelimiter(item.fullQuote || "").trim();
    const quotedLines = safeQuote
      .split("\n")
      .map((ln) => `> ${ln}`)
      .join("\n");
    const safeNote = isTextSafeForDelimiter(item.note || "").trim();
    if (safeNote) {
      return `[↩ 批註｜${src}]\n${quotedLines}\n---\n${safeNote}\n[/↩]`;
    }
    // Empty note gracefully degrades to pure quote (Scheme A behavior)
    return `[↩ 引述｜${src}]\n${quotedLines}\n[/↩]`;
  }

  function serializeById(id) {
    const item = annotationsMap.get(Number(id || 0));
    return item ? serializeAnnotationItem(item) : "";
  }

  function unescapeDelimiterGuards(str) {
    return String(str || "")
      .replace(/\[\u200B\/↩\]/g, "[/↩]")
      .replace(/(^|\n)-\u200B--(?=\n|$)/g, "$1---");
  }

  function parseAnnotationBlock(rawKind, rawHeader, rawBody) {
    const kind = rawKind.includes("批註") ? "annotate" : "cite";
    const header = String(rawHeader || "").trim();
    const body = String(rawBody || "").replace(/\r\n/g, "\n");
    if (kind === "annotate") {
      const sepMatch = body.match(/\n---\n/);
      if (sepMatch) {
        const idx = sepMatch.index;
        const quotePart = body.slice(0, idx);
        const notePart = body.slice(idx + sepMatch[0].length);
        const quoteText = unescapeDelimiterGuards(
          quotePart
            .split("\n")
            .map((ln) => ln.replace(/^\s*>\s?/, ""))
            .join("\n")
            .trim()
        );
        const noteText = unescapeDelimiterGuards(notePart.trim());
        return { kind: "annotate", header, quoteText, noteText };
      }
    }
    const quoteText = unescapeDelimiterGuards(
      body
        .split("\n")
        .map((ln) => ln.replace(/^\s*>\s?/, ""))
        .join("\n")
        .trim()
    );
    return { kind: "cite", header, quoteText, noteText: "" };
  }

  function buildHistoryAnnotCardEl(wrap, rawKind, rawHeader, rawBody) {
    const parsed = parseAnnotationBlock(rawKind, rawHeader, rawBody);
    const snippet = parsed.quoteText.replace(/\s+/g, " ").trim();
    const snip = snippet.length > 130 ? snippet.slice(0, 130) + "…" : snippet;

    const card = document.createElement("div");
    card.className = "msg-annot-card" + (parsed.noteText ? " has-note" : " is-cite-only");

    const top = document.createElement("div");
    top.className = "mac-quote-row";
    top.title = `點擊跳回原訊息或展開全文：\n${parsed.quoteText}`;
    top.innerHTML =
      `<span class="mac-icon">↩</span>` +
      `<span class="mac-src">引述 ${escHtml(parsed.header)}：</span>` +
      `<span class="mac-snip">${escHtml(snip)}</span>`;

    const fullEl = document.createElement("div");
    fullEl.className = "mac-quote-full";
    fullEl.textContent = parsed.quoteText;

    top.addEventListener("click", (e) => {
      e.stopPropagation();
      const target =
        typeof window.findReplySourceEl === "function"
          ? window.findReplySourceEl(wrap, { header: parsed.header, snippet })
          : null;
      if (target && typeof window.flashJumpMessage === "function") {
        window.flashJumpMessage(target);
      } else {
        card.classList.toggle("is-expanded");
      }
    });

    card.append(top, fullEl);

    if (parsed.noteText) {
      const noteRow = document.createElement("div");
      noteRow.className = "mac-note-row";
      const noteHtml =
        typeof window.renderMarkdown === "function"
          ? window.renderMarkdown(parsed.noteText)
          : escHtml(parsed.noteText).replace(/\n/g, "<br>");
      noteRow.innerHTML = `<span class="mac-arrow">→</span><div class="mac-note-body">${noteHtml}</div>`;
      card.appendChild(noteRow);
    }

    return card;
  }

  function compactSourceLabel(src) {
    const s = String(src || "引述").trim();
    const cleaned = s.replace(/^AGY\s*·\s*/i, "").trim();
    return cleaned.length > 22 ? cleaned.slice(0, 22) + "…" : (cleaned || s);
  }

  function autoResizeTextarea(ta) {
    if (!ta) return;
    ta.style.height = "auto";
    const h = Math.min(120, Math.max(22, ta.scrollHeight));
    ta.style.height = `${h}px`;
  }

  function syncCardAdaptiveWidth(card, item, ta) {
    if (!card || !item) return;
    const noteLen = (ta?.value || "").length;
    const hasNewline = (ta?.value || "").includes("\n");
    const quoteLen = (item.preview || "").length;
    const shouldWide = quoteLen > 34 || noteLen > 24 || hasNewline || card.classList.contains("is-expanded");
    card.classList.toggle("is-wide", shouldWide);
  }

  /* ============================================================================
   * Editable Anchor, Reordering & Caret Helpers inside #input
   * ============================================================================ */
  function isMeaningfulContentNode(node) {
    if (!node) return false;
    if (node.nodeType === Node.TEXT_NODE) {
      return String(node.nodeValue || "").replace(/\u200B/g, "").trim().length > 0;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.classList?.contains("qa-card")) return true;
      if (node.classList?.contains("rich-quote-chip")) return true;
      if (node.classList?.contains("rich-img-chip")) return true;
      if (node.classList?.contains("rich-file-chip")) return true;
      if (node.classList?.contains("rich-video-chip")) return true;
      if (node.tagName === "BR") return false;
      if (node.querySelector?.(".qa-card, .rich-quote-chip, .rich-img-chip, .rich-file-chip, .rich-video-chip")) {
        return true;
      }
      return String(node.textContent || "").replace(/\u200B/g, "").trim().length > 0;
    }
    return false;
  }

  function ensureCardEditableAnchors(ed) {
    const root = ed || $id("input");
    if (!root) return;
    const cards = Array.from(root.querySelectorAll(".qa-card"));
    for (const card of cards) {
      const parent = card.parentNode;
      if (!parent) continue;
      if (!card.previousSibling || card.previousSibling.nodeType !== Node.TEXT_NODE) {
        parent.insertBefore(document.createTextNode("\u200B"), card);
      }
      if (!card.nextSibling || card.nextSibling.nodeType !== Node.TEXT_NODE) {
        parent.insertBefore(document.createTextNode("\u200B"), card.nextSibling);
      }
    }
  }

  function cleanupEmptyWrapper(wrapper, ed) {
    if (!wrapper || wrapper === ed || !ed.contains(wrapper)) return;
    const hasSpecial = Boolean(
      wrapper.querySelector?.(".qa-card, .rich-quote-chip, .rich-img-chip, .rich-file-chip, .rich-video-chip")
    );
    const hasText = String(wrapper.textContent || "").replace(/\u200B/g, "").trim().length > 0;
    if (!hasSpecial && !hasText) {
      wrapper.remove();
    }
  }

  function findMovableNeighbor(card, dir) {
    const ed = $id("input");
    if (!ed || !card || !ed.contains(card)) return null;
    const parent = card.parentNode;
    if (!parent) return null;

    // Step 1: Search siblings within the same parent
    let cur = dir < 0 ? card.previousSibling : card.nextSibling;
    while (cur) {
      if (isMeaningfulContentNode(cur)) {
        return { target: cur, mode: dir < 0 ? "before" : "after" };
      }
      cur = dir < 0 ? cur.previousSibling : cur.nextSibling;
    }

    // Step 2: If card is wrapped inside a block (e.g. <div> created by Enter), climb to #input
    if (parent !== ed && parent.parentNode === ed) {
      // If wrapper also contains text, moving card out of wrapper before/after it is valid
      const wrapperHasOther = Array.from(parent.childNodes).some((ch) => ch !== card && isMeaningfulContentNode(ch));
      if (wrapperHasOther) {
        return { target: parent, mode: dir < 0 ? "before" : "after" };
      }
      let outerCur = dir < 0 ? parent.previousSibling : parent.nextSibling;
      while (outerCur) {
        if (isMeaningfulContentNode(outerCur)) {
          return { target: outerCur, mode: dir < 0 ? "before" : "after" };
        }
        outerCur = dir < 0 ? outerCur.previousSibling : outerCur.nextSibling;
      }
    }
    return null;
  }

  function moveCard(card, dir) {
    const ed = $id("input");
    if (!ed || !card) return false;
    const neighbor = findMovableNeighbor(card, dir);
    if (!neighbor || !neighbor.target?.parentNode) return false;

    const oldParent = card.parentNode;
    const targetParent = neighbor.target.parentNode;
    if (neighbor.mode === "before") {
      targetParent.insertBefore(card, neighbor.target);
    } else {
      targetParent.insertBefore(card, neighbor.target.nextSibling);
    }

    cleanupEmptyWrapper(oldParent, ed);
    ensureCardEditableAnchors(ed);
    renumberCards();
    if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    return true;
  }

  function moveCardRelativeToCard(srcCard, dstCard, placeBefore) {
    const ed = $id("input");
    if (!ed || !srcCard || !dstCard || srcCard === dstCard) return false;
    if (!ed.contains(srcCard) || !ed.contains(dstCard)) return false;

    const oldParent = srcCard.parentNode;
    const dstParent = dstCard.parentNode;
    if (!dstParent) return false;
    if (placeBefore) {
      dstParent.insertBefore(srcCard, dstCard);
    } else {
      dstParent.insertBefore(srcCard, dstCard.nextSibling);
    }

    cleanupEmptyWrapper(oldParent, ed);
    ensureCardEditableAnchors(ed);
    renumberCards();
    if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    return true;
  }

  function placeCaretAroundCard(card, position = "after") {
    const ed = $id("input");
    if (!ed || !card || !ed.contains(card)) return;
    ensureCardEditableAnchors(ed);
    const tn = position === "before" ? card.previousSibling : card.nextSibling;
    if (!tn || tn.nodeType !== Node.TEXT_NODE) return;

    lastFocusedNoteEl = null;
    clearArmedDelete();
    ed.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    const offset = position === "before" ? tn.nodeValue.length : (tn.nodeValue === "\u200B" ? 1 : 0);
    range.setStart(tn, offset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    // Sync index.html's _lastRichRange via mouseup/keyup or saveRichCaret if exposed
    if (typeof window.saveRichCaret === "function") window.saveRichCaret();
  }

  function syncCardMoveButtons() {
    const ed = $id("input");
    if (!ed) return;
    const cards = Array.from(ed.querySelectorAll(".qa-card"));
    cards.forEach((card) => {
      const upBtn = card.querySelector(".qa-move-up");
      const downBtn = card.querySelector(".qa-move-down");
      if (!upBtn || !downBtn) return;
      const canUp = Boolean(findMovableNeighbor(card, -1));
      const canDown = Boolean(findMovableNeighbor(card, 1));
      const showBtns = canUp || canDown;
      upBtn.style.display = showBtns ? "" : "none";
      downBtn.style.display = showBtns ? "" : "none";
      upBtn.disabled = !canUp;
      downBtn.disabled = !canDown;
    });
  }

  function renumberCards() {
    const ed = $id("input");
    if (!ed) return;
    const cards = Array.from(ed.querySelectorAll(".qa-card"));
    cards.forEach((card, idx) => {
      const id = Number(card.dataset.qaId || 0);
      const item = annotationsMap.get(id);
      const lbl = card.querySelector(".qa-badge-title");
      if (lbl && item) {
        lbl.textContent = `${idx + 1}·${compactSourceLabel(item.source)}`;
      }
    });
    syncCardMoveButtons();
  }

  function pruneDetached() {
    const ed = $id("input");
    if (!ed) return;
    const liveIds = new Set(
      Array.from(ed.querySelectorAll(".qa-card")).map((n) => Number(n.dataset.qaId || 0))
    );
    let changed = false;
    for (const id of Array.from(annotationsMap.keys())) {
      if (!liveIds.has(id)) {
        annotationsMap.delete(id);
        changed = true;
      }
    }
    if (lastFocusedNoteEl && !ed.contains(lastFocusedNoteEl)) {
      lastFocusedNoteEl = null;
    }
    if (armedDeleteCardEl && !ed.contains(armedDeleteCardEl)) {
      armedDeleteCardEl = null;
    }
    if (changed) {
      renumberCards();
      syncTargetHighlights();
    }
  }

  function syncTargetHighlights() {
    const active = new Set();
    for (const item of annotationsMap.values()) {
      if (item.targetEl && document.body.contains(item.targetEl)) {
        active.add(item.targetEl);
      }
    }
    document.querySelectorAll("#chat .msg.msg-annot-target").forEach((el) => {
      if (!active.has(el)) el.classList.remove("msg-annot-target");
    });
    for (const el of active) el.classList.add("msg-annot-target");
  }

  function focusOuterEnd() {
    const ed = $id("input");
    if (!ed) return;
    lastFocusedNoteEl = null;
    clearArmedDelete();
    ed.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function removeCardByEl(card, focusEd = true) {
    const ed = $id("input");
    if (!card) return;
    const id = Number(card.dataset.qaId || 0);
    const ta = card.querySelector(".qa-note-input");
    if (ta && lastFocusedNoteEl === ta) lastFocusedNoteEl = null;
    if (armedDeleteCardEl === card) clearArmedDelete();
    annotationsMap.delete(id);
    const parent = card.parentNode;
    card.remove();
    if (ed) {
      cleanupEmptyWrapper(parent, ed);
      // Clean leftover lone zero-width spacers when editor becomes completely empty
      const hasAnyEl = ed.querySelector(".qa-card, .rich-quote-chip, .rich-img-chip, .rich-file-chip, .rich-video-chip");
      if (!hasAnyEl && (ed.textContent || "").replace(/\u200B/g, "").trim() === "") {
        ed.innerHTML = "";
      }
    }
    renumberCards();
    syncTargetHighlights();
    if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    if (focusEd && ed) ed.focus();
  }

  /* ============================================================================
   * Active Annotation Note Input Routing (for Emoji Picker & Text Insertion)
   * ============================================================================ */
  function getActiveNoteInput() {
    const ed = $id("input");
    if (!ed) return null;
    const ae = document.activeElement;
    if (ae && ae.classList?.contains("qa-note-input") && ed.contains(ae)) {
      lastFocusedNoteEl = ae;
      return ae;
    }
    if (lastFocusedNoteEl && ed.contains(lastFocusedNoteEl)) {
      const inEmojiUi = Boolean(ae && ae.closest?.("#emojiPopover, .emoji-picker-wrap"));
      if (!ae || ae === document.body || inEmojiUi) {
        return lastFocusedNoteEl;
      }
    }
    return null;
  }

  function insertTextToActiveNote(str) {
    if (!str) return false;
    const ta = getActiveNoteInput();
    if (!ta) return false;

    const text = String(str);
    const start = typeof ta.selectionStart === "number" ? ta.selectionStart : ta.value.length;
    const end = typeof ta.selectionEnd === "number" ? ta.selectionEnd : start;

    ta.focus();
    ta.setSelectionRange(start, end);

    const beforeVal = ta.value;
    let usedExec = false;
    try {
      usedExec = document.execCommand("insertText", false, text);
    } catch {
      usedExec = false;
    }

    if (!usedExec || ta.value === beforeVal) {
      if (typeof ta.setRangeText === "function") {
        ta.setRangeText(text, start, end, "end");
      } else {
        ta.value = beforeVal.slice(0, start) + text + beforeVal.slice(end);
        const nextPos = start + text.length;
        ta.setSelectionRange(nextPos, nextPos);
      }
      ta.dispatchEvent(new Event("input", { bubbles: false }));
    }

    const expectedPos = start + text.length;
    if (ta.selectionStart !== expectedPos || ta.selectionEnd !== expectedPos) {
      ta.setSelectionRange(expectedPos, expectedPos);
    }
    lastFocusedNoteEl = ta;
    return true;
  }

  /* ============================================================================
   * Rich Input Caret / Click-Gap / Arrow / Backspace Guards
   * ============================================================================ */
  function getAdjacentCardFromSelection(ed, dir) {
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!ed.contains(range.startContainer)) return null;

    let node = range.startContainer;
    let offset = range.startOffset;

    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue || "";
      if (dir < 0) {
        // Check if everything before caret in this text node is empty or \u200B
        if (val.slice(0, offset).replace(/\u200B/g, "").length > 0) return null;
      } else {
        if (val.slice(offset).replace(/\u200B/g, "").length > 0) return null;
      }
      let sib = dir < 0 ? node.previousSibling : node.nextSibling;
      while (sib && sib.nodeType === Node.TEXT_NODE && (sib.nodeValue || "").replace(/\u200B/g, "") === "") {
        sib = dir < 0 ? sib.previousSibling : sib.nextSibling;
      }
      return sib?.nodeType === Node.ELEMENT_NODE && sib.classList?.contains("qa-card") ? sib : null;
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const idx = dir < 0 ? offset - 1 : offset;
      let sib = node.childNodes[idx] || null;
      while (sib && sib.nodeType === Node.TEXT_NODE && (sib.nodeValue || "").replace(/\u200B/g, "") === "") {
        sib = dir < 0 ? sib.previousSibling : sib.nextSibling;
      }
      return sib?.nodeType === Node.ELEMENT_NODE && sib.classList?.contains("qa-card") ? sib : null;
    }

    return null;
  }

  function bindRichInputEnhancements() {
    if (richInputBound) return;
    const ed = $id("input");
    if (!ed) return;
    richInputBound = true;

    // Click in empty gap above/between/below cards -> place caret cleanly
    // NEVER intercept when user clicks or drags on actual text content!
    ed.addEventListener("mousedown", (e) => {
      if (e.target.closest(".qa-card")) return;
      lastFocusedNoteEl = null;
      clearArmedDelete();

      if (e.target !== ed) return;
      const cards = Array.from(ed.querySelectorAll(".qa-card"));
      if (!cards.length) return;

      const x = e.clientX;
      const y = e.clientY;

      // If pointer is over an actual non-empty text node (e.g. text pasted directly inside #input),
      // let native browser caret placement & drag-selection work untouched!
      if (typeof document.caretRangeFromPoint === "function") {
        try {
          const hitRange = document.caretRangeFromPoint(x, y);
          if (hitRange && hitRange.startContainer && hitRange.startContainer.nodeType === Node.TEXT_NODE) {
            const rawTxt = hitRange.startContainer.nodeValue || "";
            if (rawTxt.replace(/\u200B/g, "").trim().length > 0) {
              const r = hitRange.getBoundingClientRect();
              if (r && r.height > 0 && y >= r.top - 6 && y <= r.bottom + 6) {
                return;
              }
            }
          }
        } catch (_) {}
      }

      for (let i = 0; i < cards.length; i++) {
        const rect = cards[i].getBoundingClientRect();
        // Clicked above this card's top edge (or on the same row to its left)
        if (y < rect.top + 2 || (y <= rect.bottom && x < rect.left)) {
          e.preventDefault();
          placeCaretAroundCard(cards[i], "before");
          return;
        }
        // Clicked in the gap between this card and the next card
        if (i < cards.length - 1) {
          const nextRect = cards[i + 1].getBoundingClientRect();
          if (y > rect.bottom - 2 && y < nextRect.top + 2) {
            e.preventDefault();
            placeCaretAroundCard(cards[i], "after");
            return;
          }
        }
      }
      // Clicked below the last card ONLY when there is no real text after the last card
      const lastCard = cards[cards.length - 1];
      let hasTextAfterLast = false;
      for (let n = lastCard.nextSibling; n; n = n.nextSibling) {
        if ((n.textContent || "").replace(/\u200B/g, "").trim().length > 0) {
          hasTextAfterLast = true;
          break;
        }
      }
      if (!hasTextAfterLast) {
        const lastRect = lastCard.getBoundingClientRect();
        if (y > lastRect.bottom - 2) {
          e.preventDefault();
          placeCaretAroundCard(lastCard, "after");
        }
      }
    });

    ed.addEventListener("input", () => {
      clearArmedDelete();
      syncCardMoveButtons();
    });

    ed.addEventListener("keydown", (e) => {
      if (e.target.closest(".qa-card")) return;
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Backspace") {
        const prevCard = getAdjacentCardFromSelection(ed, -1);
        if (prevCard) {
          const item = annotationsMap.get(Number(prevCard.dataset.qaId || 0));
          const hasNote = Boolean(item && String(item.note || "").trim().length > 0);
          e.preventDefault();
          if (hasNote && armedDeleteCardEl !== prevCard) {
            clearArmedDelete();
            armedDeleteCardEl = prevCard;
            prevCard.classList.add("qa-del-armed");
            return;
          }
          removeCardByEl(prevCard, true);
          return;
        }
        clearArmedDelete();
        return;
      }

      if (e.key === "Delete") {
        const nextCard = getAdjacentCardFromSelection(ed, 1);
        if (nextCard) {
          const item = annotationsMap.get(Number(nextCard.dataset.qaId || 0));
          const hasNote = Boolean(item && String(item.note || "").trim().length > 0);
          e.preventDefault();
          if (hasNote && armedDeleteCardEl !== nextCard) {
            clearArmedDelete();
            armedDeleteCardEl = nextCard;
            nextCard.classList.add("qa-del-armed");
            return;
          }
          removeCardByEl(nextCard, true);
          return;
        }
        clearArmedDelete();
        return;
      }

      clearArmedDelete();

      if (e.key === "ArrowLeft" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const prevCard = getAdjacentCardFromSelection(ed, -1);
        if (prevCard) {
          e.preventDefault();
          placeCaretAroundCard(prevCard, "before");
          return;
        }
      }

      if (e.key === "ArrowRight" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const nextCard = getAdjacentCardFromSelection(ed, 1);
        if (nextCard) {
          e.preventDefault();
          placeCaretAroundCard(nextCard, "after");
          return;
        }
      }
    });
  }

  function insertAnnotationCard(opts) {
    const ed = $id("input");
    if (!ed) return null;
    ensureOrderStyles();
    bindRichInputEnhancements();

    const rawQuote = String(opts.fullQuote || "").trim();
    if (!rawQuote) return null;
    const fullQuote = rawQuote.length > 900 ? rawQuote.slice(0, 900).trimEnd() + "…" : rawQuote;
    const preview = fullQuote.replace(/\s+/g, " ").trim();
    const source = String(opts.source || "引述").trim() || "引述";
    const id = nextAnnotSeq++;

    const item = {
      id,
      source,
      fullQuote,
      preview,
      note: String(opts.initialNote || ""),
      targetEl: opts.targetEl || null,
      isThinking: Boolean(opts.isThinking),
    };
    annotationsMap.set(id, item);

    const card = document.createElement("div");
    card.className = "qa-card" + (item.isThinking ? " is-thinking" : "");
    card.contentEditable = "false";
    card.dataset.qaId = String(id);
    card.draggable = false;

    const head = document.createElement("div");
    head.className = "qa-card-head";

    // VisualPack Studio-style smooth pointer drag-to-reorder on card header
    let suppressQuoteClickUntil = 0;
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button")) return;
      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;
      let ghost = null;
      let offsetX = 0;
      let offsetY = 0;

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!started) {
          if (Math.hypot(dx, dy) < 5) return;
          started = true;
          draggingCardEl = card;
          clearArmedDelete();
          const rect = card.getBoundingClientRect();
          offsetX = startX - rect.left;
          offsetY = startY - rect.top;

          ghost = card.cloneNode(true);
          ghost.classList.add("qa-drag-ghost");
          ghost.style.width = `${rect.width}px`;
          ghost.style.left = `${rect.left}px`;
          ghost.style.top = `${rect.top}px`;
          const origTa = card.querySelector(".qa-note-input");
          const ghostTa = ghost.querySelector(".qa-note-input");
          if (origTa && ghostTa) ghostTa.value = origTa.value;
          document.body.appendChild(ghost);

          card.classList.add("is-dragging");
          document.body.classList.add("qa-is-pointer-dragging");
        }

        ev.preventDefault();
        if (ghost) {
          ghost.style.left = `${ev.clientX - offsetX}px`;
          ghost.style.top = `${ev.clientY - offsetY}px`;
        }

        // Live reorder: find hovered card in #input and swap cleanly
        const others = Array.from(ed.querySelectorAll(".qa-card")).filter((c) => c !== card);
        for (const other of others) {
          const r = other.getBoundingClientRect();
          if (ev.clientX >= r.left - 8 && ev.clientX <= r.right + 8 && ev.clientY >= r.top - 6 && ev.clientY <= r.bottom + 6) {
            const isWide = card.classList.contains("is-wide") || other.classList.contains("is-wide");
            const placeBefore = isWide
              ? ev.clientY < r.top + r.height / 2
              : (ev.clientY < r.top + r.height * 0.35 || (ev.clientY <= r.bottom && ev.clientX < r.left + r.width / 2));
            const curCards = Array.from(ed.querySelectorAll(".qa-card"));
            const srcIdx = curCards.indexOf(card);
            const dstIdx = curCards.indexOf(other);
            if ((placeBefore && srcIdx === dstIdx - 1) || (!placeBefore && srcIdx === dstIdx + 1)) {
              break;
            }
            moveCardRelativeToCard(card, other, placeBefore);
            break;
          }
        }
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        if (started) {
          suppressQuoteClickUntil = Date.now() + 260;
          if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
          card.classList.remove("is-dragging");
          document.body.classList.remove("qa-is-pointer-dragging");
          draggingCardEl = null;
          ensureCardEditableAnchors(ed);
          renumberCards();
          syncCardMoveButtons();
        }
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
    });

    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "qa-badge";
    badge.title = `${source}${item.targetEl ? "（點擊跳回原訊息）" : ""}`;
    badge.innerHTML = `<span class="qa-badge-ico">↩</span><span class="qa-badge-title">${escHtml(compactSourceLabel(source))}</span>`;
    badge.addEventListener("mousedown", (e) => e.stopPropagation());
    badge.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (item.targetEl && document.body.contains(item.targetEl) && typeof window.flashJumpMessage === "function") {
        window.flashJumpMessage(item.targetEl);
      } else {
        card.classList.toggle("is-expanded");
        syncCardAdaptiveWidth(card, item, ta);
      }
    });

    const quoteEl = document.createElement("span");
    quoteEl.className = "qa-quote-text";
    const shortPv = preview.length > 140 ? preview.slice(0, 140) + "…" : preview;
    quoteEl.textContent = `「${shortPv}」`;
    quoteEl.title = `${fullQuote}\n（點擊展開／收合全文，按住任意標題區即可絲滑拖曳排序）`;
    quoteEl.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Date.now() < suppressQuoteClickUntil) return;
      card.classList.toggle("is-expanded");
      quoteEl.textContent = card.classList.contains("is-expanded")
        ? fullQuote
        : `「${shortPv}」`;
      syncCardAdaptiveWidth(card, item, ta);
    });

    const actions = document.createElement("div");
    actions.className = "qa-head-actions";

    const moveUp = document.createElement("button");
    moveUp.type = "button";
    moveUp.className = "qa-move-btn qa-move-up";
    moveUp.textContent = "▲";
    moveUp.title = "上移這張批註卡";
    moveUp.setAttribute("aria-label", "上移這張批註卡");
    moveUp.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    moveUp.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearArmedDelete();
      moveCard(card, -1);
    });

    const moveDown = document.createElement("button");
    moveDown.type = "button";
    moveDown.className = "qa-move-btn qa-move-down";
    moveDown.textContent = "▼";
    moveDown.title = "下移這張批註卡";
    moveDown.setAttribute("aria-label", "下移這張批註卡");
    moveDown.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    moveDown.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearArmedDelete();
      moveCard(card, 1);
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "qa-del";
    del.textContent = "×";
    del.title = "移除這張批註卡";
    del.addEventListener("mousedown", (e) => e.stopPropagation());
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeCardByEl(card, true);
    });

    actions.append(moveUp, moveDown, del);
    head.append(badge, quoteEl, actions);

    const noteCell = document.createElement("div");
    noteCell.className = "qa-note-cell";

    const ta = document.createElement("textarea");
    ta.className = "qa-note-input";
    ta.rows = 1;
    ta.placeholder = "寫批註…（留空即純引用）";
    ta.value = item.note;
    ta.setAttribute("aria-label", `批註輸入欄：${source}`);

    // Strict event isolation so outer contenteditable never steals focus or deletes card
    ["mousedown", "pointerdown", "click", "mouseup"].forEach((ev) => {
      noteCell.addEventListener(ev, (e) => e.stopPropagation());
    });

    ta.addEventListener("focus", () => {
      lastFocusedNoteEl = ta;
      clearArmedDelete();
    });

    ta.addEventListener("input", (e) => {
      e.stopPropagation();
      item.note = ta.value;
      syncCardAdaptiveWidth(card, item, ta);
      autoResizeTextarea(ta);
      if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
    });

    ta.addEventListener("paste", (e) => {
      e.stopPropagation();
    });

    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Escape") {
        e.preventDefault();
        placeCaretAroundCard(card, "after");
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        const allInputs = Array.from(ed.querySelectorAll(".qa-note-input"));
        const curIdx = allInputs.indexOf(ta);
        if (e.shiftKey) {
          if (curIdx > 0) allInputs[curIdx - 1].focus();
          else placeCaretAroundCard(card, "before");
        } else {
          if (curIdx >= 0 && curIdx < allInputs.length - 1) {
            allInputs[curIdx + 1].focus();
          } else {
            focusOuterEnd();
          }
        }
        return;
      }

      if (e.key === "Enter" && e.ctrlKey && e.shiftKey) {
        e.preventDefault();
        if (typeof window.sendPrompt === "function") {
          window.sendPrompt(window.state?.busy ? "interrupt" : "queue");
        }
        return;
      }

      const enterNewline = Boolean($id("enterMode")?.checked);
      if (e.key === "Enter") {
        if ((enterNewline && (e.ctrlKey || e.metaKey)) || (!enterNewline && !e.shiftKey)) {
          e.preventDefault();
          if (typeof window.sendPrompt === "function") window.sendPrompt("queue");
        }
      }
    });

    noteCell.append(ta);
    card.append(head, noteCell);
    syncCardAdaptiveWidth(card, item, ta);

    // Insert into #input cleanly at end or cursor, preserving outer text & existing cards
    if (typeof window.insertNodeAtRichCursor === "function") {
      window.insertNodeAtRichCursor(card);
    } else {
      ed.appendChild(card);
      ed.appendChild(document.createTextNode("\u200B"));
    }

    ensureCardEditableAnchors(ed);
    renumberCards();
    syncTargetHighlights();
    if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();

    requestAnimationFrame(() => {
      autoResizeTextarea(ta);
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
      lastFocusedNoteEl = ta;
    });

    return item;
  }

  function clearAll() {
    annotationsMap.clear();
    lastFocusedNoteEl = null;
    clearArmedDelete();
    syncTargetHighlights();
  }

  function hasAny() {
    return annotationsMap.size > 0;
  }

  /* ============================================================================
   * Cross-Zone Text Selection Floating Toolbar
   * ============================================================================ */
  function detectSelectionContext() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString().trim();
    if (text.length < 2) return null;

    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const commonEl = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
    if (!commonEl) return null;

    const chatEl = $id("chat");
    if (!chatEl || !chatEl.contains(commonEl)) return null;
    if (commonEl.closest("#input, .qa-card, .qa-sel-popover, .qa-explain-popover, button")) return null;

    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const endEl =
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement;

    const startMsg = startEl?.closest(".msg") || null;
    const endMsg = endEl?.closest(".msg") || null;
    const targetEl = startMsg || endMsg || null;
    const inThought = Boolean(startEl?.closest("details.thought") || endEl?.closest("details.thought"));

    let source = "對話節錄";
    if (startMsg && endMsg && startMsg !== endMsg) {
      source = "跨樓層節錄";
    } else if (targetEl) {
      const role = targetEl.classList.contains("user") ? "user" : "ai";
      let author = role === "user" ? "Master" : "AGY";
      if (typeof window.extractCleanAuthorAndTime === "function") {
        const info = window.extractCleanAuthorAndTime(targetEl, role);
        if (info?.author) author = info.author;
      }
      source = inThought ? `${author} · Thinking` : author;
    } else if (inThought) {
      source = "Thinking";
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;

    return { text, source, targetEl, isThinking: inThought, rect };
  }

  function hideSelBar() {
    if (selBarEl) selBarEl.classList.remove("show");
  }

  function ensureSelBar() {
    if (selBarEl) return selBarEl;
    selBarEl = document.createElement("div");
    selBarEl.id = "qaSelPopover";
    selBarEl.className = "qa-sel-popover";
    selBarEl.setAttribute("role", "toolbar");
    selBarEl.setAttribute("aria-label", "反白文字快捷工具列");
    selBarEl.innerHTML =
      `<button type="button" class="qa-sel-btn qa-sel-primary" data-qa-act="annotate" title="在輸入框插入雙格批註盒">↩ 加入批註</button>` +
      `<button type="button" class="qa-sel-btn qa-sel-strata" data-qa-act="strata" title="呼叫本地模型 隨堂解惑（0 雲端額度、不污染主線）">🏠 問本地模型 (0額度)</button>` +
      `<button type="button" class="qa-sel-btn qa-sel-dock" data-qa-act="dock" title="把反白片段貼到開啟中的助手空間懸浮小窗" style="display:none">💬 貼到小窗</button>`;

    selBarEl.addEventListener("mousedown", (e) => {
      // Keep text selection alive until click fires
      e.preventDefault();
      e.stopPropagation();
    });

    selBarEl.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-qa-act]");
      if (!btn || !pendingSel) return;
      const act = btn.dataset.qaAct;
      const ctx = { ...pendingSel };
      hideSelBar();

      if (act === "annotate") {
        window.getSelection()?.removeAllRanges();
        insertAnnotationCard({
          fullQuote: ctx.text,
          source: ctx.source,
          targetEl: ctx.targetEl,
          isThinking: ctx.isThinking,
        });
      } else if (act === "strata") {
        openStrataExplain(ctx, "explain");
      } else if (act === "dock") {
        window.getSelection()?.removeAllRanges();
        if (window.ChatDockUI?.pasteQuoteToActiveDock) {
          window.ChatDockUI.pasteQuoteToActiveDock(ctx.source, ctx.text);
        }
      }
    });

    document.body.appendChild(selBarEl);
    return selBarEl;
  }

  function positionFloatingBox(el, rect, preferAbove = true) {
    const pad = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    el.style.visibility = "hidden";
    el.classList.add("show");
    const boxW = el.offsetWidth || 240;
    const boxH = el.offsetHeight || 40;

    let left = rect.left + rect.width / 2 - boxW / 2;
    left = Math.max(pad, Math.min(vw - boxW - pad, left));

    let top = preferAbove ? rect.top - boxH - 10 : rect.bottom + 10;
    if (preferAbove && top < pad + 44) {
      top = rect.bottom + 10;
    }
    if (top + boxH > vh - pad) {
      top = Math.max(pad + 44, vh - boxH - pad);
    }

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.visibility = "";
  }

  function showSelBarForSelection() {
    const ctx = detectSelectionContext();
    if (!ctx) {
      pendingSel = null;
      hideSelBar();
      return;
    }
    pendingSel = ctx;
    const bar = ensureSelBar();
    const strataBtn = bar.querySelector('[data-qa-act="strata"]');
    if (strataBtn) {
      // Zero-Strata First + modular toggle: hide when local Strata is offline or module disabled
      const explainAllowed = !window.UiSettings?.isModuleEnabled || (
        window.UiSettings.isModuleEnabled("localLlm") && window.UiSettings.isModuleEnabled("localExplain")
      );
      strataBtn.style.display = (isLocalStrataOnline() && explainAllowed) ? "" : "none";
    }
    const dockBtn = bar.querySelector('[data-qa-act="dock"]');
    if (dockBtn) {
      const dockAllowed = !window.UiSettings?.isModuleEnabled || window.UiSettings.isModuleEnabled("chatDock");
      const hasDock = dockAllowed && Boolean(window.ChatDockUI?.hasOpenDock?.());
      dockBtn.style.display = hasDock ? "" : "none";
    }
    positionFloatingBox(bar, ctx.rect, true);
  }

  /* ============================================================================
   * 0-Quota Local Strata Inline Explain Popover
   * (Fast Initial Answer -> Auto / Manual 0-Quota Web Search Grounding + Resizable)
   * ============================================================================ */
  function loadExplainSavedSize() {
    try {
      const raw = localStorage.getItem(EXPLAIN_SIZE_LS);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      const w = Number(obj?.w || 0);
      const h = Number(obj?.h || 0);
      if (w >= 340 && h >= 260) return { w, h };
    } catch {}
    return null;
  }

  function saveExplainSize(w, h) {
    try {
      localStorage.setItem(EXPLAIN_SIZE_LS, JSON.stringify({ w: Math.round(w), h: Math.round(h) }));
    } catch {}
  }

  function applyExplainSavedSize(pop) {
    const saved = loadExplainSavedSize();
    const maxW = Math.max(360, window.innerWidth - 24);
    const maxH = Math.max(280, window.innerHeight - 72);
    if (saved) {
      pop.style.width = `${Math.min(maxW, Math.max(340, saved.w))}px`;
      pop.style.height = `${Math.min(maxH, Math.max(260, saved.h))}px`;
    } else {
      pop.style.width = `${Math.min(maxW, 452)}px`;
      pop.style.height = `${Math.min(maxH, 476)}px`;
    }
  }

  function hideExplainPopover() {
    if (explainPopEl) explainPopEl.classList.remove("show");
    explainAbortSeq++;
  }

  function ensureExplainPopover() {
    if (explainPopEl) return explainPopEl;
    explainPopEl = document.createElement("div");
    explainPopEl.id = "qaStrataPopover";
    explainPopEl.className = "qa-explain-popover";
    explainPopEl.setAttribute("role", "dialog");
    explainPopEl.setAttribute("aria-label", "隨堂解惑與 /btw 側問");
    const savedEngine = (() => {
      try {
        const v = localStorage.getItem("agy_explain_engine_v1") || "auto";
        return ["auto", "local", "cloud"].includes(v) ? v : "auto";
      } catch {
        return "auto";
      }
    })();
    explainPopEl.innerHTML =
      `<div class="qae-head" title="按住拖曳移動位置">` +
      `  <div class="qae-title"><span>🏠</span><strong id="qaeTitleText">隨堂解惑 · /btw</strong><span id="qaeQuotaTag" class="qae-zero-tag">本地優先</span></div>` +
      `  <div class="qae-head-right">` +
      `    <select id="qaeEngineSel" class="qae-engine-sel" title="預設優先使用本地模型（0 額度）；無本地模型時自動改用雲端，也可手動指定">` +
      `      <option value="auto"${savedEngine === "auto" ? " selected" : ""}>自動(本地優先)</option>` +
      `      <option value="local"${savedEngine === "local" ? " selected" : ""}>僅本地</option>` +
      `      <option value="cloud"${savedEngine === "cloud" ? " selected" : ""}>雲端</option>` +
      `    </select>` +
      `    <button type="button" class="qae-close" title="關閉">✕</button>` +
      `  </div>` +
      `</div>` +
      `<div class="qae-snippet" id="qaeSnippet"></div>` +
      `<div class="qae-modes" id="qaeModesRow">` +
      `  <button type="button" class="qae-mode-btn active" data-mode="explain">💡 白話解釋</button>` +
      `  <button type="button" class="qae-mode-btn" data-mode="translate">🌐 翻譯繁中</button>` +
      `  <button type="button" class="qae-mode-btn" data-mode="terms">📖 專有名詞</button>` +
      `</div>` +
      `<div class="qae-ask-row">` +
      `  <input type="text" id="qaeCustomInput" class="qae-custom-input" placeholder="輸入側問或追問（Enter 送出，不污染主線）…" />` +
      `  <button type="button" id="qaeCustomBtn" class="qae-custom-btn">問</button>` +
      `</div>` +
      `<div class="qae-body" id="qaeBody">` +
      `  <div id="qaeInitBox" class="qae-init-box"></div>` +
      `  <div id="qaeVerifyBox" class="qae-verify-box" style="display:none"></div>` +
      `</div>` +
      `<div class="qae-foot">` +
      `  <span class="qae-meta" id="qaeMeta">不污染主線上下文</span>` +
      `  <div class="qae-foot-actions">` +
      `    <button type="button" class="qae-foot-btn qae-foot-web" id="qaeVerifyBtn" title="請本地模型 呼叫免費聯網搜尋查證不確定內容（0 雲端額度）">🌐 聯網查證</button>` +
      `    <button type="button" class="qae-foot-btn" id="qaeCopyBtn">📋 複製</button>` +
      `    <button type="button" class="qae-foot-btn qae-foot-primary" id="qaeToAnnotBtn">↩ 加入批註</button>` +
      `  </div>` +
      `</div>` +
      `<div class="qae-resize-handle" id="qaeResizeHandle" title="拖曳調整視窗大小"></div>`;

    explainPopEl.addEventListener("mousedown", (e) => e.stopPropagation());
    explainPopEl.querySelector(".qae-close")?.addEventListener("click", hideExplainPopover);

    // Drag header to reposition explain popover cleanly without obstructing text behind it
    const dragHead = explainPopEl.querySelector(".qae-head");
    dragHead?.addEventListener("mousedown", (e) => {
      if (e.target.closest("button, select, option")) return;
      e.preventDefault();
      explainInteracting = true;
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = explainPopEl.getBoundingClientRect();
      const origLeft = rect.left;
      const origTop = rect.top;
      const onMove = (mv) => {
        const curW = explainPopEl.offsetWidth || rect.width;
        const curH = explainPopEl.offsetHeight || rect.height;
        const nx = Math.max(8, Math.min(window.innerWidth - curW - 8, origLeft + (mv.clientX - startX)));
        const ny = Math.max(48, Math.min(window.innerHeight - curH - 8, origTop + (mv.clientY - startY)));
        explainPopEl.style.left = `${Math.round(nx)}px`;
        explainPopEl.style.top = `${Math.round(ny)}px`;
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        setTimeout(() => { explainInteracting = false; }, 30);
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    // Bottom-right corner resize handle
    const resizeHandle = explainPopEl.querySelector("#qaeResizeHandle");
    resizeHandle?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      explainInteracting = true;
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = explainPopEl.getBoundingClientRect();
      const origW = rect.width;
      const origH = rect.height;
      const maxW = Math.max(360, window.innerWidth - rect.left - 10);
      const maxH = Math.max(260, window.innerHeight - rect.top - 10);
      explainPopEl.classList.add("is-resizing");
      const onMove = (mv) => {
        const nw = Math.max(340, Math.min(maxW, origW + (mv.clientX - startX)));
        const nh = Math.max(260, Math.min(maxH, origH + (mv.clientY - startY)));
        explainPopEl.style.width = `${Math.round(nw)}px`;
        explainPopEl.style.height = `${Math.round(nh)}px`;
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        explainPopEl.classList.remove("is-resizing");
        const finalRect = explainPopEl.getBoundingClientRect();
        saveExplainSize(finalRect.width, finalRect.height);
        setTimeout(() => { explainInteracting = false; }, 30);
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    explainPopEl.querySelectorAll(".qae-mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!explainPopEl._ctx) return;
        runStrataExplain(explainPopEl._ctx, btn.dataset.mode || "explain", "");
      });
    });

    const engineSel = explainPopEl.querySelector("#qaeEngineSel");
    engineSel?.addEventListener("change", () => {
      const val = engineSel.value || "auto";
      try { localStorage.setItem("agy_explain_engine_v1", val); } catch {}
      if (!explainPopEl._ctx) return;
      const isBtw = Boolean(explainPopEl._ctx.isBtw);
      const q = (explainPopEl.querySelector("#qaeCustomInput")?.value || explainPopEl._lastQuestion || "").trim();
      if (isBtw) {
        if (q) runStrataExplain(explainPopEl._ctx, "btw", q);
      } else {
        runStrataExplain(explainPopEl._ctx, explainPopEl._lastMode || "explain", explainPopEl._lastQuestion || "");
      }
    });

    const customInput = explainPopEl.querySelector("#qaeCustomInput");
    const submitCustom = () => {
      if (!explainPopEl._ctx) return;
      const q = (customInput?.value || "").trim();
      if (!q) return;
      const mode = explainPopEl._ctx.isBtw ? "btw" : "custom";
      if (explainPopEl._ctx.isBtw) {
        const snap = collectRecentChatContext();
        explainPopEl._ctx.context = snap.text;
      }
      runStrataExplain(explainPopEl._ctx, mode, q);
    };
    explainPopEl.querySelector("#qaeCustomBtn")?.addEventListener("click", submitCustom);
    customInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        submitCustom();
      } else if (e.key === "Escape") {
        hideExplainPopover();
      }
    });

    explainPopEl.querySelector("#qaeVerifyBtn")?.addEventListener("click", () => {
      if (!explainPopEl._ctx || !explainPopEl._lastAnswer) return;
      runStrataVerify(
        explainPopEl._ctx,
        explainPopEl._lastMode || "explain",
        explainPopEl._lastQuestion || "",
        explainPopEl._lastAnswer,
        explainPopEl._lastHints || [],
        explainPopEl._currentSeq,
        true
      );
    });

    explainPopEl.querySelector("#qaeCopyBtn")?.addEventListener("click", async () => {
      const base = explainPopEl._lastAnswer || "";
      const ver = explainPopEl._lastVerify || "";
      const txt = ver ? `${base}\n\n---\n【🌐 聯網查證補充】\n${ver}` : base;
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        const btn = explainPopEl.querySelector("#qaeCopyBtn");
        if (btn) {
          btn.textContent = "✅ 已複製";
          setTimeout(() => { btn.textContent = "📋 複製"; }, 1200);
        }
      } catch {}
    });

    explainPopEl.querySelector("#qaeToAnnotBtn")?.addEventListener("click", () => {
      const ctx = explainPopEl._ctx;
      if (!ctx) return;
      hideExplainPopover();
      insertAnnotationCard({
        fullQuote: ctx.text,
        source: ctx.source,
        targetEl: ctx.targetEl,
        isThinking: ctx.isThinking,
      });
    });

    document.body.appendChild(explainPopEl);
    return explainPopEl;
  }

  async function runStrataVerify(ctx, mode, question, initialAnswer, hints, seq, isManual = false) {
    const pop = ensureExplainPopover();
    const verifyBox = pop.querySelector("#qaeVerifyBox");
    const verifyBtn = pop.querySelector("#qaeVerifyBtn");
    if (!verifyBox) return;

    const hintPreview = Array.isArray(hints) && hints.length ? `（${hints.map(escHtml).join(" · ")}）` : "";
    verifyBox.style.display = "block";
    verifyBox.innerHTML =
      `<div class="qae-verify-head">` +
      `  <span>🌐 ${isManual ? "正在免費聯網查證" : "偵測到不確定詞彙，自動追搜查證中"}${hintPreview}…</span>` +
      `  <span class="qae-verify-tag">0 雲端額度</span>` +
      `</div>` +
      `<div class="qae-loading">🔎 本地模型正在呼叫免費 Web Search 核對定義與來源…</div>`;
    if (verifyBtn) {
      verifyBtn.disabled = true;
      verifyBtn.textContent = "🔎 查證中…";
    }

    try {
      const res = await window.api("/api/local/explain/verify", {
        text: ctx.text,
        initialAnswer,
        mode,
        question,
        hints: Array.isArray(hints) ? hints : [],
      });
      if (seq !== explainAbortSeq) return;
      if (!res?.ok) {
        verifyBox.innerHTML =
          `<div class="qae-verify-head"><span>🌐 聯網查證</span></div>` +
          `<div class="qae-err">⚠️ ${escHtml(res?.error || "聯網查證暫時無法完成")}</div>`;
        return;
      }

      const vText = String(res.verification || "").trim();
      pop._lastVerify = vText;
      const queries = Array.isArray(res.queries) ? res.queries : [];
      const sources = Array.isArray(res.sources) ? res.sources : [];
      const rounds = Number(res.rounds || 1);
      const vMeta = res.meta || {};

      const qChips = queries.length
        ? `<div class="qae-verify-queries">${queries.map((q) => `<span class="qae-vq-chip">🔎 ${escHtml(q)}</span>`).join("")}</div>`
        : "";
      const bodyHtml =
        typeof window.renderMarkdown === "function"
          ? window.renderMarkdown(vText)
          : escHtml(vText).replace(/\n/g, "<br>");
      const srcHtml = sources.length
        ? `<div class="qae-verify-sources">${sources
            .map((s, idx) => {
              const safeHref = window.AgyCommon.safeUrl(s.url) || "#";
              let host = "";
              try { host = new URL(safeHref).hostname.replace(/^www\./, ""); } catch {}
              const lbl = (s.title || host || "來源").slice(0, 34);
              return `<a class="qae-vsrc-chip" href="${escHtml(safeHref)}" target="_blank" rel="noopener noreferrer" title="${escHtml(s.title || s.url)}">[${idx + 1}] ${escHtml(lbl)}${host ? ` · ${escHtml(host)}` : ""} ↗</a>`;
            })
            .join("")}</div>`
        : "";

      const statTxt = [
        rounds > 1 ? `追搜 ${rounds} 輪` : "查證完成",
        vMeta.elapsedSec ? `${vMeta.elapsedSec}s` : "",
        "0 額度",
      ].filter(Boolean).join(" · ");

      verifyBox.innerHTML =
        `<div class="qae-verify-head">` +
        `  <span>🌐 聯網查證補正</span>` +
        `  <span class="qae-verify-tag">${escHtml(statTxt)}</span>` +
        `</div>` +
        qChips +
        `<div class="qae-verify-body">${bodyHtml}</div>` +
        srcHtml;
    } catch (err) {
      if (seq !== explainAbortSeq) return;
      verifyBox.innerHTML =
        `<div class="qae-verify-head"><span>🌐 聯網查證</span></div>` +
        `<div class="qae-err">⚠️ ${escHtml(err?.message || String(err))}</div>`;
    } finally {
      if (verifyBtn) {
        verifyBtn.disabled = false;
        verifyBtn.textContent = "🌐 再查證";
      }
    }
  }

  async function runStrataExplain(ctx, mode, question) {
    const pop = ensureExplainPopover();
    const seq = ++explainAbortSeq;
    pop._currentSeq = seq;
    pop._lastMode = mode;
    pop._lastQuestion = question;
    pop._lastAnswer = "";
    pop._lastVerify = "";
    pop._lastHints = [];
    pop.querySelectorAll(".qae-mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === mode);
    });
    const initBox = pop.querySelector("#qaeInitBox");
    const verifyBox = pop.querySelector("#qaeVerifyBox");
    const verifyBtn = pop.querySelector("#qaeVerifyBtn");
    const metaEl = pop.querySelector("#qaeMeta");
    const quotaTag = pop.querySelector("#qaeQuotaTag");
    const engineSel = pop.querySelector("#qaeEngineSel");
    const engine = engineSel?.value || "auto";
    if (quotaTag) {
      quotaTag.classList.toggle("cloud", engine === "cloud");
      quotaTag.textContent = engine === "cloud" ? "☁️ 雲端模式" : (engine === "local" ? "0 雲端額度" : "本地優先");
    }
    if (initBox) {
      const loadMsg = engine === "cloud"
        ? "☁️ 雲端側問快速整理中…"
        : "⚡ 本地優先快速整理中…";
      initBox.innerHTML = `<div class="qae-loading">${loadMsg}</div>`;
    }
    if (verifyBox) {
      verifyBox.style.display = "none";
      verifyBox.innerHTML = "";
    }
    if (verifyBtn) {
      verifyBtn.disabled = true;
      verifyBtn.textContent = "🌐 聯網查證";
    }
    if (metaEl) metaEl.textContent = "不污染主線上下文";

    try {
      const res = await window.api("/api/local/explain", {
        text: ctx.text || "",
        source: ctx.source || "",
        context: ctx.context || "",
        mode,
        question,
        engine,
      });
      if (seq !== explainAbortSeq) return;
      if (!res?.ok) {
        if (initBox) {
          initBox.innerHTML = `<div class="qae-err">⚠️ ${escHtml(res?.error || "暫時無法回應")}</div>`;
        }
        return;
      }
      const ans = String(res.answer || "").trim();
      pop._lastAnswer = ans;
      pop._lastHints = Array.isArray(res.searchHints) ? res.searchHints : [];
      const isCloud = res.backend === "cloud";
      if (quotaTag) {
        quotaTag.classList.toggle("cloud", isCloud);
        quotaTag.textContent = isCloud
          ? (res.fallbackUsed ? "☁️ 雲端備援" : "☁️ 雲端回覆")
          : "0 雲端額度";
      }
      if (initBox) {
        initBox.innerHTML =
          typeof window.renderMarkdown === "function"
            ? window.renderMarkdown(ans)
            : escHtml(ans).replace(/\n/g, "<br>");
      }
      if (verifyBtn) {
        const canVerify = res.localOnline !== false;
        verifyBtn.disabled = !canVerify;
        verifyBtn.style.display = ctx.isBtw && !ctx.text ? "none" : "";
        verifyBtn.title = canVerify
          ? "請本地模型呼叫免費聯網搜尋查證不確定內容（0 雲端額度）"
          : "本地模型未連線，無法啟用 0 額度聯網查證";
      }
      const meta = res.meta || {};
      const parts = [isCloud ? (res.fallbackUsed ? "☁️ 無本地·自動雲端" : "☁️ 雲端") : "🏠 0 額度"];
      if (meta.tps) parts.push(`⚡ ${meta.tps} t/s`);
      if (meta.elapsedSec) parts.push(`${meta.elapsedSec}s`);
      if (metaEl) metaEl.textContent = parts.join(" · ");

      // Auto trigger 0-quota web search verification when uncertainty/undefined terms detected
      if (res.needsVerify && ctx.text) {
        runStrataVerify(ctx, mode, question, ans, pop._lastHints, seq, false);
      }
    } catch (err) {
      if (seq !== explainAbortSeq) return;
      if (initBox) {
        initBox.innerHTML = `<div class="qae-err">⚠️ ${escHtml(err?.message || String(err))}</div>`;
      }
    }
  }

  function collectRecentChatContext(maxMsgs = 6, maxChars = 3600) {
    const chatEl = $id("chat");
    if (!chatEl) return { count: 0, text: "" };
    const nodes = Array.from(chatEl.querySelectorAll(".msg.user, .msg.ai")).slice(-maxMsgs);
    const lines = [];
    let total = 0;
    for (const node of nodes) {
      const isUser = node.classList.contains("user");
      const clone = node.cloneNode(true);
      clone.querySelectorAll(".msg-hover-bar, .msg-meta, .thinking-box, .tool-card, .msg-react-chips, .qa-hist-block").forEach((n) => n.remove());
      const raw = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
      if (!raw) continue;
      const clipped = raw.length > 700 ? raw.slice(0, 700) + "…" : raw;
      const entry = `[${isUser ? "使用者" : "AI"}] ${clipped}`;
      if (total + entry.length > maxChars && lines.length > 0) break;
      lines.push(entry);
      total += entry.length;
    }
    return { count: lines.length, text: lines.join("\n") };
  }

  function openBtwSideQuestion(initialQuestion = "") {
    const pop = ensureExplainPopover();
    const snap = collectRecentChatContext();
    const ctx = {
      isBtw: true,
      text: "",
      source: "目前對話",
      context: snap.text,
      rect: null,
    };
    pop._ctx = ctx;
    applyExplainSavedSize(pop);
    const modesRow = pop.querySelector("#qaeModesRow");
    if (modesRow) modesRow.style.display = "none";
    const annotBtn = pop.querySelector("#qaeToAnnotBtn");
    if (annotBtn) annotBtn.style.display = "none";
    const verifyBtn = pop.querySelector("#qaeVerifyBtn");
    if (verifyBtn) verifyBtn.style.display = "none";
    const snipEl = pop.querySelector("#qaeSnippet");
    if (snipEl) {
      snipEl.textContent = snap.count
        ? `💬 /btw 側問 · 只讀最近 ${snap.count} 則對話當參考，不打斷主線`
        : "💬 /btw 側問 · 單次旁枝快問（不打斷也絕不改寫主對話）";
      snipEl.title = "只讀取目前對話當參考，不打斷正在跑的任務、也不寫入主對話紀錄；預設優先用本地 0 額度模型，無本地時自動改用雲端";
    }
    const inp = pop.querySelector("#qaeCustomInput");
    const q = String(initialQuestion || "").trim();
    if (inp) {
      inp.placeholder = "輸入 /btw 側問內容（Enter 送出，不打斷主線）…";
      inp.value = q;
    }
    // Show first so offsetWidth/offsetHeight reflect actual (possibly user-resized) box dimensions
    pop.classList.add("show");
    const rectNow = pop.getBoundingClientRect();
    const w = rectNow.width || parseFloat(pop.style.width) || 452;
    const h = rectNow.height || parseFloat(pop.style.height) || 420;
    const left = Math.max(12, Math.min(window.innerWidth - w - 18, window.innerWidth - w - 22));
    const top = Math.max(64, Math.min(window.innerHeight - h - 96, 86));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    if (q) {
      runStrataExplain(ctx, "btw", q);
    } else {
      const initBox = pop.querySelector("#qaeInitBox");
      const verifyBox = pop.querySelector("#qaeVerifyBox");
      const metaEl = pop.querySelector("#qaeMeta");
      if (verifyBox) { verifyBox.style.display = "none"; verifyBox.innerHTML = ""; }
      if (initBox) {
        initBox.innerHTML = `<div class="qae-btw-hint">💬 直接輸入任何旁枝問題按 Enter 送出（只讀取目前對話當參考，<strong>不會打斷正在跑的任務，也不會寫入主對話</strong>）。<br>預設 <strong>本地模型優先（0 額度）</strong>，未接本地時會自動改用雲端，也可在右上角隨時手動切換。</div>`;
      }
      if (metaEl) metaEl.textContent = "不打斷主線 · 不寫入主對話";
      setTimeout(() => inp?.focus(), 20);
    }
  }

  function openStrataExplain(ctx, mode = "explain") {
    const pop = ensureExplainPopover();
    ctx.isBtw = false;
    pop._ctx = ctx;
    applyExplainSavedSize(pop);
    const modesRow = pop.querySelector("#qaeModesRow");
    if (modesRow) modesRow.style.display = "";
    const annotBtn = pop.querySelector("#qaeToAnnotBtn");
    if (annotBtn) annotBtn.style.display = "";
    const verifyBtn = pop.querySelector("#qaeVerifyBtn");
    if (verifyBtn) verifyBtn.style.display = "";
    const snipEl = pop.querySelector("#qaeSnippet");
    if (snipEl) {
      const flat = ctx.text.replace(/\s+/g, " ").trim();
      const short = flat.length > 110 ? flat.slice(0, 110) + "…" : flat;
      snipEl.textContent = `「${short}」`;
      snipEl.title = ctx.text;
    }
    const inp = pop.querySelector("#qaeCustomInput");
    if (inp) {
      inp.placeholder = "或直接追問一句（Enter 送出，不污染主線）…";
      inp.value = "";
    }
    positionFloatingBox(pop, ctx.rect, false);
    runStrataExplain(ctx, mode, "");
  }

  function bindUi() {
    ensureOrderStyles();
    bindRichInputEnhancements();

    document.addEventListener("mouseup", (e) => {
      if (selBarEl?.contains(e.target) || explainPopEl?.contains(e.target)) return;
      clearTimeout(selTimer);
      selTimer = setTimeout(showSelBarForSelection, 24);
    });

    document.addEventListener("keyup", (e) => {
      if (e.key === "Escape") {
        hideSelBar();
        hideExplainPopover();
        clearArmedDelete();
        return;
      }
      if (e.shiftKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
        clearTimeout(selTimer);
        selTimer = setTimeout(showSelBarForSelection, 40);
      }
    });

    document.addEventListener("mousedown", (e) => {
      if (selBarEl && !selBarEl.contains(e.target)) {
        hideSelBar();
      }
      // Clicking outside annotation cards & emoji picker clears remembered note input
      if (!e.target?.closest?.(".qa-card, #emojiPopover, .emoji-picker-wrap")) {
        lastFocusedNoteEl = null;
      }
      if (!e.target?.closest?.(".qa-card")) {
        clearArmedDelete();
      }
      // Keep Strata Explain popover pinned until explicitly closed via ✕, Esc, or 加入批註
    });

    const chatEl = $id("chat");
    if (chatEl) {
      chatEl.addEventListener("scroll", () => {
        if (selBarEl?.classList.contains("show")) hideSelBar();
      }, { passive: true });
    }
  }

  window.QuoteAnnotatorUI = {
    bindUi,
    insertAnnotationCard,
    serializeById,
    serializeAnnotationItem,
    parseAnnotationBlock,
    buildHistoryAnnotCardEl,
    pruneDetached,
    clearAll,
    hasAny,
    getActiveNoteInput,
    insertTextToActiveNote,
    moveCard,
    ensureCardEditableAnchors,
    openBtwSideQuestion,
    hideAll: () => { hideSelBar(); hideExplainPopover(); },
  };
})();
