/* Interactive Canvas & Research Report Slide-Out Drawer (strictly scoped to local Strata sessions).
 * Features:
 * - Zero-footprint when collapsed (small edge pill only when current local session has canvases)
 * - Multi-document tab switcher + Preview / Raw Markdown toggle + Copy + Download .md
 * - Auto-enhances every rendered Markdown <table> into an interactive sortable/filterable table with CSV export
 */
(function () {
  "use strict";

  const STYLE_ID = "local-canvas-drawer-styles";
  const WIDTH_KEY = "agy_local_canvas_width_px";
  let currentSid = "";
  let docs = [];
  let activeId = "";
  let isOpen = false;
  let viewMode = "preview"; // "preview" | "raw"
  let htmlScriptsEnabled = false;
  let activeFsClose = null;
  const INNER_CANVAS_CSP =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; form-action \'none\';">';

  function injectCanvasCsp(rawHtml) {
    const html = String(rawHtml || "");
    if (!html) return INNER_CANVAS_CSP;
    if (/<head(?:\s[^>]*)?>/i.test(html)) {
      return html.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${INNER_CANVAS_CSP}`);
    }
    return INNER_CANVAS_CSP + html;
  }
  let drawerWidthPx = (() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY) || 0);
      return Number.isFinite(saved) && saved >= 360 && saved <= 1400 ? saved : 620;
    } catch {
      return 620;
    }
  })();

  function isLocalSid(sid) {
    const s = String(sid || "");
    return s.startsWith("local_") || s.startsWith("local:");
  }

  const esc = window.AgyCommon.escHtml;

  function renderMdSafe(md) {
    if (typeof window.renderMarkdown === "function") return window.renderMarkdown(md || "");
    if (typeof window.marked !== "undefined" && typeof window.marked.parse === "function") {
      return window.marked.parse(md || "");
    }
    return `<pre class="lcd-raw-pre">${esc(md || "")}</pre>`;
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #localCanvasEdgeBtn {
        position: fixed;
        right: 16px;
        bottom: 92px;
        z-index: 640;
        display: none;
        align-items: center;
        gap: 6px;
        padding: 7px 13px;
        border-radius: 999px;
        border: 1px solid rgba(56, 189, 248, 0.48);
        background: linear-gradient(135deg, rgba(15, 23, 42, 0.94), rgba(30, 41, 59, 0.94));
        color: #bae6fd;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 8px 24px rgba(2, 6, 23, 0.52);
        transition: transform 0.15s ease, border-color 0.15s ease, background 0.15s ease;
      }
      #localCanvasEdgeBtn:hover {
        transform: translateY(-1px);
        border-color: rgba(56, 189, 248, 0.85);
        background: linear-gradient(135deg, rgba(30, 41, 59, 0.98), rgba(15, 23, 42, 0.98));
      }
      #localCanvasDrawer {
        position: fixed;
        top: 52px;
        right: 0;
        bottom: 0;
        width: min(640px, 48vw);
        max-width: 82vw;
        min-width: 340px;
        z-index: 680;
        display: flex;
        flex-direction: column;
        background: rgba(11, 16, 28, 0.97);
        border-left: 1px solid rgba(99, 102, 241, 0.34);
        box-shadow: -12px 0 36px rgba(2, 6, 23, 0.68);
        backdrop-filter: blur(12px);
        transform: translateX(102%);
        transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
        pointer-events: none;
      }
      #localCanvasDrawer.is-resizing {
        transition: none !important;
      }
      .lcd-resizer {
        position: absolute;
        left: -4px;
        top: 0;
        bottom: 0;
        width: 9px;
        cursor: col-resize;
        z-index: 10;
      }
      .lcd-resizer::after {
        content: "";
        position: absolute;
        left: 4px;
        top: 50%;
        transform: translateY(-50%);
        width: 3px;
        height: 44px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.32);
        transition: background 0.15s ease, height 0.15s ease;
      }
      .lcd-resizer:hover::after,
      #localCanvasDrawer.is-resizing .lcd-resizer::after {
        background: rgba(56, 189, 248, 0.85);
        height: 72px;
      }
      body.lcd-drawer-open #chatViewWrap {
        padding-right: var(--lcd-drawer-w, 620px);
        transition: padding-right 0.2s ease;
      }
      body.lcd-drawer-resizing #chatViewWrap {
        transition: none !important;
      }
      #localCanvasDrawer.is-open {
        transform: translateX(0);
        pointer-events: auto;
      }
      .lcd-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        background: linear-gradient(90deg, rgba(30, 41, 59, 0.82), rgba(15, 23, 42, 0.92));
      }
      .lcd-brand {
        display: flex;
        align-items: center;
        gap: 7px;
        font-size: 13px;
        font-weight: 700;
        color: #e2e8f0;
        min-width: 0;
      }
      .lcd-badge {
        font-size: 10.5px;
        font-weight: 600;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.18);
        color: #7dd3fc;
        border: 1px solid rgba(56, 189, 248, 0.32);
      }
      .lcd-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .lcd-btn {
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(30, 41, 59, 0.75);
        color: #cbd5e1;
        border-radius: 7px;
        padding: 4px 9px;
        font-size: 11.5px;
        cursor: pointer;
        transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
      }
      .lcd-btn:hover {
        background: rgba(51, 65, 85, 0.9);
        border-color: rgba(148, 163, 184, 0.5);
        color: #f8fafc;
      }
      .lcd-btn.is-active {
        border-color: rgba(139, 92, 246, 0.65);
        background: rgba(139, 92, 246, 0.22);
        color: #ddd6fe;
      }
      .lcd-tabs {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 7px 12px;
        overflow-x: auto;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        background: rgba(15, 23, 42, 0.72);
      }
      .lcd-tab {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.18);
        background: rgba(30, 41, 59, 0.5);
        color: #94a3b8;
        font-size: 12px;
        white-space: nowrap;
        cursor: pointer;
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .lcd-tab.is-active {
        border-color: rgba(56, 189, 248, 0.55);
        background: rgba(56, 189, 248, 0.15);
        color: #e0f2fe;
        font-weight: 600;
      }
      .lcd-meta-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 5px 14px;
        font-size: 11px;
        color: #94a3b8;
        border-bottom: 1px solid rgba(148, 163, 184, 0.1);
        background: rgba(15, 23, 42, 0.45);
      }
      .lcd-meta-path {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-family: ui-monospace, Consolas, monospace;
        color: #64748b;
      }
      .lcd-body {
        flex: 1;
        overflow-y: auto;
        padding: 16px 20px 28px;
        color: #e2e8f0;
        font-size: 13.5px;
        line-height: 1.68;
      }
      .lcd-body.is-frame {
        padding: 0;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        background: #0b1026;
      }
      .lcd-html-frame {
        width: 100%;
        height: 100%;
        flex: 1;
        border: 0;
        display: block;
        background: #ffffff;
      }
      .lcd-body h1, .lcd-body h2, .lcd-body h3 {
        color: #f8fafc;
        margin-top: 1.15em;
        margin-bottom: 0.45em;
      }
      .lcd-body h1 { font-size: 1.38em; border-bottom: 1px solid rgba(148, 163, 184, 0.22); padding-bottom: 6px; }
      .lcd-body h2 { font-size: 1.16em; color: #bae6fd; }
      .lcd-body h3 { font-size: 1.04em; color: #ddd6fe; }
      .lcd-raw-pre {
        margin: 0;
        white-space: pre-wrap;
        word-break: break-word;
        font-family: ui-monospace, Consolas, monospace;
        font-size: 12.2px;
        line-height: 1.55;
        color: #cbd5e1;
        background: rgba(15, 23, 42, 0.75);
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 10px;
        padding: 12px;
      }
      /* Interactive Canvas Table Enhancement */
      .lcd-table-card {
        margin: 12px 0;
        border: 1px solid rgba(56, 189, 248, 0.28);
        border-radius: 10px;
        background: rgba(15, 23, 42, 0.72);
        overflow: hidden;
      }
      .lcd-table-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        background: rgba(30, 41, 59, 0.78);
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        font-size: 11.5px;
        color: #94a3b8;
      }
      .lcd-table-bar-right {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .lcd-table-filter {
        width: 150px;
        padding: 3px 8px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(15, 23, 42, 0.85);
        color: #e2e8f0;
        font-size: 11.5px;
        outline: none;
      }
      .lcd-table-filter:focus {
        border-color: rgba(56, 189, 248, 0.7);
      }
      .lcd-table-scroll {
        overflow-x: auto;
      }
      .lcd-table-card table {
        width: 100%;
        border-collapse: collapse;
        margin: 0 !important;
        font-size: 12.5px;
      }
      .lcd-table-card th {
        text-align: left;
        padding: 7px 10px;
        background: rgba(30, 41, 59, 0.55);
        color: #bae6fd;
        border-bottom: 1px solid rgba(148, 163, 184, 0.22);
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      .lcd-table-card th:hover {
        background: rgba(56, 189, 248, 0.16);
      }
      .lcd-sort-ind {
        margin-left: 4px;
        font-size: 10px;
        opacity: 0.65;
      }
      .lcd-table-card td {
        padding: 6px 10px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.12);
        color: #e2e8f0;
        vertical-align: top;
      }
      .lcd-table-card tbody tr:hover td {
        background: rgba(56, 189, 248, 0.08);
      }
    `;
    document.head.appendChild(style);
  }

  function parseSortableValue(raw) {
    const s = String(raw || "").trim();
    const cleaned = s.replace(/[,$\s%]/g, "");
    const m = cleaned.match(/^([+-]?\d+(?:\.\d+)?)([kKmMbBtT])?$/);
    if (m) {
      let n = parseFloat(m[1]);
      const unit = (m[2] || "").toLowerCase();
      if (unit === "k") n *= 1e3;
      else if (unit === "m") n *= 1e6;
      else if (unit === "b") n *= 1e9;
      else if (unit === "t") n *= 1e12;
      if (Number.isFinite(n)) return { isNum: true, num: n, str: s };
    }
    return { isNum: false, num: 0, str: s.toLowerCase() };
  }

  function exportTableToCsv(table, filenameBase) {
    const rows = Array.from(table.querySelectorAll("tr")).filter((tr) => tr.style.display !== "none");
    const csvLines = rows.map((tr) =>
      Array.from(tr.querySelectorAll("th,td"))
        .map((cell) => {
          const clone = cell.cloneNode(true);
          clone.querySelectorAll(".lcd-sort-ind").forEach((n) => n.remove());
          const t = (clone.textContent || "").trim().replace(/"/g, '""');
          return `"${t}"`;
        })
        .join(",")
    );
    const blob = new Blob(["\uFEFF" + csvLines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(filenameBase || "table").replace(/[^\w\u4e00-\u9fff.-]+/g, "_")}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 500);
  }

  function enhanceInteractiveTables(container, docTitle) {
    const tables = Array.from(container.querySelectorAll("table"));
    tables.forEach((tbl, tIdx) => {
      if (tbl.closest(".lcd-table-card")) return;
      const tbody = tbl.querySelector("tbody") || tbl;
      const allBodyRows = Array.from(tbody.querySelectorAll("tr")).filter((tr) => !tr.querySelector("th"));
      const card = document.createElement("div");
      card.className = "lcd-table-card";

      const bar = document.createElement("div");
      bar.className = "lcd-table-bar";
      const countSpan = document.createElement("span");
      countSpan.textContent = `📊 互動表格（${allBodyRows.length} 列 · 點擊表頭可排序）`;

      const right = document.createElement("div");
      right.className = "lcd-table-bar-right";
      const filterInput = document.createElement("input");
      filterInput.type = "text";
      filterInput.className = "lcd-table-filter";
      filterInput.placeholder = "篩選列關鍵字…";
      const csvBtn = document.createElement("button");
      csvBtn.type = "button";
      csvBtn.className = "lcd-btn";
      csvBtn.textContent = "⬇️ CSV";
      csvBtn.addEventListener("click", () => exportTableToCsv(tbl, `${docTitle || "canvas"}_t${tIdx + 1}`));

      right.appendChild(filterInput);
      right.appendChild(csvBtn);
      bar.appendChild(countSpan);
      bar.appendChild(right);

      const scrollWrap = document.createElement("div");
      scrollWrap.className = "lcd-table-scroll";

      tbl.parentNode.insertBefore(card, tbl);
      scrollWrap.appendChild(tbl);
      card.appendChild(bar);
      card.appendChild(scrollWrap);

      // Live filter
      filterInput.addEventListener("input", () => {
        const kw = filterInput.value.trim().toLowerCase();
        let vis = 0;
        allBodyRows.forEach((tr) => {
          const match = !kw || (tr.textContent || "").toLowerCase().includes(kw);
          tr.style.display = match ? "" : "none";
          if (match) vis++;
        });
        countSpan.textContent = kw
          ? `📊 互動表格（篩選 ${vis} / ${allBodyRows.length} 列）`
          : `📊 互動表格（${allBodyRows.length} 列 · 點擊表頭可排序）`;
      });

      // Column sort
      const ths = Array.from(tbl.querySelectorAll("thead th, tr:first-child th"));
      ths.forEach((th, colIdx) => {
        const ind = document.createElement("span");
        ind.className = "lcd-sort-ind";
        ind.textContent = "⇅";
        th.appendChild(ind);
        th.dataset.sortDir = "";
        th.addEventListener("click", () => {
          const nextDir = th.dataset.sortDir === "asc" ? "desc" : "asc";
          ths.forEach((other) => {
            other.dataset.sortDir = "";
            const oi = other.querySelector(".lcd-sort-ind");
            if (oi) oi.textContent = "⇅";
          });
          th.dataset.sortDir = nextDir;
          ind.textContent = nextDir === "asc" ? "▲" : "▼";
          const sorted = allBodyRows.slice().sort((a, b) => {
            const av = parseSortableValue(a.children[colIdx]?.textContent || "");
            const bv = parseSortableValue(b.children[colIdx]?.textContent || "");
            let cmp = 0;
            if (av.isNum && bv.isNum) cmp = av.num - bv.num;
            else cmp = av.str.localeCompare(bv.str, "zh-Hant");
            return nextDir === "asc" ? cmp : -cmp;
          });
          sorted.forEach((tr) => tbody.appendChild(tr));
        });
      });
    });
  }

  function ensureDom() {
    ensureStyles();
    let btn = document.getElementById("localCanvasEdgeBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "localCanvasEdgeBtn";
      btn.type = "button";
      btn.addEventListener("click", () => {
        isOpen = true;
        render();
      });
      document.body.appendChild(btn);
    }
    let drawer = document.getElementById("localCanvasDrawer");
    if (!drawer) {
      drawer = document.createElement("aside");
      drawer.id = "localCanvasDrawer";
      drawer.setAttribute("aria-label", "互動研究畫布");
      document.body.appendChild(drawer);
    }
    return { btn, drawer };
  }

  function getActiveDoc() {
    if (!docs.length) return null;
    const found = docs.find((d) => String(d.id || "") === activeId);
    return found || docs[docs.length - 1];
  }

  function applyDrawerWidth(drawer, wPx) {
    const maxW = Math.max(360, Math.floor(window.innerWidth * 0.78));
    const clamped = Math.max(340, Math.min(maxW, Math.round(wPx)));
    drawerWidthPx = clamped;
    drawer.style.width = `${clamped}px`;
    document.documentElement.style.setProperty("--lcd-drawer-w", `${clamped}px`);
  }

  function getDocKind(doc) {
    const fn = String(doc?.filename || doc?.filePath || "").toLowerCase();
    const head = String(doc?.content || "").trimStart().slice(0, 64).toLowerCase();
    if (fn.endsWith(".html") || fn.endsWith(".htm") || head.startsWith("<!doctype html") || head.startsWith("<html")) {
      return "html";
    }
    if (fn.endsWith(".svg") || head.startsWith("<svg")) {
      return "svg";
    }
    return "md";
  }

  function buildSvgFrameHtml(svgText) {
    return (
      `<!DOCTYPE html><html><head><meta charset="utf-8"><style>` +
      `html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;background:#0f172a;display:flex;align-items:center;justify-content:center;}` +
      `svg{max-width:100%;height:auto;}` +
      `</style></head><body>${svgText || ""}</body></html>`
    );
  }

  function render() {
    const { btn, drawer } = ensureDom();
    if (!isLocalSid(currentSid) || !docs.length) {
      btn.style.display = "none";
      drawer.classList.remove("is-open");
      document.body.classList.remove("lcd-drawer-open");
      return;
    }
    const doc = getActiveDoc();
    if (!doc) return;
    activeId = String(doc.id || "");
    const kind = getDocKind(doc);
    const isFramePreview = viewMode === "preview" && (kind === "html" || kind === "svg");
    const dlExt = kind === "html" ? ".html" : (kind === "svg" ? ".svg" : ".md");
    const dlMime = kind === "html"
      ? "text/html;charset=utf-8"
      : (kind === "svg" ? "image/svg+xml;charset=utf-8" : "text/markdown;charset=utf-8");

    btn.style.display = isOpen ? "none" : "inline-flex";
    btn.textContent = `📄 畫布 (${docs.length})`;

    applyDrawerWidth(drawer, drawerWidthPx);
    drawer.classList.toggle("is-open", isOpen);
    document.body.classList.toggle("lcd-drawer-open", isOpen);
    const tabsHtml = docs
      .map((d) => {
        const isAct = String(d.id || "") === activeId ? " is-active" : "";
        const dk = getDocKind(d);
        const icon = dk === "html" ? "🌐" : (dk === "svg" ? "🎨" : "📄");
        return `<button type="button" class="lcd-tab${isAct}" data-doc-id="${esc(d.id)}" title="${esc(d.title || d.filename)}">${icon} ${esc(d.title || d.filename)}</button>`;
      })
      .join("");

    const metaTime = doc.updatedAt ? `更新 ${String(doc.updatedAt).slice(11, 19)}` : "";
    const metaInfo = `${doc.lines || 0} 行 · ${doc.chars || 0} 字${metaTime ? " · " + metaTime : ""}`;
    const popoutBtnHtml = (kind === "html" || kind === "svg")
      ? `<button type="button" class="lcd-btn" data-act="popout" title="以隔離沙箱全螢幕預覽">⛶ 全螢幕</button>`
      : "";
    const scriptToggleBtnHtml = kind === "html" && viewMode === "preview"
      ? `<button type="button" class="lcd-btn${htmlScriptsEnabled ? " is-active" : ""}" data-act="toggle-scripts" title="預設靜態鎖死腳本；點擊可手動啟用無外網腳本沙箱">${htmlScriptsEnabled ? "⚡ 腳本已啟用" : "🔒 啟用腳本"}</button>`
      : "";

    drawer.innerHTML =
      `<div class="lcd-resizer" id="lcdResizer" title="左右拖曳調整畫布寬度"></div>` +
      `<div class="lcd-top">` +
      `  <div class="lcd-brand"><span>🖼️ 互動研究畫布</span><span class="lcd-badge">${kind === "html" ? (htmlScriptsEnabled ? "HTML 沙箱 (禁外網)" : "HTML 靜態沙箱") : (kind === "svg" ? "SVG 預覽" : "0 額度 · 本地")}</span></div>` +
      `  <div class="lcd-actions">` +
      `    <button type="button" class="lcd-btn${viewMode === "preview" ? " is-active" : ""}" data-act="mode-preview">預覽</button>` +
      `    <button type="button" class="lcd-btn${viewMode === "raw" ? " is-active" : ""}" data-act="mode-raw">原始碼</button>` +
      `    ${scriptToggleBtnHtml}` +
      `    ${popoutBtnHtml}` +
      `    <button type="button" class="lcd-btn" data-act="copy">📋 複製</button>` +
      `    <button type="button" class="lcd-btn" data-act="download">⬇️ ${dlExt}</button>` +
      `    <button type="button" class="lcd-btn" data-act="close" title="收合畫布">✕</button>` +
      `  </div>` +
      `</div>` +
      `<div class="lcd-tabs">${tabsHtml}</div>` +
      `<div class="lcd-meta-bar">` +
      `  <span class="lcd-meta-path" title="${esc(doc.filePath || doc.filename || "")}">${esc(doc.filePath || doc.filename || "")}</span>` +
      `  <span>${esc(metaInfo)}</span>` +
      `</div>` +
      `<div class="lcd-body msg-body${isFramePreview ? " is-frame" : ""}" id="localCanvasBody"></div>`;

    const bodyEl = drawer.querySelector("#localCanvasBody");
    if (bodyEl) {
      if (viewMode === "raw") {
        bodyEl.innerHTML = `<pre class="lcd-raw-pre">${esc(doc.content || "")}</pre>`;
      } else if (kind === "html" || kind === "svg") {
        const iframe = document.createElement("iframe");
        iframe.className = "lcd-html-frame";
        iframe.setAttribute("sandbox", kind === "html" && htmlScriptsEnabled ? "allow-scripts" : "");
        iframe.setAttribute("referrerpolicy", "no-referrer");
        iframe.srcdoc = kind === "html" ? injectCanvasCsp(doc.content || "") : injectCanvasCsp(buildSvgFrameHtml(doc.content || ""));
        bodyEl.innerHTML = "";
        bodyEl.appendChild(iframe);
      } else {
        bodyEl.innerHTML = renderMdSafe(doc.content || "");
        enhanceInteractiveTables(bodyEl, doc.title || doc.filename || "canvas");
      }
    }

    drawer.querySelectorAll(".lcd-tab").forEach((el) => {
      el.addEventListener("click", () => {
        activeId = el.dataset.docId || "";
        htmlScriptsEnabled = false;
        render();
      });
    });
    const actBtn = (name) => drawer.querySelector(`[data-act="${name}"]`);
    actBtn("toggle-scripts")?.addEventListener("click", () => {
      htmlScriptsEnabled = !htmlScriptsEnabled;
      render();
    });
    actBtn("mode-preview")?.addEventListener("click", () => {
      viewMode = "preview";
      render();
    });
    actBtn("mode-raw")?.addEventListener("click", () => {
      viewMode = "raw";
      render();
    });
    actBtn("popout")?.addEventListener("click", () => {
      if (activeFsClose) activeFsClose();
      const existing = document.getElementById("lcdFullscreenOverlay");
      if (existing) existing.remove();
      const overlay = document.createElement("div");
      overlay.id = "lcdFullscreenOverlay";
      overlay.style.cssText =
        "position:fixed;inset:0;z-index:99999;background:rgba(10,14,22,0.92);display:flex;flex-direction:column;backdrop-filter:blur(4px);";
      const bar = document.createElement("div");
      bar.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;padding:8px 14px;background:#111827;border-bottom:1px solid rgba(148,163,184,0.2);color:#e2e8f0;font-size:13px;";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = `🛡️ 隔離沙箱全螢幕預覽 — ${doc.title || doc.filename || "canvas"}`;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "✕ 關閉 (Esc)";
      closeBtn.style.cssText =
        "background:#1f2937;color:#e2e8f0;border:1px solid rgba(148,163,184,0.3);border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px;";
      const onKey = (ev) => {
        if (ev.key === "Escape") closeOverlay();
      };
      const closeOverlay = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
        if (activeFsClose === closeOverlay) activeFsClose = null;
      };
      activeFsClose = closeOverlay;
      closeBtn.addEventListener("click", closeOverlay);
      document.addEventListener("keydown", onKey);
      bar.appendChild(titleSpan);
      bar.appendChild(closeBtn);

      const fsFrame = document.createElement("iframe");
      fsFrame.style.cssText = "flex:1;width:100%;border:none;background:#0f172a;";
      fsFrame.setAttribute("sandbox", kind === "html" && htmlScriptsEnabled ? "allow-scripts" : "");
      fsFrame.setAttribute("referrerpolicy", "no-referrer");
      fsFrame.srcdoc = kind === "html" ? injectCanvasCsp(doc.content || "") : injectCanvasCsp(buildSvgFrameHtml(doc.content || ""));

      overlay.appendChild(bar);
      overlay.appendChild(fsFrame);
      document.body.appendChild(overlay);
    });
    actBtn("copy")?.addEventListener("click", (ev) => {
      const targetBtn = ev.currentTarget;
      navigator.clipboard?.writeText(doc.content || "").then(() => {
        targetBtn.textContent = "✓ 已複製";
        setTimeout(() => {
          targetBtn.textContent = "📋 複製";
        }, 1200);
      }).catch(() => {});
    });
    actBtn("download")?.addEventListener("click", () => {
      const blob = new Blob([doc.content || ""], { type: dlMime });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      const fn = (doc.filename || `${doc.title || "canvas"}${dlExt}`).split("/").pop();
      const hasKnownExt = /\.(md|html|htm|svg|txt|json|csv)$/i.test(fn);
      a.download = hasKnownExt ? fn : `${fn}${dlExt}`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
      }, 500);
    });
    actBtn("close")?.addEventListener("click", () => {
      isOpen = false;
      render();
    });
    const resizer = drawer.querySelector("#lcdResizer");
    if (resizer) {
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        drawer.classList.add("is-resizing");
        document.body.classList.add("lcd-drawer-resizing");
        const onMove = (ev) => {
          applyDrawerWidth(drawer, window.innerWidth - ev.clientX);
        };
        const onUp = () => {
          drawer.classList.remove("is-resizing");
          document.body.classList.remove("lcd-drawer-resizing");
          try { localStorage.setItem(WIDTH_KEY, String(drawerWidthPx)); } catch {}
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    }
  }

  window.LocalCanvasDrawer = {
    syncSession(sid, rawCanvases) {
      currentSid = String(sid || "");
      htmlScriptsEnabled = false;
      docs = Array.isArray(rawCanvases) ? rawCanvases.filter((d) => d && typeof d === "object") : [];
      if (!docs.length || !isLocalSid(currentSid)) {
        activeId = "";
        isOpen = false;
      } else if (!docs.some((d) => String(d.id || "") === activeId)) {
        activeId = String(docs[docs.length - 1].id || "");
      }
      render();
    },
    updateCanvases(sid, rawCanvases, nextActiveId, autoOpen = true) {
      if (sid && currentSid && String(sid) !== String(currentSid)) return;
      if (sid) currentSid = String(sid);
      htmlScriptsEnabled = false;
      docs = Array.isArray(rawCanvases) ? rawCanvases.filter((d) => d && typeof d === "object") : [];
      if (nextActiveId) activeId = String(nextActiveId);
      if (autoOpen && docs.length && isLocalSid(currentSid)) isOpen = true;
      render();
    },
    open(docId) {
      if (docId) {
        if (String(docId) !== activeId) htmlScriptsEnabled = false;
        activeId = String(docId);
      }
      if (docs.length && isLocalSid(currentSid)) {
        isOpen = true;
        render();
      }
    },
    close() {
      isOpen = false;
      render();
    },
    clear() {
      currentSid = "";
      htmlScriptsEnabled = false;
      docs = [];
      activeId = "";
      isOpen = false;
      render();
    },
  };
})();
