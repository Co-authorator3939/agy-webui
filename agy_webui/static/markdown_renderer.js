/* ============================================================================
 * AGY WebUI — Markdown Renderer & Inline/Code Copy Delegation
 * Extracted from agy_webui/index.html (L1722-L2033)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const SVG_WRAP_ON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3v10"/><path d="M13.5 3v10"/><path d="M5.5 6.5h4a2 2 0 1 1 0 4H7"/><path d="M8.5 9l-1.5 1.5L8.5 12"/></svg>`;
  const SVG_WRAP_OFF = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3v10"/><path d="M13.5 3v10"/><path d="M5.5 8h5.5"/><path d="M9.2 6l2 2-2 2"/></svg>`;

  let _uiBound = false;

  const escHtml = window.AgyCommon.escHtml;

  function buildCodeBlock(code, lang) {
    if (typeof window.buildCodeBlockHtml === "function") {
      return window.buildCodeBlockHtml(code, lang);
    }
    return `<div class="code-wrap"><pre>${escHtml(code)}</pre></div>`;
  }

  function flashCopy(btn, originalText) {
    if (typeof window.flashCopyBtn === "function") {
      window.flashCopyBtn(btn, originalText);
      return;
    }
    btn.textContent = "✓ 已複製";
    setTimeout(() => { btn.textContent = originalText; }, 1200);
  }

  function showInlineCopyToast(targetEl, label = "✓ 已複製") {
    const rect = targetEl.getBoundingClientRect();
    const toast = document.createElement("div");
    toast.className = "inline-copy-toast";
    toast.textContent = label;
    const cx = Math.max(44, Math.min(window.innerWidth - 44, rect.left + rect.width / 2));
    const cy = Math.max(28, rect.top - 4);
    toast.style.left = `${cx}px`;
    toast.style.top = `${cy}px`;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 980);
  }

  function renderInline(raw) {
    let s = escHtml(raw);
    const codeTokens = [];
    // CommonMark multi-backtick inline code scanner (e.g. `` ` `` or ```` ``` ````)
    let outInline = "";
    let pos = 0;
    while (pos < s.length) {
      if (s[pos] === "`") {
        let tickEnd = pos;
        while (tickEnd < s.length && s[tickEnd] === "`") tickEnd++;
        const tickLen = tickEnd - pos;
        let search = tickEnd;
        let matchedAt = -1;
        while (search < s.length) {
          if (s[search] === "\n") break;
          if (s[search] === "`") {
            let closeEnd = search;
            while (closeEnd < s.length && s[closeEnd] === "`") closeEnd++;
            if (closeEnd - search === tickLen) {
              matchedAt = search;
              break;
            }
            search = closeEnd;
            continue;
          }
          search++;
        }
        if (matchedAt >= 0) {
          let codeInner = s.slice(tickEnd, matchedAt);
          if (codeInner.length >= 2 && codeInner.startsWith(" ") && codeInner.endsWith(" ") && /[^ ]/.test(codeInner)) {
            codeInner = codeInner.slice(1, -1);
          }
          const idx = codeTokens.length;
          codeTokens.push(`<code title="點擊複製">${codeInner}</code>`);
          outInline += `\x00C${idx}\x00`;
          pos = matchedAt + tickLen;
          continue;
        }
        outInline += s.slice(pos, tickEnd);
        pos = tickEnd;
        continue;
      }
      outInline += s[pos];
      pos++;
    }
    s = outInline;
    s = s.replace(/!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\((file:\/\/\/(?:[^\n()]|\([^\n()]*\))+|\/api\/file\/raw\?[^\s)]+|[A-Za-z]:[\\/](?:[^\n()]|\([^\n()]*\))+)\)/g, (_, alt, url) => {
      let apiSrc = url;
      let tipPath = alt || "圖片";
      if (url.startsWith("file:///") || /^[A-Za-z]:[\\/]/.test(url)) {
        const isFileUri = url.startsWith("file:///");
        const rawPath = isFileUri ? url.replace(/^file:\/\/\//, "") : url;
        let cleanPath = rawPath;
        if (isFileUri) {
          try { cleanPath = decodeURIComponent(rawPath); } catch {}
        }
        cleanPath = cleanPath.replace(/\\/g, "/");
        if (!/\.(png|jpe?g|webp|gif|svg)$/i.test(cleanPath)) {
          const escPath = escHtml(cleanPath);
          return `<a href="${url}" class="local-file-link" data-path="${escPath}" title="點擊在視窗內預覽檔案：${escPath}">${alt || escPath}</a>`;
        }
        apiSrc = `/api/file/raw?path=${encodeURIComponent(cleanPath)}`;
        tipPath = cleanPath;
      }
      const safeLabel = alt || escHtml(tipPath.split("/").pop() || "圖片");
      return `<span class="md-img-card"><img class="md-inline-img" src="${apiSrc}" alt="${safeLabel}" loading="lazy" data-lightbox-src="${apiSrc}" title="點擊放大檢視：${escHtml(tipPath)}" /><span class="md-img-cap">${safeLabel}</span></span>`;
    });
    s = s.replace(/\[((?:[^\[\]\n]|\[[^\[\]\n]*\])+)\]\((https?:\/\/[^\s)]+|file:\/\/\/(?:[^\n()]|\([^\n()]*\))+)\)/g, (_, label, url) => {
      if (url.startsWith("file:///")) {
        const rawPath = url.replace(/^file:\/\/\//, "");
        let cleanPath = rawPath;
        try { cleanPath = decodeURIComponent(rawPath); } catch {}
        const escPath = escHtml(cleanPath);
        return `<a href="${url}" class="local-file-link" data-path="${escPath}" title="點擊在視窗內預覽檔案：${escPath}">${label}</a>`;
      }
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/\x00C(\d+)\x00/g, (_, i) => codeTokens[Number(i)]);
    return s;
  }

  function renderBlocks(text) {
    const lines = String(text || "").split("\n");
    let out = "";
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      const hm = line.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        const lvl = hm[1].length;
        out += `<h${lvl}>${renderInline(hm[2])}</h${lvl}>`;
        i++;
        continue;
      }

      if (/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(line)) {
        out += "<hr />";
        i++;
        continue;
      }

      if (/^\s*>/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        let cls = "";
        if (qLines[0]) {
          const am = qLines[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
          if (am) {
            cls = `alert-${am[1].toLowerCase()}`;
            qLines[0] = `<strong>[${am[1].toUpperCase()}]</strong> ${am[2] || ""}`;
          }
        }
        out += `<blockquote class="${cls}">${qLines.map(renderInline).join("<br>")}</blockquote>`;
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const parseRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          rows.push(parseRow(lines[i]));
          i++;
        }
        out += "<table><thead><tr>" + headers.map((h) => `<th>${renderInline(h)}</th>`).join("") + "</tr></thead><tbody>";
        for (const r of rows) {
          out += "<tr>" + headers.map((_, idx) => `<td>${renderInline(r[idx] || "")}</td>`).join("") + "</tr>";
        }
        out += "</tbody></table>";
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        out += "<ul>";
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          out += `<li>${renderInline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`;
          i++;
        }
        out += "</ul>";
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const startNum = Number((line.match(/^\s*(\d+)\./) || [])[1] || 1);
        out += startNum > 1 ? `<ol start="${startNum}">` : "<ol>";
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          out += `<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`;
          i++;
        }
        out += "</ol>";
        continue;
      }

      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(lines[i]) &&
        !/^\s*>/.test(lines[i]) &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !(lines[i].includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i++;
      }
      out += `<p>${pLines.map(renderInline).join("<br>")}</p>`;
    }
    return out;
  }

  function renderMarkdown(text) {
    let src = String(text || "").replace(/\r\n/g, "\n");
    if (!src) return "<p></p>";
    let reflectionHtml = "";
    src = src.replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "");
    src = src.replace(/<!--\s*SELF_REFLECTION_JSON\s*([\s\S]*?)\s*-->/gi, (_, rawJson) => {
      try {
        const obj = JSON.parse(rawJson.trim());
        const parts = [];
        if (obj.mood) parts.push(`<span>🎭 今日心境：<strong>${escHtml(obj.mood)}</strong></span>`);
        if (obj.growthNote) parts.push(`<span>🌱 自我發現：${escHtml(obj.growthNote)}</span>`);
        if (obj.currentWish) parts.push(`<span>🌟 小願望：${escHtml(obj.currentWish)}</span>`);
        if (obj.visitStickyNote && obj.visitStickyNote.toCatId && obj.visitStickyNote.text) {
          parts.push(`<span>📌 順手去 <strong>${escHtml(obj.visitStickyNote.toCatId.toUpperCase())}</strong> 房門貼了便利貼：「${escHtml(obj.visitStickyNote.text)}」</span>`);
        }
        if (parts.length) {
          reflectionHtml += `<div class="diary-reflection-card"><div class="diary-reflection-title">✨ 今日自我畫像微調紀錄</div>${parts.join("")}</div>`;
        }
      } catch {}
      return "";
    }).trim();
    // CommonMark 3+ backtick fenced code block parser (supports nested 4-backtick fences & streaming open blocks)
    const lines = src.split("\n");
    let html = "";
    let textBuf = [];
    const flushTextBuf = () => {
      if (!textBuf.length) return;
      html += renderBlocks(textBuf.join("\n"));
      textBuf = [];
    };
    let li = 0;
    while (li < lines.length) {
      const om = lines[li].match(/^[ \t]{0,3}(`{3,})([^\n]*)$/);
      if (om && !om[2].includes("`")) {
        flushTextBuf();
        const fenceLen = om[1].length;
        const rawInfo = (om[2] || "").trim();
        const lang = rawInfo ? (rawInfo.split(/\s+/)[0] || rawInfo).slice(0, 28) : "";
        const codeLines = [];
        li++;
        while (li < lines.length) {
          const cm = lines[li].match(/^[ \t]{0,3}(`{3,})[ \t]*$/);
          if (cm && cm[1].length >= fenceLen) {
            li++;
            break;
          }
          codeLines.push(lines[li]);
          li++;
        }
        html += buildCodeBlock(codeLines.join("\n"), lang);
        continue;
      }
      textBuf.push(lines[li]);
      li++;
    }
    flushTextBuf();
    return (html || "<p></p>") + reflectionHtml;
  }

  function handleCodeAndInlineCopyClick(e) {
    const wrapBtn = e.target?.closest?.("button.code-wrap-btn");
    if (wrapBtn) {
      const box = wrapBtn.closest(".code-wrap, .tool-out-wrap");
      if (box) {
        const wrapped = box.classList.toggle("is-wrapped");
        wrapBtn.classList.toggle("is-active", wrapped);
        wrapBtn.innerHTML = wrapped ? SVG_WRAP_OFF : SVG_WRAP_ON;
        const tip = wrapped ? "取消自動換行" : "自動換行";
        wrapBtn.setAttribute("data-tip", tip);
        wrapBtn.setAttribute("aria-label", tip);
      }
      return true;
    }
    const copyBtn = e.target?.closest?.("button.copy-btn[data-copy-target]");
    if (copyBtn) {
      const el = document.getElementById(copyBtn.dataset.copyTarget);
      if (el) {
        navigator.clipboard.writeText(el.textContent || "").catch(() => {});
        flashCopy(copyBtn, copyBtn.textContent);
      }
      return true;
    }
    const inlineCode = e.target?.closest?.("code");
    if (inlineCode && !inlineCode.closest("pre") && !inlineCode.closest("[contenteditable]")) {
      const sel = window.getSelection ? String(window.getSelection()).trim() : "";
      if (sel) return false;
      const txt = inlineCode.textContent || "";
      if (!txt) return false;
      navigator.clipboard.writeText(txt).then(() => {
        inlineCode.classList.add("is-copied");
        clearTimeout(inlineCode._copyTimer);
        inlineCode._copyTimer = setTimeout(() => inlineCode.classList.remove("is-copied"), 1100);
        showInlineCopyToast(inlineCode, "✓ 已複製");
      }).catch(() => {});
      return true;
    }
    return false;
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    document.addEventListener("click", (e) => {
      handleCodeAndInlineCopyClick(e);
    });

    $("chat")?.addEventListener("click", (e) => {
      const fileLink = e.target?.closest?.("a.local-file-link");
      if (fileLink) {
        e.preventDefault();
        const p = fileLink.dataset.path || "";
        if (p) {
          if (window.V07 && window.V07.openFilePreview) {
            window.V07.openFilePreview(p);
          } else {
            navigator.clipboard.writeText(p).then(() => {
              if (typeof window.log === "function") window.log(`[copy] 已複製本機路徑：${p}`);
            }).catch(() => {});
          }
        }
        return;
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.showInlineCopyToast = showInlineCopyToast;
  window.renderInline = renderInline;
  window.renderBlocks = renderBlocks;
  window.renderMarkdown = renderMarkdown;
  window.handleCodeAndInlineCopyClick = handleCodeAndInlineCopyClick;
  window.MarkdownRendererUI = {
    bindUi,
    showInlineCopyToast,
    renderInline,
    renderBlocks,
    renderMarkdown,
    handleCodeAndInlineCopyClick,
  };
})();
