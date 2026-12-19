/* =========================================================================
 * AGY WebUI — VS Code-Style File Preview Studio & Quick Link Actions
 * - Drag-resizable right drawer + one-click centered wide modal toggle
 * - Per-extension view mode dropdown (HTML interactive/static/source,
 *   Markdown preview/source, SVG image/source) with "Set Default for *.ext"
 * - Zero-mojibake handling: .zip/.tar Archive Inspector, native Image/Video/
 *   Audio/PDF preview, and clean Binary Info Card (with Explorer reveal)
 * - Floating hover quick-bar on chat `a.local-file-link` (Copy Path / Reveal)
 * ========================================================================= */
(function () {
  "use strict";

  const LS_DEFAULTS_KEY = "agy_file_preview_ext_defaults_v1";
  const LS_WIDTH_KEY = "agy_file_preview_drawer_width_v1";
  const LS_EXPANDED_KEY = "agy_file_preview_expanded_v1";

  const $id = (id) => document.getElementById(id);
  const esc = (s) =>
    typeof window.escapeHtml === "function"
      ? window.escapeHtml(String(s ?? ""))
      : String(s ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");

  function fmtBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return "0 B";
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
    return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function loadExtDefaults() {
    try {
      const raw = localStorage.getItem(LS_DEFAULTS_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === "object" ? obj : {};
    } catch {
      return {};
    }
  }

  function saveExtDefault(ext, mode) {
    if (!ext || !mode || mode === "html-interactive") return;
    const map = loadExtDefaults();
    map[ext.toLowerCase()] = mode;
    try {
      localStorage.setItem(LS_DEFAULTS_KEY, JSON.stringify(map));
    } catch {}
  }

  function flashBtn(btn, tempText, restoreText, ms = 1200) {
    if (!btn) return;
    const orig = restoreText ?? btn.dataset.origLabel ?? btn.textContent;
    btn.dataset.origLabel = orig;
    btn.textContent = tempText;
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
      btn.textContent = orig;
    }, ms);
  }

  async function revealInExplorer(filePath, triggerBtn) {
    if (!filePath) return;
    const clean = filePath.replace(/#L\d+(?:-L\d+)?$/i, "");
    try {
      const res = await window.api("/api/file/reveal", { path: clean });
      if (res && res.ok) {
        if (triggerBtn) flashBtn(triggerBtn, "✓ 已開啟", triggerBtn.dataset.origLabel || triggerBtn.textContent);
      } else {
        throw new Error(res?.error || "開啟失敗");
      }
    } catch (e) {
      const msg = String(e?.message || e || "");
      if (msg.includes("404") || msg.includes("Not Found")) {
        // Fallback if live server.py hasn't restarted since upgrade: copy path cleanly
        try {
          await navigator.clipboard.writeText(clean);
        } catch {}
        if (triggerBtn) flashBtn(triggerBtn, "📋 已複製（重啟後可開總管）", triggerBtn.dataset.origLabel || triggerBtn.textContent, 2400);
      } else if (triggerBtn) {
        flashBtn(triggerBtn, "⚠️ 失敗", triggerBtn.dataset.origLabel || triggerBtn.textContent, 1600);
      }
    }
  }

  async function openWithSystemApp(filePath, triggerBtn) {
    if (!filePath) return;
    const clean = filePath.replace(/#L\d+(?:-L\d+)?$/i, "");
    try {
      const res = await window.api("/api/file/open-system", { path: clean });
      if (res && res.ok) {
        if (triggerBtn) flashBtn(triggerBtn, "✓ 已交由系統開啟", triggerBtn.dataset.origLabel || triggerBtn.textContent);
      } else {
        throw new Error(res?.error || "無法開啟");
      }
    } catch (e) {
      alert("系統開啟失敗：" + (e?.message || e));
    }
  }

  function looksLikeBinaryText(text, ext) {
    const binExts = new Set([
      ".zip", ".7z", ".rar", ".gz", ".tar", ".tgz", ".whl", ".jar",
      ".exe", ".dll", ".pyd", ".so", ".bin", ".db", ".sqlite", ".sqlite3",
      ".pyc", ".pdf", ".docx", ".xlsx", ".pptx", ".ttf", ".woff", ".woff2",
      ".mp4", ".webm", ".mov", ".mp3", ".wav", ".m4a",
    ]);
    if (binExts.has(ext)) return true;
    if (!text) return false;
    const head = text.slice(0, 2048);
    if (head.startsWith("PK\u0003\u0004") || head.startsWith("PK\u0005\u0006")) return true;
    let bad = 0;
    for (let i = 0; i < head.length; i++) {
      const c = head.charCodeAt(i);
      if (c === 0xfffd || c === 0 || (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 27)) {
        bad++;
      }
    }
    return head.length > 32 && bad / head.length > 0.08;
  }

  function getAvailableModes(data) {
    const ext = String(data.ext || "").toLowerCase();
    if (data.kind === "html" || ext === ".html" || ext === ".htm") {
      return [
        { id: "html-static", icon: "🛡️", label: "純靜態沙盒", hint: "預設鎖死 JS，隔離主頁最安全" },
        { id: "html-interactive", icon: "🌐", label: "互動沙盒渲染", hint: "允許腳本互動（無同源權限）" },
        { id: "code", icon: "💻", label: "原始碼", hint: "行號檢視" },
      ];
    }
    if (data.kind === "markdown" || ext === ".md" || ext === ".markdown") {
      return [
        { id: "md-preview", icon: "📖", label: "Markdown 預覽", hint: "排版渲染" },
        { id: "code", icon: "💻", label: "原始碼", hint: "純文字行號" },
      ];
    }
    if (ext === ".svg") {
      return [
        { id: "image", icon: "🖼️", label: "圖片預覽", hint: "向量圖渲染" },
        { id: "code", icon: "💻", label: "SVG 原始碼", hint: "XML 原始碼" },
      ];
    }
    return [];
  }

  function pickInitialMode(data) {
    const modes = getAvailableModes(data);
    if (!modes.length) return data.kind || "code";
    const ext = String(data.ext || "").toLowerCase();
    // If user clicked a specific #L line anchor, jump directly into source code so highlight works!
    if (data.startLine && data.startLine > 0 && modes.some((m) => m.id === "code")) {
      return "code";
    }
    const saved = loadExtDefaults()[ext];
    if (saved && saved !== "html-interactive" && modes.some((m) => m.id === saved)) {
      return saved;
    }
    return modes[0].id;
  }

  let currentFile = null;
  let currentMode = "";
  let isExpanded = false;

  function applyDrawerLayoutState() {
    const bd = $id("filePreviewDrawer");
    const drawer = bd?.querySelector(".file-drawer");
    const expBtn = $id("fileDrawerExpandBtn");
    if (!bd || !drawer) return;
    bd.classList.toggle("is-expanded", isExpanded);
    if (isExpanded) {
      drawer.style.width = "";
    } else {
      const savedW = parseInt(localStorage.getItem(LS_WIDTH_KEY) || "", 10);
      if (Number.isFinite(savedW) && savedW >= 420) {
        drawer.style.width = `${Math.min(savedW, Math.round(window.innerWidth * 0.95))}px`;
      } else {
        drawer.style.width = "";
      }
    }
    if (expBtn) {
      expBtn.textContent = isExpanded ? "⤡" : "⤢";
      expBtn.title = isExpanded ? "還原為右側抽屜" : "放大為置中大視窗";
    }
  }

  function renderModeDropdown(data) {
    const wrap = $id("fileDrawerModeWrap");
    const btn = $id("fileDrawerModeBtn");
    const menu = $id("fileDrawerModeMenu");
    if (!wrap || !btn || !menu) return;
    const modes = getAvailableModes(data);
    if (!modes.length) {
      wrap.style.display = "none";
      menu.classList.remove("open");
      return;
    }
    wrap.style.display = "inline-flex";
    const active = modes.find((m) => m.id === currentMode) || modes[0];
    btn.innerHTML = `<span>${active.icon} ${esc(active.label)}</span><span class="fd-caret">▾</span>`;

    const ext = String(data.ext || "").toLowerCase();
    const rawDef = loadExtDefaults()[ext];
    const savedDef = (rawDef && rawDef !== "html-interactive") ? rawDef : modes[0].id;
    let html = modes
      .map((m) => {
        const isCur = m.id === currentMode;
        const isDef = m.id === savedDef;
        return `<button type="button" class="fd-mode-item${isCur ? " is-active" : ""}" data-mode="${esc(m.id)}">` +
          `<span class="fd-mode-check">${isCur ? "✓" : ""}</span>` +
          `<span class="fd-mode-main"><span>${m.icon} ${esc(m.label)}${isDef ? ' <em class="fd-def-tag">預設</em>' : ""}</span><small>${esc(m.hint)}</small></span>` +
          `</button>`;
      })
      .join("");
    if (ext && currentMode !== "html-interactive") {
      html += `<div class="fd-mode-sep"></div>` +
        `<button type="button" class="fd-mode-item fd-mode-setdef" data-setdef="1">` +
        `<span class="fd-mode-check">⭐</span>` +
        `<span class="fd-mode-main"><span>設「${esc(active.label)}」為 *${esc(ext)} 預設</span></span>` +
        `</button>`;
    }
    menu.innerHTML = html;
  }

  function renderCodeTable(content, startLine, endLine) {
    const lines = String(content || "").split("\n");
    const sL = startLine || 0;
    const eL = endLine || sL;
    let rows = "";
    for (let i = 0; i < lines.length; i++) {
      const ln = i + 1;
      const hl = sL > 0 && ln >= sL && ln <= eL ? ' class="hl"' : "";
      const idAttr = ln === sL ? ' id="filePreviewTargetLine"' : "";
      rows += `<tr${hl}${idAttr}><td class="ln">${ln}</td><td class="lc">${esc(lines[i])}</td></tr>`;
    }
    return `<table class="file-code-table"><tbody>${rows}</tbody></table>`;
  }

  function renderArchiveBody(data) {
    const entries = Array.isArray(data.archiveEntries) ? data.archiveEntries : [];
    const totalCnt = data.archiveTotalCount ?? entries.length;
    const totalSize = data.archiveTotalSize ?? 0;
    const head =
      `<div class="fd-info-card">` +
      `<div class="fd-info-top">` +
      `<span class="fd-info-ico">📦</span>` +
      `<div class="fd-info-meta">` +
      `<div class="fd-info-title">${esc(data.name)}</div>` +
      `<div class="fd-info-sub">壓縮檔大小：<b>${fmtBytes(data.size)}</b> · 共 <b>${totalCnt}</b> 個項目${totalSize ? ` · 解壓約 <b>${fmtBytes(totalSize)}</b>` : ""}</div>` +
      `</div>` +
      `<div class="fd-info-acts">` +
      `<button type="button" class="primary fd-act-reveal">📂 在檔案總管開啟</button>` +
      `<button type="button" class="fd-act-copy">📋 複製路徑</button>` +
      `</div>` +
      `</div>` +
      (data.archiveError ? `<div class="fd-warn">無法讀取壓縮目錄：${esc(data.archiveError)}</div>` : "") +
      `</div>`;

    if (!entries.length) {
      return head + `<div class="fd-empty-hint">（此壓縮檔未列出內容，或需重啟伺服器以啟用壓縮包目錄解析；可直接點上方「在檔案總管開啟」）</div>`;
    }
    const rows = entries
      .map((en) => {
        const ico = en.isDir ? "📁" : "📄";
        return `<tr data-name="${esc(en.name.toLowerCase())}">` +
          `<td class="fda-name">${ico} ${esc(en.name)}</td>` +
          `<td class="fda-sz">${en.isDir ? "—" : fmtBytes(en.size)}</td>` +
          `<td class="fda-csz">${en.isDir || !en.compressedSize ? "—" : fmtBytes(en.compressedSize)}</td>` +
          `</tr>`;
      })
      .join("");
    return (
      head +
      `<div class="fda-toolbar">` +
      `<input type="text" id="fdaFilterInput" class="fda-filter" placeholder="🔍 篩選壓縮檔內路徑或檔名…" />` +
      (data.archiveTruncated ? `<span class="fda-trunc">僅顯示前 ${entries.length} / ${totalCnt} 項</span>` : "") +
      `</div>` +
      `<div class="fda-table-wrap"><table class="fda-table"><thead><tr><th>檔案路徑</th><th>原始大小</th><th>壓縮後</th></tr></thead><tbody id="fdaTbody">${rows}</tbody></table></div>`
    );
  }

  function renderBinaryCard(data) {
    const ext = String(data.ext || "").toLowerCase();
    const isZip = ext === ".zip" || ext === ".7z" || ext === ".rar" || ext === ".tar" || ext === ".gz";
    const ico = isZip ? "📦" : "💾";
    const mtimeStr = data.mtime ? new Date(data.mtime * 1000).toLocaleString() : "";
    return (
      `<div class="fd-binary-hero">` +
      `<div class="fd-binary-ico">${ico}</div>` +
      `<div class="fd-binary-name">${esc(data.name)}</div>` +
      `<div class="fd-binary-desc">此檔案為二進位格式（<code>${esc(ext || "binary")}</code>），已自動攔截避免顯示亂碼。</div>` +
      `<div class="fd-binary-grid">` +
      `<div><span>檔案大小</span><b>${fmtBytes(data.size)}</b></div>` +
      `<div><span>副檔名</span><b>${esc(ext || "無")}</b></div>` +
      (mtimeStr ? `<div><span>修改時間</span><b>${esc(mtimeStr)}</b></div>` : "") +
      `</div>` +
      `<div class="fd-binary-path">${esc(data.path)}</div>` +
      `<div class="fd-binary-btns">` +
      `<button type="button" class="primary fd-act-reveal">📂 在檔案總管開啟（選取此檔）</button>` +
      `<button type="button" class="fd-act-sysopen">🚀 用系統預設程式開啟</button>` +
      `<button type="button" class="fd-act-copy">📋 複製路徑</button>` +
      `</div>` +
      `</div>`
    );
  }

  function renderCurrentBody() {
    const body = $id("fileDrawerBody");
    const copyTextBtn = $id("fileDrawerCopyTextBtn");
    if (!body || !currentFile) return;
    const data = currentFile;
    const mode = currentMode;
    body.classList.remove("is-iframe-body");

    const hasCopyableText = Boolean(data.content) && !["image", "video", "audio", "pdf", "archive", "binary"].includes(mode);
    if (copyTextBtn) copyTextBtn.style.display = hasCopyableText ? "" : "none";

    if (mode === "html-interactive" || mode === "html-static") {
      body.classList.add("is-iframe-body");
      const sandboxVal = mode === "html-interactive" ? "allow-scripts allow-forms" : "";
      const tip =
        mode === "html-interactive"
          ? "🌐 互動沙盒模式（與主頁完全隔離，無同源存取權限）"
          : "🛡️ 純靜態沙盒模式（預設鎖死所有腳本）";
      body.innerHTML =
        `<div class="fd-html-bar"><span>${tip}</span><button type="button" class="fd-html-src-btn">💻 切回原始碼</button></div>` +
        `<iframe id="fileDrawerHtmlFrame" class="fd-html-iframe" sandbox="${sandboxVal}" referrerpolicy="no-referrer"></iframe>`;
      const frame = $id("fileDrawerHtmlFrame");
      if (frame) {
        const innerCsp =
          '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; form-action \'none\';">';
        const rawHtml = String(data.content || "");
        frame.srcdoc = /<head(?:\s[^>]*)?>/i.test(rawHtml)
          ? rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${innerCsp}`)
          : innerCsp + rawHtml;
      }
      body.querySelector(".fd-html-src-btn")?.addEventListener("click", () => {
        currentMode = "code";
        renderModeDropdown(currentFile);
        renderCurrentBody();
      });
    } else if (mode === "md-preview" && typeof window.renderMarkdown === "function") {
      body.innerHTML = `<div class="report-body" style="padding:0">${window.renderMarkdown(data.content || "")}</div>`;
    } else if (mode === "image") {
      body.innerHTML =
        `<div class="fd-media-wrap">` +
        `<img class="file-preview-img" src="/api/file/raw?path=${encodeURIComponent(data.path)}" alt="${esc(data.name)}" />` +
        `</div>`;
    } else if (mode === "video") {
      body.innerHTML =
        `<div class="fd-media-wrap">` +
        `<video class="fd-video" controls preload="metadata" src="/api/file/raw?path=${encodeURIComponent(data.path)}"></video>` +
        `</div>`;
    } else if (mode === "audio") {
      body.innerHTML =
        `<div class="fd-binary-hero">` +
        `<div class="fd-binary-ico">🔊</div>` +
        `<div class="fd-binary-name">${esc(data.name)}</div>` +
        `<audio class="fd-audio" controls preload="metadata" src="/api/file/raw?path=${encodeURIComponent(data.path)}"></audio>` +
        `<div class="fd-binary-btns" style="margin-top:14px"><button type="button" class="primary fd-act-reveal">📂 在檔案總管開啟</button></div>` +
        `</div>`;
    } else if (mode === "pdf") {
      body.classList.add("is-iframe-body");
      body.innerHTML =
        `<div class="fd-html-bar"><span>📄 PDF 沙盒預覽（已隔離腳本與同源權限）</span><button type="button" class="fd-act-sysopen">🚀 用系統程式開啟</button></div>` +
        `<iframe class="fd-html-iframe" sandbox="" referrerpolicy="no-referrer" src="/api/file/raw?path=${encodeURIComponent(data.path)}"></iframe>`;
    } else if (mode === "archive") {
      body.innerHTML = renderArchiveBody(data);
      const filterIn = $id("fdaFilterInput");
      const tbody = $id("fdaTbody");
      if (filterIn && tbody) {
        filterIn.addEventListener("input", () => {
          const q = filterIn.value.trim().toLowerCase();
          tbody.querySelectorAll("tr").forEach((tr) => {
            tr.style.display = !q || (tr.dataset.name || "").includes(q) ? "" : "none";
          });
        });
      }
    } else if (mode === "binary") {
      body.innerHTML = renderBinaryCard(data);
    } else {
      body.innerHTML = renderCodeTable(data.content || "", data.startLine, data.endLine);
      if (data.startLine > 0) {
        requestAnimationFrame(() => {
          const target = document.getElementById("filePreviewTargetLine");
          if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
        });
      }
    }

    // Bind inline card action buttons
    body.querySelectorAll(".fd-act-reveal").forEach((b) => {
      b.addEventListener("click", () => revealInExplorer(data.path, b));
    });
    body.querySelectorAll(".fd-act-sysopen").forEach((b) => {
      b.addEventListener("click", () => openWithSystemApp(data.path, b));
    });
    body.querySelectorAll(".fd-act-copy").forEach((b) => {
      b.addEventListener("click", () => {
        navigator.clipboard?.writeText(data.path || "");
        flashBtn(b, "✓ 已複製路徑", b.textContent);
      });
    });
  }

  async function openFilePreviewStudio(rawPath) {
    const bd = $id("filePreviewDrawer");
    const body = $id("fileDrawerBody");
    if (!bd || !body) return;
    isExpanded = localStorage.getItem(LS_EXPANDED_KEY) === "1";
    applyDrawerLayoutState();

    $id("fileDrawerName").textContent = "載入中…";
    $id("fileDrawerPath").textContent = rawPath;
    if ($id("fileDrawerModeWrap")) $id("fileDrawerModeWrap").style.display = "none";
    body.classList.remove("is-iframe-body");
    body.innerHTML = `<div style="color:var(--muted);padding:24px;text-align:center">📂 讀取本機檔案中…</div>`;
    bd.classList.add("show");

    try {
      const data = await window.api(`/api/file/preview?path=${encodeURIComponent(rawPath)}`);
      const ext = String(data.ext || "").toLowerCase();

      // Defensive frontend fallback (handles even an un-restarted older server.py!)
      if (data.kind === "code") {
        if (ext === ".html" || ext === ".htm") {
          data.kind = "html";
        } else if (ext === ".zip" || ext === ".whl" || ext === ".jar") {
          data.kind = "archive";
          data.content = "";
          data.totalLines = 0;
          data.truncated = false;
        } else if (looksLikeBinaryText(data.content || "", ext)) {
          data.kind = "binary";
          data.content = "";
          data.totalLines = 0;
          data.truncated = false;
        }
      }

      currentFile = data;
      currentMode = pickInitialMode(data);

      const lineTag = data.startLine
        ? ` (L${data.startLine}${data.endLine && data.endLine !== data.startLine ? "-L" + data.endLine : ""})`
        : "";
      const icoMap = { html: "🌐", markdown: "📝", image: "🖼️", video: "🎬", audio: "🔊", pdf: "📕", archive: "📦", binary: "💾" };
      const ico = icoMap[data.kind] || "📄";
      $id("fileDrawerName").textContent = `${ico} ${data.name}${lineTag}`;
      $id("fileDrawerPath").textContent =
        `${data.path} · ${fmtBytes(data.size)}` +
        (data.totalLines ? ` · ${data.totalLines} 行` : "") +
        (data.truncated ? " · 已截斷前 512KB" : "");
      $id("fileDrawerPath").title = data.path;

      renderModeDropdown(data);
      renderCurrentBody();
    } catch (e) {
      currentFile = { path: rawPath, content: "", kind: "binary", name: rawPath.split(/[\\/]/).pop() || "檔案", ext: "" };
      currentMode = "binary";
      if ($id("fileDrawerModeWrap")) $id("fileDrawerModeWrap").style.display = "none";
      $id("fileDrawerName").textContent = "⚠️ 無法預覽檔案";
      body.innerHTML =
        `<div style="color:#fda4af;padding:18px;line-height:1.7">` +
        `讀取失敗：${esc(e?.message || e)}<br><br>` +
        `<span style="color:var(--muted)">仍可點擊右上角「📂 總管開啟」或「📋 複製路徑」直接在本機存取。</span>` +
        `</div>`;
    }
  }

  function closeFilePreviewStudio() {
    $id("filePreviewDrawer")?.classList.remove("show");
    $id("fileDrawerModeMenu")?.classList.remove("open");
  }

  /* ---------- Drag Resizer + Header Controls ---------- */
  function initDrawerControls() {
    const bd = $id("filePreviewDrawer");
    const drawer = bd?.querySelector(".file-drawer");
    if (!bd || !drawer) return;

    // Resizer handle on left edge
    if (!$id("fileDrawerResizer")) {
      const handle = document.createElement("div");
      handle.id = "fileDrawerResizer";
      handle.className = "fd-resizer";
      handle.title = "拖曳調整預覽寬度（雙擊重置）";
      drawer.prepend(handle);

      let dragging = false;
      handle.addEventListener("mousedown", (e) => {
        if (isExpanded) return;
        e.preventDefault();
        dragging = true;
        document.body.classList.add("fd-resizing");
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const w = Math.max(420, Math.min(Math.round(window.innerWidth * 0.95), window.innerWidth - e.clientX));
        drawer.style.width = `${w}px`;
      });
      window.addEventListener("mouseup", () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove("fd-resizing");
        const w = Math.round(drawer.getBoundingClientRect().width);
        if (w >= 420) localStorage.setItem(LS_WIDTH_KEY, String(w));
      });
      handle.addEventListener("dblclick", () => {
        localStorage.removeItem(LS_WIDTH_KEY);
        drawer.style.width = "";
      });
    }

    // Replace/wire header buttons (clone to avoid duplicate listeners from analytics.js)
    const rewire = (id, fn) => {
      const old = $id(id);
      if (!old) return;
      const clone = old.cloneNode(true);
      old.parentNode.replaceChild(clone, old);
      clone.addEventListener("click", fn);
    };

    rewire("fileDrawerCloseBtn", closeFilePreviewStudio);
    rewire("fileDrawerCopyPathBtn", (e) => {
      if (!currentFile?.path) return;
      navigator.clipboard?.writeText(currentFile.path);
      flashBtn(e.currentTarget, "✓ 已複製路徑", "📋 複製路徑");
    });
    rewire("fileDrawerCopyTextBtn", (e) => {
      if (!currentFile?.content) return;
      navigator.clipboard?.writeText(currentFile.content);
      flashBtn(e.currentTarget, "✓ 已複製內容", "📄 複製內容");
    });
    rewire("fileDrawerRevealBtn", (e) => {
      if (!currentFile?.path) return;
      revealInExplorer(currentFile.path, e.currentTarget);
    });
    rewire("fileDrawerExpandBtn", () => {
      isExpanded = !isExpanded;
      localStorage.setItem(LS_EXPANDED_KEY, isExpanded ? "1" : "0");
      applyDrawerLayoutState();
    });

    // Mode dropdown toggle & selection
    const modeBtn = $id("fileDrawerModeBtn");
    const modeMenu = $id("fileDrawerModeMenu");
    if (modeBtn && modeMenu) {
      modeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        modeMenu.classList.toggle("open");
      });
      modeMenu.addEventListener("click", (e) => {
        const item = e.target.closest(".fd-mode-item");
        if (!item || !currentFile) return;
        e.stopPropagation();
        if (item.dataset.setdef === "1") {
          const ext = String(currentFile.ext || "").toLowerCase();
          if (ext && currentMode && currentMode !== "html-interactive") {
            saveExtDefault(ext, currentMode);
            renderModeDropdown(currentFile);
            flashBtn(modeBtn, `✓ 已設為 *${ext} 預設`, modeBtn.textContent, 1300);
          }
          modeMenu.classList.remove("open");
          return;
        }
        const m = item.dataset.mode;
        if (m) {
          currentMode = m;
          modeMenu.classList.remove("open");
          renderModeDropdown(currentFile);
          renderCurrentBody();
        }
      });
      document.addEventListener("click", (e) => {
        if (!e.target.closest("#fileDrawerModeWrap")) {
          modeMenu.classList.remove("open");
        }
      });
    }
  }

  /* ---------- Hover Quick-Action Pill on `a.local-file-link` ---------- */
  function initFileLinkHoverBar() {
    if ($id("fileLinkHoverBar")) return;
    const bar = document.createElement("div");
    bar.id = "fileLinkHoverBar";
    bar.className = "fl-hover-bar";
    bar.innerHTML =
      `<span class="fl-hb-path" id="flHbPath"></span>` +
      `<button type="button" class="fl-hb-btn" id="flHbCopy" title="複製本機完整路徑">📋</button>` +
      `<button type="button" class="fl-hb-btn" id="flHbReveal" title="在檔案總管開啟並選取此檔">📂</button>`;
    document.body.appendChild(bar);

    let activePath = "";
    let hideTimer = null;

    const showFor = (link) => {
      const p = (link.dataset.path || "").replace(/#L\d+(?:-L\d+)?$/i, "");
      if (!p) return;
      clearTimeout(hideTimer);
      activePath = p;
      const rect = link.getBoundingClientRect();
      const shortPath = p.length > 46 ? "…" + p.slice(-45) : p;
      const pathSpan = $id("flHbPath");
      if (pathSpan) {
        pathSpan.textContent = shortPath;
        pathSpan.title = p;
      }
      bar.classList.add("show");
      const bw = bar.offsetWidth || 220;
      const left = Math.max(8, Math.min(window.innerWidth - bw - 8, rect.left));
      const top = rect.top > 42 ? rect.top - 34 : rect.bottom + 6;
      bar.style.left = `${Math.round(left)}px`;
      bar.style.top = `${Math.round(top)}px`;
    };

    const scheduleHide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => bar.classList.remove("show"), 260);
    };

    document.addEventListener("mouseover", (e) => {
      const link = e.target.closest?.("a.local-file-link");
      if (link) {
        showFor(link);
      } else if (e.target.closest?.("#fileLinkHoverBar")) {
        clearTimeout(hideTimer);
      }
    });
    document.addEventListener("mouseout", (e) => {
      if (e.target.closest?.("a.local-file-link") || e.target.closest?.("#fileLinkHoverBar")) {
        scheduleHide();
      }
    });

    $id("flHbCopy")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!activePath) return;
      navigator.clipboard?.writeText(activePath);
      flashBtn(e.currentTarget, "✓", "📋", 1000);
    });
    $id("flHbReveal")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!activePath) return;
      revealInExplorer(activePath, e.currentTarget);
    });
  }

  function bootstrap() {
    initDrawerControls();
    initFileLinkHoverBar();
    if (window.V07) {
      window.V07.openFilePreview = openFilePreviewStudio;
      window.V07.closeFilePreview = closeFilePreviewStudio;
    }
    window.FilePreviewStudio = {
      open: openFilePreviewStudio,
      close: closeFilePreviewStudio,
      reveal: revealInExplorer,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
