/* ============================================================================
 * AGY WebUI — Rich Composer, Caret Manager, Media Probe & Smart Upload Engine
 * Extracted from agy_webui/index.html (L7050-L7886)
 * Preserves REQ-001/REQ-002 bridges: getLastRichRange, setLastRichRange,
 * saveRichCaret, syncRichEmpty, insertNodeAtRichCursor, uploadFileSmart, etc.
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  function getCsrfToken() {
    return document.querySelector('meta[name="agy-csrf"]')?.content || "";
  }

  let nextAttachSeq = 1;
  const richImagesMap = new Map(); // id -> { id, mimeType, data, dataUrl }
  const richFilesMap = new Map();  // id -> { id, name, size, mimeType, path, uploading, error }
  const richQuotesMap = new Map(); // id -> { id, kind, headerTag, fullQuote, preview, targetEl }
  const richPastesMap = new Map(); // id -> { id, text, chars, lines, estTokens, preview }
  const PASTE_CHIP_MAX_CHARS = 6000;
  const PASTE_CHIP_MAX_LINES = 120;
  let _lastRichRange = null;

  function allocAttachSeq() {
    return nextAttachSeq++;
  }

  function getLastRichRange() {
    return _lastRichRange;
  }

  function setLastRichRange(r) {
    _lastRichRange = r;
  }

  function saveRichCaret() {
    const ed = $("input");
    const sel = window.getSelection();
    if (ed && sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (ed.contains(r.commonAncestorContainer)) {
        _lastRichRange = r.cloneRange();
      }
    }
  }

  function formatFileSize(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  function pickFileIcon(name, mimeType = "") {
    const n = String(name || "").toLowerCase();
    const m = String(mimeType || "").toLowerCase();
    if (n.endsWith(".pdf") || m.includes("pdf")) return "📕";
    if (n.endsWith(".zip") || n.endsWith(".rar") || n.endsWith(".7z") || n.endsWith(".tar") || n.endsWith(".gz")) return "🗜️";
    if (n.endsWith(".csv") || n.endsWith(".xlsx") || n.endsWith(".xls")) return "📊";
    if (n.endsWith(".py") || n.endsWith(".js") || n.endsWith(".ts") || n.endsWith(".html") || n.endsWith(".css") || n.endsWith(".json") || n.endsWith(".yaml") || n.endsWith(".yml") || n.endsWith(".sh") || n.endsWith(".ps1")) return "💻";
    if (n.endsWith(".md") || n.endsWith(".txt") || n.endsWith(".log") || m.startsWith("text/")) return "📄";
    if (m.startsWith("audio/") || n.endsWith(".mp3") || n.endsWith(".wav") || n.endsWith(".m4a")) return "🎵";
    if (m.startsWith("video/") || n.endsWith(".mp4") || n.endsWith(".webm") || n.endsWith(".mov")) return "🎬";
    return "📎";
  }

  function hasNonEmptyTextFast(root) {
    // Fast short-circuit check without copying huge textContent strings on every keystroke
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      for (let ch = n.firstChild; ch; ch = ch.nextSibling) {
        if (ch.nodeType === Node.TEXT_NODE) {
          const v = ch.nodeValue;
          if (v) {
            for (let i = 0; i < v.length; i++) {
              const c = v.charCodeAt(i);
              if (c !== 0x200B && c !== 0x20 && c !== 0x09 && c !== 0x0A && c !== 0x0D && c !== 0xA0) {
                return true;
              }
            }
          }
        } else if (ch.nodeType === Node.ELEMENT_NODE) {
          if (ch.classList?.contains("rich-img-chip") || ch.classList?.contains("rich-file-chip") || ch.classList?.contains("rich-quote-chip") || ch.classList?.contains("rich-video-chip") || ch.classList?.contains("rich-paste-chip") || ch.classList?.contains("qa-card") || ch.classList?.contains("rich-pin-card")) {
            return true;
          }
          if (ch.firstChild) stack.push(ch);
        }
      }
    }
    return false;
  }

  function syncRichEmpty() {
    const ed = $("input");
    if (!ed) return;
    const hasContent = hasNonEmptyTextFast(ed);
    ed.classList.toggle("is-empty", !hasContent);
    // Prune any quote entries removed via Backspace/Delete in contenteditable
    window.QuoteAnnotatorUI?.pruneDetached?.();
    if (richQuotesMap.size > 0) {
      const liveQuoteIds = new Set(
        Array.from(ed.querySelectorAll(".rich-quote-chip")).map((n) => Number(n.dataset.quoteId || 0))
      );
      let pruned = false;
      for (const id of Array.from(richQuotesMap.keys())) {
        if (!liveQuoteIds.has(id)) {
          richQuotesMap.delete(id);
          pruned = true;
        }
      }
      if (pruned && typeof window.syncReplyTargetHighlights === "function") {
        window.syncReplyTargetHighlights();
      }
    }
    if (richPastesMap.size > 0) {
      const livePasteIds = new Set(
        Array.from(ed.querySelectorAll(".rich-paste-chip")).map((n) => Number(n.dataset.pasteId || 0))
      );
      for (const id of Array.from(richPastesMap.keys())) {
        if (!livePasteIds.has(id)) richPastesMap.delete(id);
      }
    }
  }

  function insertNodeAtRichCursor(chip) {
    const ed = $("input");
    if (!ed) return;
    const sel = window.getSelection();
    let range = null;

    // IMPORTANT: Capture selection BEFORE ed.focus()!
    // Calling ed.focus() when focus was outside #input (e.g. clicking "↩ 加入批註" after
    // selecting text in chat) causes Chrome to reset selection to offset 0 (start of input).
    const isValidOuterRange = (r) => {
      if (!r || !ed.contains(r.commonAncestorContainer)) return false;
      const anc = r.commonAncestorContainer.nodeType === 1
        ? r.commonAncestorContainer
        : r.commonAncestorContainer.parentElement;
      if (anc && anc.closest(".qa-card, .rich-pin-card, .rich-img-chip, .rich-file-chip, .rich-quote-chip, .rich-video-chip, .rich-paste-chip")) {
        return false;
      }
      return true;
    };

    if (document.activeElement === ed && sel && sel.rangeCount > 0) {
      const cur = sel.getRangeAt(0);
      if (isValidOuterRange(cur)) range = cur.cloneRange();
    }
    if (!range && _lastRichRange && isValidOuterRange(_lastRichRange)) {
      range = _lastRichRange.cloneRange();
    }
    if (!range) {
      // If user was last typing inside a quote card note, insert right after that card
      const activeNote = window.QuoteAnnotatorUI?.getActiveNoteInput?.();
      const activeCard = activeNote?.closest?.(".qa-card");
      if (activeCard && ed.contains(activeCard)) {
        const r = document.createRange();
        r.setStartAfter(activeCard);
        r.collapse(true);
        range = r;
      }
    }

    ed.focus();
    let inserted = false;
    if (range && sel) {
      range.deleteContents();
      const spacer = document.createTextNode("\u200B");
      range.insertNode(spacer);
      range.insertNode(chip);
      range.setStartAfter(spacer);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      _lastRichRange = range.cloneRange();
      inserted = true;
    }
    if (!inserted) {
      ed.appendChild(chip);
      const spacer = document.createTextNode("\u200B");
      ed.appendChild(spacer);
      if (sel) {
        const r = document.createRange();
        r.setStartAfter(spacer);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        _lastRichRange = r.cloneRange();
      }
    }
    syncRichEmpty();
  }

  function insertRichQuoteChip(item) {
    const ed = $("input");
    if (!ed) return;
    const isFwd = item.kind === "forward";
    const chip = document.createElement("span");
    chip.className = "rich-quote-chip" + (isFwd ? " is-forward" : "");
    chip.contentEditable = "false";
    chip.dataset.quoteId = String(item.id);
    chip.title = `${isFwd ? "轉發自" : "回覆"} ${item.headerTag}（點擊${item.targetEl ? "跳回原訊息" : "預覽全文"}）\n\n${item.fullQuote.slice(0, 600)}`;

    const icon = document.createElement("span");
    icon.className = "rqc-icon";
    icon.textContent = isFwd ? "↪" : "↩";

    const info = document.createElement("span");
    info.className = "rqc-info";
    const hd = document.createElement("span");
    hd.className = "rqc-head";
    hd.textContent = `${isFwd ? "轉發" : "回覆"} · ${item.headerTag}`;
    const pv = document.createElement("span");
    pv.className = "rqc-preview";
    pv.textContent = item.preview.length > 44 ? item.preview.slice(0, 44) + "…" : item.preview;
    info.append(hd, pv);

    chip.onclick = (e) => {
      e.stopPropagation();
      if (item.targetEl && document.body.contains(item.targetEl) && typeof window.flashJumpMessage === "function") {
        window.flashJumpMessage(item.targetEl);
      }
    };

    const del = document.createElement("button");
    del.type = "button";
    del.className = "ric-del";
    del.textContent = "×";
    del.title = "移除這條引用";
    del.onclick = (e) => {
      e.stopPropagation();
      richQuotesMap.delete(item.id);
      chip.remove();
      syncRichEmpty();
      if (typeof window.syncReplyTargetHighlights === "function") window.syncReplyTargetHighlights();
      ed.focus();
    };
    chip.append(icon, info, del);
    insertNodeAtRichCursor(chip);
  }

  function insertRichImageChip(att) {
    const ed = $("input");
    if (!ed) return;
    const chip = document.createElement("span");
    chip.className = "rich-img-chip";
    chip.contentEditable = "false";
    chip.dataset.imgId = String(att.id);
    const img = document.createElement("img");
    img.src = att.dataUrl;
    img.alt = `圖片 #${att.id}`;
    img.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.openLightbox === "function") window.openLightbox(att.dataUrl);
    };
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ric-del";
    del.textContent = "×";
    del.title = "移除這張圖片";
    del.onclick = (e) => {
      e.stopPropagation();
      richImagesMap.delete(att.id);
      chip.remove();
      syncRichEmpty();
      ed.focus();
    };
    chip.append(img, del);
    insertNodeAtRichCursor(chip);
  }

  function insertRichFileChip(att) {
    const ed = $("input");
    if (!ed) return null;
    const chip = document.createElement("span");
    chip.className = "rich-file-chip uploading" + (att.guarded ? " is-guarded" : "");
    chip.contentEditable = "false";
    chip.dataset.fileId = String(att.id);
    chip.title = `${att.name} (${formatFileSize(att.size)})`;

    const icon = document.createElement("span");
    icon.className = "rfc-icon";
    icon.textContent = att.guarded ? "🛡️" : pickFileIcon(att.name, att.mimeType);

    const info = document.createElement("span");
    info.className = "rfc-info";
    const nm = document.createElement("span");
    nm.className = "rfc-name";
    nm.textContent = att.name;
    const meta = document.createElement("span");
    meta.className = "rfc-meta";
    meta.textContent = `⏳ 串流落地中… (${formatFileSize(att.size)})`;
    info.append(nm, meta);

    chip.onclick = (e) => {
      e.stopPropagation();
      if (att.path && window.V07 && window.V07.openFilePreview) {
        window.V07.openFilePreview(att.path);
      }
    };

    let forceBtn = null;
    if (att.guarded && att.rawFile && att.size <= 10 * 1024 * 1024) {
      forceBtn = document.createElement("button");
      forceBtn.type = "button";
      forceBtn.className = "rfc-force-btn";
      forceBtn.textContent = "⚡直傳";
      forceBtn.title = "強制改為直接塞進視覺上下文（可能消耗較多額度）";
      forceBtn.onclick = (e) => {
        e.stopPropagation();
        const f = att.rawFile;
        richFilesMap.delete(att.id);
        chip.remove();
        syncRichEmpty();
        addImageFile(f);
      };
    }

    const del = document.createElement("button");
    del.type = "button";
    del.className = "ric-del";
    del.textContent = "×";
    del.title = "移除這個檔案";
    del.onclick = (e) => {
      e.stopPropagation();
      richFilesMap.delete(att.id);
      chip.remove();
      syncRichEmpty();
      ed.focus();
    };
    if (forceBtn) chip.append(icon, info, forceBtn, del);
    else chip.append(icon, info, del);
    insertNodeAtRichCursor(chip);
    return { chip, meta };
  }

  function estimatePasteStats(text) {
    const chars = text.length;
    let lines = 1;
    for (let i = 0; i < chars; i++) {
      if (text.charCodeAt(i) === 10) lines++;
    }
    // Sample up to 60k chars for instant CJK ratio & token estimate (O(1) bounded)
    const sampleLen = Math.min(chars, 60000);
    let cjk = 0;
    for (let i = 0; i < sampleLen; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x4E00 && code <= 0x9FFF) cjk++;
    }
    const cjkRatio = sampleLen > 0 ? cjk / sampleLen : 0;
    const estCjk = Math.round(chars * cjkRatio);
    const estOther = Math.max(0, chars - estCjk);
    const estTokens = Math.max(1, Math.round(estCjk * 0.8 + estOther / 3.5));
    const headRaw = text.slice(0, 240).replace(/\s+/g, " ").trim();
    const preview = headRaw.length > 48 ? headRaw.slice(0, 48) + "…" : (headRaw || "(空白內容)");
    return { chars, lines, estTokens, preview };
  }

  function insertTextNodeAtRichCursor(str) {
    const ed = $("input");
    if (!ed || !str) return;
    const sel = window.getSelection();
    let range = null;
    const isValidOuter = (r) => {
      if (!r || !ed.contains(r.commonAncestorContainer)) return false;
      const anc = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
      return !(anc && anc.closest(".qa-card, .rich-pin-card, .rich-img-chip, .rich-file-chip, .rich-quote-chip, .rich-video-chip, .rich-paste-chip"));
    };
    if (document.activeElement === ed && sel && sel.rangeCount > 0) {
      const cur = sel.getRangeAt(0);
      if (isValidOuter(cur)) range = cur.cloneRange();
    }
    if (!range && _lastRichRange && isValidOuter(_lastRichRange)) {
      range = _lastRichRange.cloneRange();
    }
    const tn = document.createTextNode(str);
    if (range && sel) {
      range.deleteContents();
      range.insertNode(tn);
      range.setStartAfter(tn);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      _lastRichRange = range.cloneRange();
    } else {
      ed.appendChild(tn);
      if (sel) {
        const r = document.createRange();
        r.setStartAfter(tn);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        _lastRichRange = r.cloneRange();
      }
    }
  }

  function openPastePreviewModal(item, chipEl) {
    let modal = $("pastePreviewModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "pastePreviewModal";
      modal.className = "paste-preview-modal";
      modal.innerHTML =
        `<div class="ppm-backdrop"></div>` +
        `<div class="ppm-card" role="dialog" aria-modal="true" aria-label="貼上長文預覽與編輯">` +
        `  <div class="ppm-head">` +
        `    <div class="ppm-title-wrap"><span class="ppm-title">📄 貼上長文全文</span><span class="ppm-meta"></span></div>` +
        `    <div class="ppm-acts">` +
        `      <button type="button" class="ppm-btn ppm-copy">📋 複製全文</button>` +
        `      <button type="button" class="ppm-btn ppm-to-file" title="將這段長文轉存成 .txt 檔案附件（適合超大日誌／文件，省雲端上下文）">📁 轉存 .txt 檔案</button>` +
        `      <button type="button" class="ppm-btn ppm-expand" style="display:none">⚡ 展開到輸入框</button>` +
        `      <button type="button" class="ppm-close" aria-label="關閉">✕</button>` +
        `    </div>` +
        `  </div>` +
        `  <div class="ppm-notice">原生純文字引擎直開 100% 完整全文，可直接捲動或修改（修改會自動存回晶片，送出時一字不漏）。</div>` +
        `  <textarea class="ppm-editor" spellcheck="false" wrap="soft"></textarea>` +
        `</div>`;
      document.body.appendChild(modal);
      const close = () => modal.classList.remove("show");
      modal.querySelector(".ppm-backdrop").onclick = close;
      modal.querySelector(".ppm-close").onclick = close;
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && modal.classList.contains("show")) close();
      });
    }
    const metaEl = modal.querySelector(".ppm-meta");
    const editorEl = modal.querySelector(".ppm-editor");
    const copyBtn = modal.querySelector(".ppm-copy");
    const toFileBtn = modal.querySelector(".ppm-to-file");
    const expandBtn = modal.querySelector(".ppm-expand");

    const syncStatsUi = () => {
      metaEl.textContent = `${item.chars.toLocaleString()} 字 · ${item.lines.toLocaleString()} 行 · 約 ${formatCompactCount(item.estTokens)} tok`;
      if (chipEl && chipEl.parentNode) {
        const hd = chipEl.querySelector(".rpc-head");
        const pv = chipEl.querySelector(".rpc-preview");
        if (hd) hd.textContent = `貼上長文 · ${formatCompactCount(item.chars)} 字 · ${item.lines.toLocaleString()} 行`;
        if (pv) pv.textContent = item.preview;
        chipEl.title = `貼上長文（${item.chars.toLocaleString()} 字 · ${item.lines.toLocaleString()} 行 · 約 ${formatCompactCount(item.estTokens)} tok）\n點擊檢視／編輯／複製／轉存 .txt，送出時將 100% 完整附帶原文`;
      }
      if (chipEl && chipEl.parentNode) {
        expandBtn.style.display = "";
      } else {
        expandBtn.style.display = "none";
      }
    };

    // Native <textarea> handles 130K+ chars smoothly without DOM explosion
    editorEl.value = item.text;
    editorEl.scrollTop = 0;
    syncStatsUi();

    let editSyncTimer = null;
    editorEl.oninput = () => {
      item.text = editorEl.value;
      if (editSyncTimer) clearTimeout(editSyncTimer);
      editSyncTimer = setTimeout(() => {
        editSyncTimer = null;
        const st = estimatePasteStats(item.text);
        Object.assign(item, st);
        syncStatsUi();
      }, 220);
    };

    copyBtn.textContent = "📋 複製全文";
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(item.text);
        copyBtn.textContent = "✅ 已複製";
        setTimeout(() => { copyBtn.textContent = "📋 複製全文"; }, 1400);
      } catch {}
    };
    toFileBtn.onclick = () => {
      modal.classList.remove("show");
      const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      const f = new File([item.text], `pasted_${ts}.txt`, { type: "text/plain;charset=utf-8" });
      if (chipEl && chipEl.parentNode) {
        richPastesMap.delete(item.id);
        chipEl.remove();
        syncRichEmpty();
      }
      addAnyFile(f);
    };
    expandBtn.onclick = () => {
      if (!chipEl || !chipEl.parentNode) return;
      modal.classList.remove("show");
      expandPasteChipInline(item, chipEl);
    };
    modal.classList.add("show");
  }

  function expandPasteChipInline(item, chipEl) {
    const ed = $("input");
    if (!ed || !chipEl || !chipEl.parentNode) return;
    // Replace chip with a single flat TextNode (no execCommand / no <div>/<br> explosion)
    const tn = document.createTextNode(item.text);
    chipEl.replaceWith(tn);
    richPastesMap.delete(item.id);
    ed.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const r = document.createRange();
        r.setStart(tn, 0);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        _lastRichRange = r.cloneRange();
      }
    } catch {}
    ed.scrollTop = 0;
    syncRichEmpty();
  }

  function insertRichPasteChip(text) {
    const ed = $("input");
    if (!ed) return null;
    const id = allocAttachSeq();
    const stats = estimatePasteStats(text);
    const item = { id, text, ...stats };
    richPastesMap.set(id, item);

    const chip = document.createElement("span");
    chip.className = "rich-paste-chip";
    chip.contentEditable = "false";
    chip.dataset.pasteId = String(id);
    chip.title = `貼上長文（${stats.chars.toLocaleString()} 字 · ${stats.lines.toLocaleString()} 行 · 約 ${formatCompactCount(stats.estTokens)} tok）\n點擊預覽／複製／轉存 .txt，送出時將 100% 完整附帶原文`;

    const icon = document.createElement("span");
    icon.className = "rpc-icon";
    icon.textContent = "📄";

    const info = document.createElement("span");
    info.className = "rpc-info";
    const hd = document.createElement("span");
    hd.className = "rpc-head";
    hd.textContent = `貼上長文 · ${formatCompactCount(stats.chars)} 字 · ${stats.lines.toLocaleString()} 行`;
    const pv = document.createElement("span");
    pv.className = "rpc-preview";
    pv.textContent = stats.preview;
    info.append(hd, pv);

    chip.onclick = (e) => {
      e.stopPropagation();
      openPastePreviewModal(item, chip);
    };

    const inlineBtn = document.createElement("button");
    inlineBtn.type = "button";
    inlineBtn.className = "rpc-inline-btn";
    inlineBtn.title = "原地展開全文到輸入框（像 AI Studio 的 Inline media，單一文字節點秒開不卡）";
    inlineBtn.setAttribute("aria-label", "原地展開全文到輸入框");
    inlineBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="10" x2="16" y2="10"/><line x1="4" y1="14" x2="20" y2="14"/><line x1="4" y1="18" x2="14" y2="18"/></svg>`;
    inlineBtn.onclick = (e) => {
      e.stopPropagation();
      expandPasteChipInline(item, chip);
    };

    const del = document.createElement("button");
    del.type = "button";
    del.className = "ric-del";
    del.textContent = "×";
    del.title = "移除這段貼上長文";
    del.onclick = (e) => {
      e.stopPropagation();
      richPastesMap.delete(id);
      chip.remove();
      syncRichEmpty();
      ed.focus();
    };

    chip.append(icon, info, inlineBtn, del);
    insertNodeAtRichCursor(chip);
    return item;
  }

  function insertPlainTextFast(rawText) {
    const text = String(rawText ?? "").replace(/\r\n?/g, "\n");
    if (!text) return { mode: "empty", chars: 0 };
    // Fast line-count check (short-circuit once exceeding threshold)
    let overLines = false;
    if (text.length <= PASTE_CHIP_MAX_CHARS) {
      let nl = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10 && ++nl > PASTE_CHIP_MAX_LINES) {
          overLines = true;
          break;
        }
      }
    }
    if (text.length > PASTE_CHIP_MAX_CHARS || overLines) {
      const item = insertRichPasteChip(text);
      return { mode: "chip", chars: text.length, item };
    }
    insertTextNodeAtRichCursor(text);
    syncRichEmpty();
    saveRichCaret();
    return { mode: "inline", chars: text.length };
  }

  const IMG_DIRECT_MAX_BYTES = 3 * 1024 * 1024;
  const IMG_DIRECT_MAX_EDGE = 3072;
  const IMG_DIRECT_MAX_MP = 6.0;
  const IMG_DIRECT_MAX_ASPECT = 3.5;
  const RAW_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;

  function formatDurationSec(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }

  function formatCompactCount(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return String(v);
  }

  function probeClientImage(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      const done = (res) => {
        try { URL.revokeObjectURL(url); } catch {}
        resolve(res);
      };
      const t = setTimeout(() => done({}), 2500);
      img.onload = () => {
        clearTimeout(t);
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (w > 0 && h > 0) {
          const mp = Number(((w * h) / 1_000_000).toFixed(2));
          const aspect = Number(Math.max(w / h, h / w).toFixed(2));
          done({ category: "image", width: w, height: h, megapixels: mp, aspectRatio: aspect, orientation: h > w ? "tall" : (w > h ? "wide" : "square") });
        } else {
          done({ category: "image" });
        }
      };
      img.onerror = () => { clearTimeout(t); done({ category: "image" }); };
      img.src = url;
    });
  }

  function probeClientMedia(file, kind) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const el = document.createElement(kind === "audio" ? "audio" : "video");
      el.preload = "metadata";
      const done = (res) => {
        try { URL.revokeObjectURL(url); } catch {}
        resolve(res);
      };
      const t = setTimeout(() => done({ category: kind }), 2500);
      el.onloadedmetadata = () => {
        clearTimeout(t);
        const out = { category: kind };
        if (Number.isFinite(el.duration) && el.duration > 0) {
          out.durationSec = Number(el.duration.toFixed(1));
          out.estTokens = Math.max(1, Math.round(out.durationSec * (kind === "video" ? 102 : 32)));
        }
        if (kind === "video" && el.videoWidth && el.videoHeight) {
          out.width = el.videoWidth;
          out.height = el.videoHeight;
        }
        done(out);
      };
      el.onerror = () => { clearTimeout(t); done({ category: kind }); };
      el.src = url;
    });
  }

  async function probeClientTextFallback(file, isCode) {
    try {
      const sliceBytes = Math.min(file.size, 524288);
      const text = await file.slice(0, sliceBytes).text();
      const scale = sliceBytes > 0 && file.size > sliceBytes ? (file.size / sliceBytes) : 1;
      const lines = Math.round(((text.match(/\n/g) || []).length + 1) * scale);
      const chars = Math.round(text.length * scale);
      const cjk = (text.slice(0, 120000).match(/[\u4e00-\u9fff]/g) || []).length;
      const cjkRatio = cjk / Math.max(1, Math.min(text.length, 120000));
      const estCjk = Math.round(chars * cjkRatio);
      const estOther = Math.max(0, chars - estCjk);
      const estTokens = Math.max(1, Math.round(estCjk * 0.8 + estOther / 3.5));
      const headLines = text.slice(0, 1000).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2);
      return {
        category: isCode ? "code" : "prose",
        encoding: "utf-8",
        lines,
        chars,
        estTokens,
        partialEstimate: file.size > sliceBytes,
        headPreview: headLines.join(" / ").slice(0, 110),
      };
    } catch {
      return { category: isCode ? "code" : "prose" };
    }
  }

  async function uploadFileSmart(file, sid) {
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Session-Id": encodeURIComponent(sid || "shared"),
      "X-File-Name": encodeURIComponent(file.name || "attachment.bin"),
      "X-File-Mime": encodeURIComponent(file.type || "application/octet-stream"),
    };
    const csrf = getCsrfToken();
    if (csrf) headers["X-AGY-Token"] = csrf;
    const rawRes = await fetch("/api/upload/raw", { method: "POST", headers, body: file });
    if (rawRes.status === 404 && file.size <= 20 * 1024 * 1024) {
      // Graceful fallback if running server hasn't restarted yet
      const b64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => {
          const s = String(r.result || "");
          const idx = s.indexOf(",");
          resolve(idx >= 0 ? s.slice(idx + 1) : "");
        };
        r.onerror = () => reject(new Error("讀取本機檔案失敗"));
        r.readAsDataURL(file);
      });
      if (typeof window.api === "function") {
        return window.api("/api/upload", {
          sessionId: sid || "shared",
          name: file.name || "attachment.bin",
          mimeType: file.type || "application/octet-stream",
          dataBase64: b64,
        });
      }
      throw new Error("window.api 尚未就緒");
    }
    const data = await rawRes.json();
    if (!rawRes.ok || data.ok === false) throw new Error(data.error || `HTTP ${rawRes.status}`);
    return data;
  }

  function buildChipMetaLabel(att) {
    const m = { ...(att.clientMeta || {}), ...(att.probe || {}) };
    const parts = [formatFileSize(att.size)];
    if (m.width && m.height) parts.push(`${m.width}×${m.height}`);
    if (m.aspectRatio && m.aspectRatio > IMG_DIRECT_MAX_ASPECT && !m.estSlices) parts.push(`1:${m.aspectRatio}`);
    if (m.durationSec) parts.push(formatDurationSec(m.durationSec));
    if (m.lines) parts.push(`${m.lines.toLocaleString()}行`);
    if (m.estPages) parts.push(`約${m.estPages}頁${m.pdfType === "image_only" ? "·純圖PDF" : ""}`);
    if (att.guarded && m.estSlices && m.estSliceTokens) {
      parts.push(`切${m.estSlices}段 ~${formatCompactCount(m.estSliceTokens)} tok`);
    } else if (m.estTokens) {
      parts.push(`~${formatCompactCount(m.estTokens)} tok`);
    }
    return parts.join(" · ");
  }

  function serializeFileAttachment(att) {
    const cleanPath = String(att.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const m = { ...(att.clientMeta || {}), ...(att.probe || {}) };
    const cat = m.category || "other";
    const icon = pickFileIcon(att.name, att.mimeType);
    const fileLink = `[${icon} ${att.name}](file:///${cleanPath})`;
    const isLargeText = (cat === "code" || cat === "prose") && (att.size >= 15360 || (m.lines || 0) >= 400);
    const shouldGuardCard = Boolean(
      att.guarded
      || cat === "video"
      || cat === "audio"
      || cat === "pdf"
      || isLargeText
      || att.size >= 2 * 1024 * 1024
    );

    if (!shouldGuardCard) {
      const extra = [];
      extra.push(formatFileSize(att.size));
      if (m.lines) extra.push(`${m.lines} 行`);
      if (m.estTokens) extra.push(`~${formatCompactCount(m.estTokens)} tok`);
      return `[${icon} ${att.name} (${extra.join(" · ")})](file:///${cleanPath})`;
    }

    let title = "檔案防呆落地";
    const specs = [att.mimeType || m.ext || "file", formatFileSize(att.size)];
    const lines = [];

    const modelProf = typeof window.getActiveModelProfile === "function"
      ? window.getActiveModelProfile()
      : { isLocal: String(window.state?.sessionId || "").startsWith("local:"), is1M: false, pdfBatchPages: 8 };
    const isLocalChat = Boolean(modelProf.isLocal);
    const hasLocalLlm = Boolean(
      window.UiSettings
      && typeof window.UiSettings.isModuleEnabled === "function"
      && window.UiSettings.isModuleEnabled("localLlm")
    );
    if (att.guarded || cat === "image") {
      title = "檔案防呆落地｜大圖／異常解析度未直塞視覺上下文";
      if (m.width && m.height) {
        specs.push(`${m.width} × ${m.height} px`);
        if (m.aspectRatio) {
          const ratioTxt = m.orientation === "tall" ? `1:${m.aspectRatio}` : `${m.aspectRatio}:1`;
          specs.push(`長寬比 ${ratioTxt}`);
        }
        if (m.megapixels) specs.push(`${m.megapixels} MP`);
      }
      const longEdge = Math.max(m.width || 0, m.height || 0);
      const estSlices = m.estSlices || (longEdge > 3072 ? Math.max(2, Math.ceil(longEdge / 2200)) : 0);
      if (!isLocalChat) {
        if (estSlices) {
          specs.push(`建議切 ${estSlices} 段 (約 ~${formatCompactCount(estSlices * 1120)} tok，AGY Default 1,120/張)`);
        } else {
          specs.push("單張縮圖約 ~1.1K tok (AGY Default 1,120/張)");
        }
      }
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      if (att.guardReasons && att.guardReasons.length) {
        lines.push(`- 觸發原因：${att.guardReasons.join("、")}`);
      }
      if (isLocalChat) {
        lines.push(`- 處理提示：本地模型請直接呼叫 \`view_image\` 檢視（支援 \`paths\` 批次）；若為超長截圖看不清小字，再切段檢視。`);
      } else {
        const sliceCmd = estSlices
          ? "`agy_webui/media_prep.py img-slice` 切段（每段 ~2200px 含重疊防斬字）"
          : "`agy_webui/media_prep.py img-resize` 縮圖至合適解析度";
        lines.push(`- 處理提示：請勿直接整張 read_file；建議呼叫 ${sliceCmd} 再分批檢視。`);
      }
    } else if (cat === "video" || cat === "audio") {
      title = cat === "video" ? "檔案防呆落地｜影片媒體" : "檔案防呆落地｜音訊媒體";
      const dur = Number(m.durationSec || 0);
      if (m.width && m.height) specs.push(`${m.width} × ${m.height} px`);
      if (dur > 0) specs.push(`時長 ${formatDurationSec(dur)} (${dur}s)`);
      if (m.fps) specs.push(`${m.fps} fps`);
      if (m.videoCodec) specs.push(`影像 ${m.videoCodec}`);
      if (m.hasAudio) specs.push(`音軌 ${m.audioCodec || "有"}`);
      if (m.hasSubtitles) specs.push(m.hasTextSubtitles ? `內嵌軟字幕 (${m.subtitleCount || 1}軌)` : `內嵌圖片字幕 (${m.subtitleCount || 1}軌)`);
      if (m.bitrateKbps) specs.push(`${m.bitrateKbps} kbps`);
      if (m.estTokens && !isLocalChat) {
        specs.push(
          cat === "video"
            ? `AGY Default 直看約 ~${formatCompactCount(m.estTokens)} tok (70/幀＋音軌)`
            : `直聽約 ~${formatCompactCount(m.estTokens)} tok (32/秒)`
        );
      }
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      const ffmpegNote = m.ffmpegPath ? `（本機 ffmpeg：\`${m.ffmpegPath}\`）` : "";
      if (cat === "video") {
        if (isLocalChat) {
          lines.push(`- 處理提示：本地模型請直接呼叫內建 \`inspect_video(path=..., action='pack')\` 取得 4×3 帶時間戳總覽圖與純文字逐字稿，再按需用 \`sheet\`／\`burst\`／\`frame\` 放大細節。`);
        } else if (dur > 0 && dur <= 120) {
          lines.push(`- 處理提示：短片在 AGY Default 下極省（~6K/分），可直接 read_file 觀看；若需辨識細小字幕／程式碼，請用 \`agy_webui/media_prep.py video-frame --at <秒數> --crop <象限或x,y,w,h>\` 截 1:1 靜態圖（清晰度由 70 躍升至 1,120 tok/張），快速動作拆解可用 \`video-burst\`${ffmpegNote}。`);
        } else {
          const lenLabel = dur > 120 && dur <= 300 ? "中等片長" : "長片請勿整支直接 read_file";
          const txt2pngHint = hasLocalLlm
            ? "（雲端可轉 1584 省額度圖；本地模型 改讀純文字）"
            : "（可轉 1584 省額度圖）";
          lines.push(`- 處理提示：${lenLabel}；建議先跑 \`agy_webui/media_prep.py video-pack <檔> --out-dir <暫存> --asr --txt2png\` 一次產出「4×3 帶時間戳總覽圖 (1,120 tok)＋軟字幕或本地 CPU 聽寫逐字稿${txt2pngHint}＋輕量音軌」；再依需要選刀：\`video-sheet --mode scene\`（換頁去重）、\`video-burst\`（連拍）、\`video-frame --crop\`（1:1 局部放大）或 \`video-clip\`${ffmpegNote}。`);
        }
      } else {
        if (isLocalChat) {
          lines.push(`- 處理提示：本地模型可呼叫 \`inspect_video(path=..., action='asr')\` 取得純文字逐字稿分析。`);
        } else if (dur > 0 && dur <= 300) {
          lines.push(`- 處理提示：音訊不長（~1.9K/分），可直接 read_file 聆聽分析${ffmpegNote}。`);
        } else {
          lines.push(`- 處理提示：長音訊建議先分段或擷取重點時間區間再分析${ffmpegNote}。`);
        }
      }
    } else if (cat === "code") {
      const extLower = String(m.ext || "").toLowerCase();
      const nameLower = String(att.name || "").toLowerCase();
      const mimeLower = String(att.mimeType || "").toLowerCase();
      const isVisualMarkup = extLower === ".html" || extLower === ".htm" || extLower === ".svg"
        || nameLower.endsWith(".html") || nameLower.endsWith(".htm") || nameLower.endsWith(".svg")
        || mimeLower.includes("html") || mimeLower.includes("svg");
      title = isVisualMarkup ? "檔案防呆落地｜大型 HTML／SVG 互動檔案" : "檔案防呆落地｜大型程式碼／結構化檔案";
      if (m.encoding) specs.push(m.encoding);
      if (m.lines) specs.push(`${m.partialEstimate ? "約 " : ""}${m.lines.toLocaleString()} 行`);
      if (m.chars) specs.push(`${m.partialEstimate ? "約 " : ""}${formatCompactCount(m.chars)} 字元`);
      if (m.estTokens) specs.push(`估計 ~${formatCompactCount(m.estTokens)} tokens`);
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      if (m.headPreview) lines.push(`- 開頭預覽：${m.headPreview}`);
      if (isLocalChat) {
        lines.push("- 處理提示：本地模型 0 雲端額度，請直接用 `search_files` 定位或 `read_file` 分段讀取原始純文字（無須轉圖）。");
      } else if (isVisualMarkup) {
        lines.push(hasLocalLlm
          ? "- 處理提示：若為互動報告／架構圖表，建議優先交本地模型（0 雲端額度）摘要結構，或以 CDP／VisualPack 渲染成 1–3 張 1584 視覺圖（約 ~1.1K–3.4K tok）快速總覽；僅於需精準 `edit_file` 修改源碼時，再以程式檢索或 `agy_webui/media_prep.py text-split` 精讀目標區段。"
          : "- 處理提示：若為互動報告／架構圖表，建議以瀏覽器截圖／VisualPack 渲染成 1–3 張 1584 視覺圖（約 ~1.1K–3.4K tok）快速總覽；僅於需精準 `edit_file` 修改源碼時，再以程式檢索或 `agy_webui/media_prep.py text-split` 精讀目標區段。");
      } else {
        lines.push(hasLocalLlm
          ? "- 處理提示：建議優先交本地模型（0 雲端額度）定位區段或程式檢索；若僅需快速總覽整體架構（暫不逐字修改），可接受先花 ~2K–4K tok 做視覺壓縮／OCR 總覽；凡需精準 `edit_file` 或核對符號縮排時，務必切回 `read_file` 或 `agy_webui/media_prep.py text-split` 精讀原始字元。"
          : "- 處理提示：建議先以程式檢索定位目標區段；若僅需快速總覽整體架構（暫不逐字修改），可接受先花 ~2K–4K tok 做視覺壓縮／OCR 總覽；凡需精準 `edit_file` 或核對符號縮排時，務必切回 `read_file` 或 `agy_webui/media_prep.py text-split` 精讀原始字元。");
      }
    } else if (cat === "prose") {
      title = "檔案防呆落地｜大型敘事／對話文本";
      if (m.encoding) specs.push(m.encoding);
      if (m.lines) specs.push(`${m.partialEstimate ? "約 " : ""}${m.lines.toLocaleString()} 行`);
      if (m.chars) specs.push(`${m.partialEstimate ? "約 " : ""}${formatCompactCount(m.chars)} 字`);
      if (m.estTokens) specs.push(`估計 ~${formatCompactCount(m.estTokens)} tokens`);
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      if (m.headPreview) lines.push(`- 開頭預覽：${m.headPreview}`);
      if (isLocalChat) {
        lines.push("- 處理提示：本地模型 0 雲端額度，請直接用 `read_file` 分段讀取原始純文字（切勿將純文字轉成圖片閱讀）。");
      } else {
        lines.push(hasLocalLlm
          ? "- 處理提示：建議優先交本地模型（0 雲端額度）純文字探勘目錄，或用 `agy_webui/media_prep.py text-split` 依章節切塊精讀；若為長篇小說／對話且由 Gemini 強 ViT 壓縮閱讀，請轉單張 PNG/JPG（1,120 tok/張滿血），切勿包成 PDF（AGY 鎖 560/頁會變糊），亦勿將視覺壓縮圖交給 Strata。"
          : "- 處理提示：建議用 `agy_webui/media_prep.py text-split` 依章節切塊精讀；若為長篇小說／對話且由多模態視覺壓縮閱讀，請轉單張 PNG/JPG（1,120 tok/張滿血），切勿包成 PDF（解析度會折半變糊）。");
      }
    } else if (cat === "pdf") {
      const isImgPdf = m.pdfType === "image_only";
      if (isLocalChat) {
        title = isImgPdf ? "檔案防呆落地｜圖片型 PDF（支援 view_pdf 批次閱讀）" : "檔案防呆落地｜PDF 文件";
      } else {
        title = isImgPdf ? "檔案防呆落地｜純圖片 PDF（AGY 解析度折半警示）" : "檔案防呆落地｜PDF 文件";
      }
      if (m.estPages) specs.push(`約 ${m.estPages}${m.pagesPartial ? "+" : ""} 頁`);
      if (m.pdfType === "image_only") specs.push("純圖片掃描／轉檔 PDF（無文字層）");
      else if (m.pdfType === "mixed") specs.push("圖文混合 PDF");
      else if (m.pdfType === "text") specs.push("文字型 PDF");
      if (m.estTokens && !isLocalChat) specs.push(`AGY Default 約 ~${formatCompactCount(m.estTokens)} tok (560/頁)`);
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      if (isLocalChat) {
        const batchN = modelProf.pdfBatchPages || 8;
        if (isImgPdf) {
          lines.push(`- 處理提示：請直接呼叫內建 \`view_pdf(path=..., start_page=1)\` 批次翻頁閱讀（單批最多 ${batchN} 頁，自動快取抽頁，無須手動跑 \`pdf-extract\`）。`);
        } else {
          lines.push(`- 處理提示：若含圖片／掃描頁請直接呼叫 \`view_pdf(path=..., start_page=1)\` 批次閱讀（單批最多 ${batchN} 頁）；純文字頁可依需求分段讀取。`);
        }
      } else if (isImgPdf) {
        lines.push("- 處理提示：⚠️ 純圖片 PDF 在 AGY CLI 預設僅配 560 tok/頁（為單張圖一半），細小文字易模糊；建議用 `agy_webui/media_prep.py pdf-extract` 抽出單張 PNG/JPG（享 1,120 tok/張滿血清晰度）再分批檢視！");
      } else {
        lines.push("- 處理提示：建議先確認目標頁碼範圍分段讀取，避免一次吃滿上下文（若含高密度小字掃描頁，亦可用 `agy_webui/media_prep.py pdf-extract` 抽原圖看 1,120 tok 滿血清晰度）。");
      }
    } else {
      title = "檔案防呆落地｜大型檔案";
      lines.push(`- 檔案：${fileLink}`);
      lines.push(`- 規格：${specs.join(" · ")}`);
      lines.push("- 處理提示：檔案已落地至本機暫存，請依檔案格式選用適當工具讀取。");
    }

    return `[🛡️ ${title}]\n${lines.join("\n")}\n[/🛡️]`;
  }

  function addImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const base64 = dataUrl.split(",")[1];
      const id = nextAttachSeq++;
      const att = { id, mimeType: file.type || "image/png", data: base64, dataUrl };
      richImagesMap.set(id, att);
      insertRichImageChip(att);
    };
    reader.readAsDataURL(file);
  }

  async function addAttachedFile(file, opts = {}) {
    if (!file) return;
    if (file.size > RAW_UPLOAD_MAX_BYTES) {
      alert(`檔案「${file.name}」大小為 ${formatFileSize(file.size)}，超過單檔 500 MB 上限。`);
      return;
    }
    const id = nextAttachSeq++;
    const att = {
      id,
      name: file.name || "attachment.bin",
      size: file.size || 0,
      mimeType: file.type || "application/octet-stream",
      path: "",
      uploading: true,
      error: "",
      guarded: Boolean(opts.guarded),
      guardReasons: Array.isArray(opts.guardReasons) ? opts.guardReasons : [],
      clientMeta: opts.clientMeta || {},
      probe: null,
      rawFile: opts.rawFile || null,
    };
    richFilesMap.set(id, att);
    const refs = insertRichFileChip(att);

    try {
      const res = await uploadFileSmart(file, window.state?.sessionId || "shared");
      att.uploading = false;
      att.path = res.path;
      att.name = res.name || att.name;
      att.size = res.size ?? att.size;
      att.probe = res.probe || null;
      if (refs) {
        refs.chip.classList.remove("uploading");
        const profNow = typeof window.getActiveModelProfile === "function"
          ? window.getActiveModelProfile()
          : { isLocal: String(window.state?.sessionId || "").startsWith("local:"), pdfBatchPages: 8 };
        if (att.probe && att.probe.pdfType === "image_only" && !profNow.isLocal) {
          refs.chip.classList.add("is-guarded");
        }
        const metaLabel = buildChipMetaLabel(att);
        refs.meta.textContent = metaLabel;
        const pdfWarn = att.probe && att.probe.pdfType === "image_only"
          ? (profNow.isLocal
              ? `\n提示：本地模型可直接用 view_pdf 批次閱讀（單批最多 ${profNow.pdfBatchPages || 8} 頁）`
              : "\n提示：純圖片 PDF 在 AGY CLI 預設僅 560 tok/頁，可由 AI 用 media_prep.py pdf-extract 抽原圖看 1,120 tok 滿血清晰度")
          : "";
        const reasonLine = att.guardReasons.length ? `\n防呆原因：${att.guardReasons.join("、")}` : "";
        refs.chip.title = `${att.name} (${metaLabel})${reasonLine}${pdfWarn}\n${att.path}`;
      }
    } catch (err) {
      att.uploading = false;
      att.error = err.message || "上傳失敗";
      if (refs) {
        refs.chip.classList.remove("uploading");
        refs.chip.classList.add("is-error");
        refs.meta.textContent = `❌ ${att.error}`;
      }
      if (typeof window.log === "function") window.log(`[upload] ${att.name}: ${att.error}`);
    }
  }

  async function addAnyFile(file) {
    if (!file) return;
    if (file.size > RAW_UPLOAD_MAX_BYTES) {
      alert(`檔案「${file.name}」大小為 ${formatFileSize(file.size)}，超過單檔 500 MB 上限。`);
      return;
    }
    const fname = file.name || "";
    const mtype = (file.type || "").toLowerCase();
    const isImg = mtype.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|tif|tiff)$/i.test(fname);
    if (isImg) {
      const meta = await probeClientImage(file);
      const reasons = [];
      if (file.size > IMG_DIRECT_MAX_BYTES) reasons.push(`檔案 > 3 MB (${formatFileSize(file.size)})`);
      if (meta.width && meta.height) {
        if (Math.max(meta.width, meta.height) > IMG_DIRECT_MAX_EDGE) reasons.push(`單邊 > ${IMG_DIRECT_MAX_EDGE} px (${meta.width}×${meta.height})`);
        if ((meta.megapixels || 0) > IMG_DIRECT_MAX_MP) reasons.push(`總像素 > ${IMG_DIRECT_MAX_MP} MP (${meta.megapixels} MP)`);
        if ((meta.aspectRatio || 0) > IMG_DIRECT_MAX_ASPECT) reasons.push(`異常長寬比 > ${IMG_DIRECT_MAX_ASPECT}:1 (${meta.orientation === "tall" ? "1:" + meta.aspectRatio : meta.aspectRatio + ":1"})`);
      }
      if (reasons.length > 0) {
        addAttachedFile(file, { guarded: true, guardReasons: reasons, clientMeta: meta, rawFile: file });
      } else {
        addImageFile(file);
      }
      return;
    }
    const isVid = mtype.startsWith("video/") || /\.(mp4|mkv|mov|webm|avi|m4v|flv|wmv|ts)$/i.test(fname);
    const isAud = mtype.startsWith("audio/") || /\.(mp3|wav|m4a|flac|ogg|opus|aac|wma)$/i.test(fname);
    if (
      isVid &&
      (!window.UiSettings?.isModuleEnabled || window.UiSettings.isModuleEnabled("videoPrep")) &&
      window.VideoPrepUI &&
      typeof window.VideoPrepUI.addVideoFile === "function"
    ) {
      const meta = await probeClientMedia(file, "video");
      window.VideoPrepUI.addVideoFile(file, meta);
      return;
    }
    if (isVid || isAud) {
      const meta = await probeClientMedia(file, isVid ? "video" : "audio");
      addAttachedFile(file, { guarded: false, clientMeta: meta });
      return;
    }
    const isCode = /\.(py|js|ts|tsx|jsx|html?|css|scss|jsonl?|ya?ml|toml|xml|sql|sh|ps1|bat|cmd|c|cpp|hpp|h|go|rs|java|kt|cs|php|rb|csv|tsv|log|ini|cfg|conf)$/i.test(fname);
    const isProse = /\.(txt|md|markdown|rst|srt|vtt|lrc)$/i.test(fname) || mtype.startsWith("text/");
    if (isCode || isProse) {
      const meta = await probeClientTextFallback(file, isCode);
      addAttachedFile(file, { guarded: false, clientMeta: meta });
      return;
    }
    addAttachedFile(file, { guarded: false });
  }

  function renderAttachments() {
    syncRichEmpty();
  }

  function clearRichEditor() {
    const ed = $("input");
    if (ed) ed.innerHTML = "";
    richImagesMap.clear();
    richFilesMap.clear();
    richQuotesMap.clear();
    richPastesMap.clear();
    window.QuoteAnnotatorUI?.clearAll?.();
    window.PinnedMessagesUI?.clearPinCards?.();
    _lastRichRange = null;
    if (window.state) window.state.attachments = [];
    nextAttachSeq = 1;
    window.VideoPrepUI?.clearAll?.(false);
    if (typeof window.clearReplyTarget === "function") window.clearReplyTarget();
    syncRichEmpty();
  }

  function extractRichEditor() {
    const ed = $("input");
    const segments = []; // { type: "text", text } | { type: "image", att } | { type: "file", att } | { type: "video", vpId } | { type: "quote", item }
    let stillUploading = false;
    let stillVideoPrepping = false;
    const runningVideoNames = [];
    window.VideoPrepUI?.pruneDetachedChips?.();

    function pushText(t) {
      const clean = String(t || "").replace(/\u200B/g, "");
      if (!clean) return;
      if (segments.length && segments[segments.length - 1].type === "text") {
        segments[segments.length - 1].text += clean;
      } else {
        segments.push({ type: "text", text: clean });
      }
    }

    function walk(node, isTopBlock = false) {
      if (node.nodeType === Node.TEXT_NODE) {
        pushText(node.nodeValue);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.classList?.contains("qa-card")) {
        const qaId = Number(node.dataset.qaId || 0);
        if (qaId) segments.push({ type: "annot", qaId });
        return;
      }
      if (node.classList?.contains("rich-pin-card")) {
        const pinCardId = Number(node.dataset.pinCardId || 0);
        if (pinCardId) segments.push({ type: "pinRef", pinCardId });
        return;
      }
      if (node.classList?.contains("rich-quote-chip")) {
        const id = Number(node.dataset.quoteId || 0);
        const item = richQuotesMap.get(id);
        if (item) segments.push({ type: "quote", item });
        return;
      }
      if (node.classList?.contains("rich-paste-chip")) {
        const id = Number(node.dataset.pasteId || 0);
        const item = richPastesMap.get(id);
        if (item && item.text) pushText(item.text);
        return;
      }
      if (node.classList?.contains("rich-img-chip")) {
        const id = Number(node.dataset.imgId || 0);
        const att = richImagesMap.get(id);
        if (att) segments.push({ type: "image", att });
        return;
      }
      if (node.classList?.contains("rich-file-chip")) {
        const id = Number(node.dataset.fileId || 0);
        const att = richFilesMap.get(id);
        if (att) {
          if (att.uploading) stillUploading = true;
          else if (att.path) segments.push({ type: "file", att });
        }
        return;
      }
      if (node.classList?.contains("rich-video-chip")) {
        const vpId = Number(node.dataset.vpId || 0);
        const vst = window.VideoPrepUI?.getItemState ? window.VideoPrepUI.getItemState(vpId) : null;
        if (vst) {
          if (vst.status === "uploading") stillUploading = true;
          else {
            if (vst.status === "running" || vst.status === "queued") {
              stillVideoPrepping = true;
              runningVideoNames.push(vst.name || "影片");
            }
            if (vst.path) segments.push({ type: "video", vpId });
          }
        }
        return;
      }
      const tag = node.tagName;
      if (tag === "BR") {
        pushText("\n");
        return;
      }
      const isBlock = tag === "DIV" || tag === "P" || tag === "LI";
      if (isBlock && !isTopBlock && segments.length > 0) {
        const prev = segments[segments.length - 1];
        if (!(prev.type === "text" && prev.text.endsWith("\n"))) pushText("\n");
      }
      for (const ch of node.childNodes) walk(ch, false);
    }

    if (ed) {
      for (let i = 0; i < ed.childNodes.length; i++) {
        walk(ed.childNodes[i], i === 0);
      }
    }

    const blocks = [];
    const imgs = [];
    let displayParts = [];
    let imgSeq = 0;
    for (const seg of segments) {
      if (seg.type === "text") {
        const t = seg.text;
        if (t) {
          displayParts.push(t);
          if (t.trim()) blocks.push({ type: "text", text: t });
        }
      } else if (seg.type === "annot") {
        const aBlock = window.QuoteAnnotatorUI?.serializeById ? window.QuoteAnnotatorUI.serializeById(seg.qaId) : "";
        if (aBlock) {
          const padBefore = displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "";
          const chunk = padBefore + aBlock + "\n";
          displayParts.push(chunk);
          if (blocks.length && blocks[blocks.length - 1].type === "text") {
            blocks[blocks.length - 1].text += (blocks[blocks.length - 1].text.endsWith("\n") ? "" : "\n") + aBlock + "\n";
          } else {
            blocks.push({ type: "text", text: aBlock + "\n" });
          }
        }
      } else if (seg.type === "pinRef") {
        const pBlock = window.PinnedMessagesUI?.serializePinCardById ? window.PinnedMessagesUI.serializePinCardById(seg.pinCardId) : "";
        if (pBlock) {
          const padBefore = displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "";
          const chunk = padBefore + pBlock + "\n";
          displayParts.push(chunk);
          if (blocks.length && blocks[blocks.length - 1].type === "text") {
            blocks[blocks.length - 1].text += (blocks[blocks.length - 1].text.endsWith("\n") ? "" : "\n") + pBlock + "\n";
          } else {
            blocks.push({ type: "text", text: pBlock + "\n" });
          }
        }
      } else if (seg.type === "quote") {
        const qBlock = typeof window.serializeQuoteChip === "function" ? window.serializeQuoteChip(seg.item) : "";
        if (qBlock) {
          const padBefore = displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "";
          const chunk = padBefore + qBlock + "\n";
          displayParts.push(chunk);
          if (blocks.length && blocks[blocks.length - 1].type === "text") {
            blocks[blocks.length - 1].text += (blocks[blocks.length - 1].text.endsWith("\n") ? "" : "\n") + qBlock + "\n";
          } else {
            blocks.push({ type: "text", text: qBlock + "\n" });
          }
        }
      } else if (seg.type === "file") {
        const fileBlock = serializeFileAttachment(seg.att);
        const isCard = fileBlock.startsWith("[🛡️ ");
        const padBefore = isCard && displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "";
        const chunk = padBefore + fileBlock + (isCard ? "\n" : "");
        displayParts.push(chunk);
        if (blocks.length && blocks[blocks.length - 1].type === "text") {
          blocks[blocks.length - 1].text += (isCard && !blocks[blocks.length - 1].text.endsWith("\n") ? "\n" : "") + fileBlock + (isCard ? "\n" : "");
        } else {
          blocks.push({ type: "text", text: fileBlock + (isCard ? "\n" : "") });
        }
      } else if (seg.type === "video") {
        const vBlock = window.VideoPrepUI?.serializeItemById ? window.VideoPrepUI.serializeItemById(seg.vpId) : "";
        if (vBlock) {
          const padBefore = displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "";
          displayParts.push(padBefore + vBlock + "\n");
          if (blocks.length && blocks[blocks.length - 1].type === "text") {
            blocks[blocks.length - 1].text += (!blocks[blocks.length - 1].text.endsWith("\n") ? "\n" : "") + vBlock + "\n";
          } else {
            blocks.push({ type: "text", text: vBlock + "\n" });
          }
        }
      } else if (seg.type === "image") {
        imgSeq++;
        const marker = `[圖片#${imgSeq}]`;
        displayParts.push((displayParts.length && !displayParts[displayParts.length - 1].endsWith("\n") ? "\n" : "") + marker + "\n");
        if (blocks.length && blocks[blocks.length - 1].type === "text") {
          blocks[blocks.length - 1].text += (blocks[blocks.length - 1].text.endsWith("\n") ? "" : "\n") + marker;
        } else {
          blocks.push({ type: "text", text: marker });
        }
        blocks.push({ type: "image", mimeType: seg.att.mimeType, data: seg.att.data });
        imgs.push({ id: imgSeq, mimeType: seg.att.mimeType, data: seg.att.data, dataUrl: seg.att.dataUrl });
      }
    }
    const displayText = displayParts.join("").replace(/\n{3,}/g, "\n\n").trim();
    return {
      displayText,
      blocks,
      imgs,
      stillUploading,
      stillVideoPrepping,
      runningVideoNames,
    };
  }

  function blocksToImages(blocks) {
    let seq = 1;
    return (blocks || []).filter((b) => b.type === "image").map((b) => ({ id: seq++, mimeType: b.mimeType, data: b.data }));
  }

  function blocksToText(blocks) {
    return (blocks || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  }

  // Expose top-level API & shared map for zero-diff callers + structured namespace
  window.richQuotesMap = richQuotesMap;
  window.richPastesMap = richPastesMap;
  window.allocAttachSeq = allocAttachSeq;
  window.getLastRichRange = getLastRichRange;
  window.setLastRichRange = setLastRichRange;
  window.saveRichCaret = saveRichCaret;
  window.syncRichEmpty = syncRichEmpty;
  window.insertNodeAtRichCursor = insertNodeAtRichCursor;
  window.insertRichQuoteChip = insertRichQuoteChip;
  window.insertRichPasteChip = insertRichPasteChip;
  window.insertPlainTextFast = insertPlainTextFast;
  window.uploadFileSmart = uploadFileSmart;
  window.serializeFileAttachment = serializeFileAttachment;
  window.addAnyFile = addAnyFile;
  window.renderAttachments = renderAttachments;
  window.clearRichEditor = clearRichEditor;
  window.extractRichEditor = extractRichEditor;
  window.blocksToImages = blocksToImages;
  window.blocksToText = blocksToText;
  window.RichComposerUI = {
    richQuotesMap,
    richPastesMap,
    allocAttachSeq,
    getLastRichRange,
    setLastRichRange,
    saveRichCaret,
    syncRichEmpty,
    insertNodeAtRichCursor,
    insertRichQuoteChip,
    insertRichPasteChip,
    insertPlainTextFast,
    uploadFileSmart,
    serializeFileAttachment,
    addAnyFile,
    renderAttachments,
    clearRichEditor,
    extractRichEditor,
    blocksToImages,
    blocksToText,
  };
})();
