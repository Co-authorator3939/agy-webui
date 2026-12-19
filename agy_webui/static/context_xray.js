/* Context X-Ray Drawer — Zero-quota live context inspector for AGY WebUI */
(function () {
  "use strict";

  const state = {
    open: false,
    tab: "heavy", // heavy | capsule | timeline | rules
    loading: false,
    data: null,
    error: "",
    filterText: "",
    reverseOrder: true,
    expandedItems: Object.create(null), // stepKey -> { loading, detail, error }
  };

  const esc = window.AgyCommon.escHtml;

  function fmtTok(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return "0";
    if (v >= 100000) return Math.round(v / 1000) + "K";
    if (v >= 1000) return (v / 1000).toFixed(1) + "K";
    return String(Math.round(v));
  }

  function fmtTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      const ss = String(d.getSeconds()).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    } catch (_) {
      return "";
    }
  }

  function getActiveSessionId() {
    if (window.state && window.state.sessionId) return String(window.state.sessionId);
    return "";
  }

  function getActiveCwd() {
    const inp = document.getElementById("cwdInput");
    return inp ? String(inp.value || "").trim() : "";
  }

  function ensureDom() {
    if (document.getElementById("ctxXrayDrawer")) return;

    const backdrop = document.createElement("div");
    backdrop.id = "ctxXrayBackdrop";
    backdrop.className = "ctx-xray-backdrop";
    backdrop.addEventListener("click", () => close());

    const drawer = document.createElement("aside");
    drawer.id = "ctxXrayDrawer";
    drawer.className = "ctx-xray-drawer";
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-label", "上下文即時透視鏡");
    drawer.innerHTML = `
      <div class="ctx-xray-head">
        <div class="ctx-xray-title-wrap">
          <div class="ctx-xray-title">🔍 上下文即時透視鏡</div>
          <div class="ctx-xray-sub" id="ctxXraySub">0 雲端額度 · 實時讀取本機對話日誌</div>
        </div>
        <div class="ctx-xray-actions">
          <button type="button" class="ctx-xray-btn" id="ctxXrayRefreshBtn" title="重新讀取最新上下文（0 額度）">🔄 更新</button>
          <button type="button" class="ctx-xray-btn ctx-xray-close" id="ctxXrayCloseBtn" title="關閉 (Esc)">✕</button>
        </div>
      </div>
      <div class="ctx-xray-kpi" id="ctxXrayKpi"></div>
      <div class="ctx-xray-tabs" id="ctxXrayTabs">
        <button type="button" class="ctx-xray-tab active" data-tab="heavy">🔥 吃量排行</button>
        <button type="button" class="ctx-xray-tab" data-tab="capsule">📦 壓縮摘要</button>
        <button type="button" class="ctx-xray-tab" data-tab="timeline">💬 視窗明細</button>
        <button type="button" class="ctx-xray-tab" data-tab="rules">📜 規則與系統</button>
      </div>
      <div class="ctx-xray-body" id="ctxXrayBody"></div>
    `;

    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);

    drawer.querySelector("#ctxXrayCloseBtn").addEventListener("click", () => close());
    drawer.querySelector("#ctxXrayRefreshBtn").addEventListener("click", () => refresh());
    drawer.querySelectorAll(".ctx-xray-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tab = btn.getAttribute("data-tab") || "heavy";
        syncTabs();
        renderBody();
      });
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.open) {
        close();
      }
    });
  }

  function syncTabs() {
    const drawer = document.getElementById("ctxXrayDrawer");
    if (!drawer) return;
    drawer.querySelectorAll(".ctx-xray-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-tab") === state.tab);
    });
  }

  function mapSegmentKeyToTab(segKey) {
    if (segKey === "capsule") return "capsule";
    if (segKey === "system" || segKey === "tools") return "rules";
    if (segKey === "messages" || segKey === "output") return "timeline";
    return "heavy";
  }

  async function open(initialTab) {
    ensureDom();
    if (initialTab) {
      state.tab = initialTab;
    }
    state.open = true;
    // Unpin ctxPopover so it doesn't overlap the drawer
    const wrap = document.getElementById("ctxWrap");
    if (wrap) wrap.classList.remove("pinned");

    const backdrop = document.getElementById("ctxXrayBackdrop");
    const drawer = document.getElementById("ctxXrayDrawer");
    if (backdrop) backdrop.classList.add("open");
    if (drawer) drawer.classList.add("open");
    syncTabs();
    await refresh();
  }

  function close() {
    state.open = false;
    const backdrop = document.getElementById("ctxXrayBackdrop");
    const drawer = document.getElementById("ctxXrayDrawer");
    if (backdrop) backdrop.classList.remove("open");
    if (drawer) drawer.classList.remove("open");
  }

  async function refresh() {
    const sid = getActiveSessionId();
    if (!sid) {
      state.data = null;
      state.error = "尚未選取任何對話，請先從左側清單開啟一個對話。";
      renderAll();
      return;
    }
    state.loading = true;
    state.error = "";
    state.expandedItems = Object.create(null);
    renderAll();

    try {
      const qs = new URLSearchParams({ sessionId: sid, cwd: getActiveCwd() });
      const res = await fetch(`/api/context/inspect?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok || !json.ok) {
        state.error = json.error || `讀取失敗 (${res.status})`;
        state.data = null;
      } else {
        state.data = json;
      }
    } catch (err) {
      state.error = "無法連線到本機伺服器：" + (err && err.message ? err.message : String(err));
      state.data = null;
    } finally {
      state.loading = false;
      renderAll();
    }
  }

  async function toggleItemDetail(stepIndex, itemKey) {
    const cur = state.expandedItems[itemKey];
    if (cur && !cur.loading) {
      delete state.expandedItems[itemKey];
      renderBody();
      return;
    }
    const sid = (state.data && state.data.sessionId) || getActiveSessionId();
    if (!sid) return;
    state.expandedItems[itemKey] = { loading: true, detail: null, error: "" };
    renderBody();

    try {
      const qs = new URLSearchParams({ sessionId: sid, stepIndex: String(stepIndex) });
      const res = await fetch(`/api/context/item?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok || !json.ok) {
        state.expandedItems[itemKey] = { loading: false, detail: null, error: json.error || "讀取失敗" };
      } else {
        state.expandedItems[itemKey] = { loading: false, detail: json, error: "" };
      }
    } catch (err) {
      state.expandedItems[itemKey] = { loading: false, detail: null, error: String(err) };
    }
    renderBody();
  }

  function copyText(text, btn) {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text || "").then(() => {
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = "✓ 已複製";
      setTimeout(() => {
        btn.textContent = old;
      }, 1200);
    }).catch(() => {});
  }

  function catBadge(cat) {
    if (cat === "capsule") return `<span class="ctx-xray-badge badge-capsule">壓縮摘要</span>`;
    if (cat === "tool_io") return `<span class="ctx-xray-badge badge-tool">工具輸出</span>`;
    return `<span class="ctx-xray-badge badge-dlg">對話/思考</span>`;
  }

  function renderDetailBox(itemKey) {
    const exp = state.expandedItems[itemKey];
    if (!exp) return "";
    if (exp.loading) {
      return `<div class="ctx-xray-detail"><div class="ctx-xray-muted">正在讀取本機完整原文…</div></div>`;
    }
    if (exp.error) {
      return `<div class="ctx-xray-detail"><div class="ctx-xray-err">⚠️ ${esc(exp.error)}</div></div>`;
    }
    const d = exp.detail || {};
    const srcLbl = d.source === "transcript_full" ? "完整日誌 (未截斷)" : (d.source || "本機日誌");
    let parts = [];
    if (d.content) {
      parts.push(`<div class="ctx-xray-pre-wrap"><div class="ctx-xray-pre-head"><span>內容原文 · ${esc(srcLbl)}${d.truncated ? "（已限 120K 字）" : ""}</span><button type="button" class="ctx-xray-mini-btn" data-copy-key="${esc(itemKey)}" data-copy-field="content">📋 複製</button></div><pre class="ctx-xray-pre">${esc(d.content)}</pre></div>`);
    }
    if (d.thinking) {
      parts.push(`<div class="ctx-xray-pre-wrap"><div class="ctx-xray-pre-head"><span>思考過程 (Thinking)</span><button type="button" class="ctx-xray-mini-btn" data-copy-key="${esc(itemKey)}" data-copy-field="thinking">📋 複製</button></div><pre class="ctx-xray-pre ctx-xray-pre-think">${esc(d.thinking)}</pre></div>`);
    }
    if (d.toolCallsText) {
      parts.push(`<div class="ctx-xray-pre-wrap"><div class="ctx-xray-pre-head"><span>工具呼叫明細（已自動展開換行）</span><button type="button" class="ctx-xray-mini-btn" data-copy-key="${esc(itemKey)}" data-copy-field="toolCallsText">📋 複製</button></div><pre class="ctx-xray-pre ctx-xray-pre-tool">${esc(d.toolCallsText)}</pre></div>`);
    }
    if (!parts.length) {
      parts.push(`<div class="ctx-xray-muted">（此步驟無文字內容）</div>`);
    }
    return `<div class="ctx-xray-detail">${parts.join("")}</div>`;
  }

  function renderKpi() {
    const kpi = document.getElementById("ctxXrayKpi");
    const sub = document.getElementById("ctxXraySub");
    if (!kpi) return;
    if (state.loading && !state.data) {
      kpi.innerHTML = `<div class="ctx-xray-muted">載入中…</div>`;
      return;
    }
    if (!state.data || !state.data.summary) {
      kpi.innerHTML = "";
      return;
    }
    const s = state.data.summary;
    if (sub) {
      const modeTxt = state.data.mode === "local"
        ? "🏠 本地模型 單聊"
        : (state.data.mode === "claude" ? `✦ ${s.model || "Claude Code"}` : `☁️ ${s.model || "AGY 對話"}`);
      sub.textContent = `${modeTxt} · 0 雲端額度實時解析`;
    }
    const segs = Array.isArray(s.segments) ? s.segments.filter((x) => Number(x.tokens || 0) > 0) : [];
    const maxW = Math.max(1, Number(s.maxWindow || 512000));
    let segBar = "";
    for (const seg of segs) {
      const w = Math.max(1.2, Math.min(100, (Number(seg.tokens || 0) / maxW) * 100));
      segBar += `<div class="ctx-seg-piece" style="width:${w.toFixed(2)}%;background:${esc(seg.color || "#38bdf8")}" title="${esc(seg.label)}: ~${fmtTok(seg.tokens)}"></div>`;
    }

    kpi.innerHTML = `
      <div class="ctx-xray-kpi-grid">
        <div class="ctx-xray-kpi-card">
          <div class="ctx-xray-kpi-lbl">已用上下文容量 (Token)</div>
          <div class="ctx-xray-kpi-val">${fmtTok(s.totalTokens)} <span>/ ${fmtTok(maxW)} (${Number(s.usedPct || 0).toFixed(1)}%)</span></div>
        </div>
        <div class="ctx-xray-kpi-card">
          <div class="ctx-xray-kpi-lbl">快取命中</div>
          <div class="ctx-xray-kpi-val">${s.cacheHitPct > 0 ? "⚡ " + s.cacheHitPct + "%" : (state.data.mode === "local" ? "🏠 本地" : "--")}</div>
        </div>
        <div class="ctx-xray-kpi-card">
          <div class="ctx-xray-kpi-lbl">視窗內條目</div>
          <div class="ctx-xray-kpi-val">${s.windowMessages || 0} 則對話 <span>· ${s.toolOutputCount || 0} 工具</span></div>
        </div>
      </div>
      ${segBar ? `<div class="ctx-seg-track" style="margin-top:8px">${segBar}</div>` : ""}
    `;
  }

  function renderHeavyTab(data) {
    const heavy = Array.isArray(data.topHeavy) ? data.topHeavy : [];
    const deltas = Array.isArray(data.turnDeltas) ? data.turnDeltas : [];
    const maxTok = heavy.length ? Math.max(1, Number(heavy[0].tokens || 1)) : 1;

    let html = `<div class="ctx-xray-section-title">🔥 最吃容量項目排行（點卡片展開完整原文）</div>`;
    if (!heavy.length) {
      html += `<div class="ctx-xray-empty">目前視窗內尚無對話或工具記錄。</div>`;
    } else {
      html += `<div class="ctx-xray-list">`;
      heavy.forEach((it, idx) => {
        const key = `heavy:${it.id || it.stepIndex}`;
        const pct = Math.max(4, Math.min(100, (Number(it.tokens || 0) / maxTok) * 100));
        const isOpen = Boolean(state.expandedItems[key]);
        html += `
          <div class="ctx-xray-card ${isOpen ? "expanded" : ""}">
            <div class="ctx-xray-card-head" data-toggle-step="${esc(it.stepIndex)}" data-toggle-key="${esc(key)}">
              <div class="ctx-xray-card-left">
                <span class="ctx-xray-rank">#${idx + 1}</span>
                ${catBadge(it.category)}
                <span class="ctx-xray-card-lbl">${esc(it.label)}</span>
              </div>
              <div class="ctx-xray-card-right">
                <span class="ctx-xray-tok">~${fmtTok(it.tokens)} tok</span>
                <span class="ctx-xray-caret">${isOpen ? "▾" : "▸"}</span>
              </div>
            </div>
            <div class="ctx-xray-bar-bg"><div class="ctx-xray-bar-fill cat-${esc(it.category)}" style="width:${pct.toFixed(1)}%"></div></div>
            <div class="ctx-xray-preview">${esc(it.preview)}</div>
            ${renderDetailBox(key)}
          </div>
        `;
      });
      html += `</div>`;
    }

    if (deltas.length) {
      html += `<div class="ctx-xray-section-title" style="margin-top:16px">📈 最近每輪 Token 變化（抓暴增兇手）</div>`;
      html += `<div class="ctx-xray-deltas">`;
      deltas.slice().reverse().forEach((d) => {
        const sign = d.delta > 0 ? `+${fmtTok(d.delta)}` : (d.delta < 0 ? `${fmtTok(d.delta)}` : "首輪");
        const cls = d.delta >= 6000 ? "delta-hot" : (d.delta > 0 ? "delta-up" : "delta-flat");
        html += `
          <div class="ctx-xray-delta-row">
            <span class="ctx-xray-delta-time">${esc(fmtTime(d.createdAt) || ("#" + d.stepIndex))}</span>
            <span class="ctx-xray-delta-tot">${fmtTok(d.promptTotal)}</span>
            <span class="ctx-xray-delta-chg ${cls}">${esc(sign)}</span>
            <span class="ctx-xray-delta-prev" title="${esc(d.preview)}">${esc(d.preview || "—")}</span>
          </div>
        `;
      });
      html += `</div>`;
    }
    return html;
  }

  function renderCapsuleTab(data) {
    const cap = data.capsule || {};
    if (!cap.present) {
      return `
        <div class="ctx-xray-empty">
          <div style="font-size:14px;margin-bottom:6px">📦 本對話目前尚未經過 /compact 壓縮</div>
          <div class="ctx-xray-muted">所有對話與工具輸出皆以完整原文保留在「💬 視窗明細」中。</div>
        </div>
      `;
    }
    const secs = Array.isArray(cap.sections) ? cap.sections : [];
    let metaChips = [
      `約 ~${fmtTok(cap.tokens)} tok`,
      `${Number(cap.chars || 0).toLocaleString()} 字元`,
    ];
    if (cap.createdAt) metaChips.push(`壓縮於 ${fmtTime(cap.createdAt)}`);
    if (cap.artifactsMentioned) metaChips.push(`含 ${cap.artifactsMentioned} 筆產物清單`);
    if (cap.subagentsMentioned) metaChips.push(`含 ${cap.subagentsMentioned} 個子代理紀錄`);

    let secHtml = "";
    if (secs.length) {
      secHtml = `<div class="ctx-xray-chips">` + secs.map((s) => `<span class="ctx-xray-chip">${esc(s.title)} · ~${fmtTok(s.tokens)}</span>`).join("") + `</div>`;
    }

    return `
      <div class="ctx-xray-section-title">📦 最近一次 /compact 壓縮前情摘要（確認 AI 記住了什麼）</div>
      <div class="ctx-xray-meta-line">${metaChips.map((c) => `<span>${esc(c)}</span>`).join(" · ")}</div>
      ${secHtml}
      <div class="ctx-xray-pre-wrap" style="margin-top:10px">
        <div class="ctx-xray-pre-head">
          <span>摘要原文${cap.truncated ? "（已限 60K 字）" : ""}</span>
          <button type="button" class="ctx-xray-mini-btn" id="ctxXrayCopyCapsuleBtn">📋 複製全文</button>
        </div>
        <pre class="ctx-xray-pre ctx-xray-pre-tall">${esc(cap.text || "")}</pre>
      </div>
    `;
  }

  function renderTimelineTab(data) {
    const allItems = Array.isArray(data.items) ? data.items : [];
    const q = (state.filterText || "").trim().toLowerCase();
    let list = allItems;
    if (q) {
      list = allItems.filter((it) => {
        const hay = `${it.label || ""} ${it.toolName || ""} ${it.preview || ""}`.toLowerCase();
        return hay.includes(q);
      });
    }
    if (state.reverseOrder) {
      list = list.slice().reverse();
    }

    let html = `
      <div class="ctx-xray-toolbar">
        <input type="text" id="ctxXraySearchInput" class="ctx-xray-search" placeholder="篩選對話、工具名稱或關鍵字…" value="${esc(state.filterText)}">
        <button type="button" class="ctx-xray-btn" id="ctxXrayOrderBtn">${state.reverseOrder ? "⬇ 新到舊" : "⬆ 舊到新"}</button>
      </div>
      <div class="ctx-xray-muted" style="margin-bottom:8px">壓縮點之後共 ${allItems.length} 筆（顯示 ${list.length} 筆，點擊任意筆展開完整原文）</div>
    `;

    if (!list.length) {
      html += `<div class="ctx-xray-empty">沒有符合條件的條目。</div>`;
      return html;
    }

    html += `<div class="ctx-xray-list">`;
    list.forEach((it) => {
      const key = `tl:${it.id || it.stepIndex}`;
      const isOpen = Boolean(state.expandedItems[key]);
      html += `
        <div class="ctx-xray-card ${isOpen ? "expanded" : ""}">
          <div class="ctx-xray-card-head" data-toggle-step="${esc(it.stepIndex)}" data-toggle-key="${esc(key)}">
            <div class="ctx-xray-card-left">
              ${catBadge(it.category)}
              <span class="ctx-xray-card-lbl">${esc(it.label)}</span>
            </div>
            <div class="ctx-xray-card-right">
              <span class="ctx-xray-time">${esc(fmtTime(it.createdAt))}</span>
              <span class="ctx-xray-tok">~${fmtTok(it.tokens)}</span>
              <span class="ctx-xray-caret">${isOpen ? "▾" : "▸"}</span>
            </div>
          </div>
          <div class="ctx-xray-preview">${esc(it.preview)}</div>
          ${renderDetailBox(key)}
        </div>
      `;
    });
    html += `</div>`;
    return html;
  }

  function renderRulesTab(data) {
    const env = data.rulesAndEnv || {};
    const gm = env.geminiMd || {};
    const mcps = Array.isArray(env.mcpServers) ? env.mcpServers : [];
    const art = env.artifacts || {};

    const isLocal = data.mode === "local";
    let html = `<div class="ctx-xray-note-box">💡 ${esc(env.systemNote || "")}</div>`;

    const isClaude = data.mode === "claude";
    const ruleHeading = isLocal
      ? "📜 本地系統提示詞（System Prompt）"
      : (isClaude ? "📜 Claude 專案規則檔（CLAUDE.md）" : "📜 全域規則檔（GEMINI.md / 系統提示詞）");
    html += `<div class="ctx-xray-section-title" style="margin-top:14px">${ruleHeading}</div>`;
    if (gm.found) {
      html += `
        <div class="ctx-xray-meta-line"><span>${esc(gm.path)}</span> · <span>約 ~${fmtTok(gm.tokens)} tok (${Number(gm.chars || 0).toLocaleString()} 字)</span></div>
        <div class="ctx-xray-pre-wrap" style="margin-top:6px">
          <div class="ctx-xray-pre-head">
            <span>${isLocal ? "System Prompt 原文" : "規則原文"}</span>
            <button type="button" class="ctx-xray-mini-btn" id="ctxXrayCopyGeminiBtn">📋 複製</button>
          </div>
          <pre class="ctx-xray-pre">${esc(gm.content || "")}</pre>
        </div>
      `;
    } else {
      html += `<div class="ctx-xray-muted">${isLocal ? "未設定自訂本地 System Prompt。" : "目前工作區未偵測到 GEMINI.md。"}</div>`;
    }

    html += `<div class="ctx-xray-section-title" style="margin-top:16px">${isLocal ? "🔧 已啟用本地 Agent 工具" : `🧩 已掛載 MCP 伺服器（共 ${mcps.length} 個）`}</div>`;
    if (!mcps.length) {
      html += `<div class="ctx-xray-muted">${isLocal ? "純對話模式（未啟用本地工具）。" : "無自訂 MCP 伺服器。"}</div>`;
    } else {
      html += `<div class="ctx-xray-list">`;
      mcps.forEach((m) => {
        html += `
          <div class="ctx-xray-card">
            <div class="ctx-xray-card-head" style="cursor:default">
              <div class="ctx-xray-card-left"><span class="ctx-xray-badge badge-tool">${isLocal ? "LOCAL" : "MCP"}</span><span class="ctx-xray-card-lbl">${esc(m.name)}</span></div>
              <div class="ctx-xray-card-right"><span class="ctx-xray-tok">${m.toolCount || 0} 工具 · ~${fmtTok(m.schemaTokens)} tok</span></div>
            </div>
            <div class="ctx-xray-chips" style="margin-top:6px">${(m.tools || []).map((t) => `<span class="ctx-xray-chip">${esc(t)}</span>`).join("")}</div>
          </div>
        `;
      });
      html += `</div>`;
    }

    if (data.mode === "agy") {
      html += `<div class="ctx-xray-section-title" style="margin-top:16px">🗂 本對話產物目錄（Artifacts）</div>`;
      html += `<div class="ctx-xray-meta-line">產物檔 ${art.totalFiles || 0} 個 · 使用者上傳媒體 ${art.userUploadedCount || 0} 個</div>`;
      if (art.recent && art.recent.length) {
        html += `<div class="ctx-xray-chips" style="margin-top:6px">${art.recent.map((f) => `<span class="ctx-xray-chip">${esc(f)}</span>`).join("")}</div>`;
      }
    }
    return html;
  }

  function renderBody() {
    const body = document.getElementById("ctxXrayBody");
    if (!body) return;

    if (state.loading && !state.data) {
      body.innerHTML = `<div class="ctx-xray-empty">🔍 正在解析本機上下文日誌（0 額度）…</div>`;
      return;
    }
    if (state.error) {
      body.innerHTML = `<div class="ctx-xray-empty ctx-xray-err">⚠️ ${esc(state.error)}</div>`;
      return;
    }
    if (!state.data) {
      body.innerHTML = `<div class="ctx-xray-empty">尚未載入上下文資料。</div>`;
      return;
    }

    let html = "";
    if (state.tab === "heavy") html = renderHeavyTab(state.data);
    else if (state.tab === "capsule") html = renderCapsuleTab(state.data);
    else if (state.tab === "timeline") html = renderTimelineTab(state.data);
    else html = renderRulesTab(state.data);

    body.innerHTML = html;

    // Bind expandable cards
    body.querySelectorAll("[data-toggle-step]").forEach((el) => {
      el.addEventListener("click", () => {
        const step = Number(el.getAttribute("data-toggle-step"));
        const key = el.getAttribute("data-toggle-key") || "";
        if (!Number.isNaN(step) && key) {
          toggleItemDetail(step, key);
        }
      });
    });

    // Bind detail copy buttons
    body.querySelectorAll("[data-copy-key]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const k = btn.getAttribute("data-copy-key");
        const f = btn.getAttribute("data-copy-field");
        const exp = state.expandedItems[k];
        if (exp && exp.detail && exp.detail[f]) {
          copyText(exp.detail[f], btn);
        }
      });
    });

    const copyCapBtn = body.querySelector("#ctxXrayCopyCapsuleBtn");
    if (copyCapBtn && state.data.capsule) {
      copyCapBtn.addEventListener("click", () => copyText(state.data.capsule.text || "", copyCapBtn));
    }
    const copyGmBtn = body.querySelector("#ctxXrayCopyGeminiBtn");
    if (copyGmBtn && state.data.rulesAndEnv && state.data.rulesAndEnv.geminiMd) {
      copyGmBtn.addEventListener("click", () => copyText(state.data.rulesAndEnv.geminiMd.content || "", copyGmBtn));
    }

    const searchInp = body.querySelector("#ctxXraySearchInput");
    if (searchInp) {
      searchInp.addEventListener("input", () => {
        state.filterText = searchInp.value;
        const pos = searchInp.selectionStart;
        renderBody();
        const nextInp = document.getElementById("ctxXraySearchInput");
        if (nextInp) {
          nextInp.focus();
          if (typeof pos === "number") nextInp.setSelectionRange(pos, pos);
        }
      });
    }
    const orderBtn = body.querySelector("#ctxXrayOrderBtn");
    if (orderBtn) {
      orderBtn.addEventListener("click", () => {
        state.reverseOrder = !state.reverseOrder;
        renderBody();
      });
    }
  }

  function renderAll() {
    renderKpi();
    renderBody();
  }

  function init() {
    ensureDom();
    // Delegate clicks from ctxPopover rows and the open X-Ray button
    document.addEventListener("click", (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      const openBtn = target.closest("[data-open-ctx-xray]");
      if (openBtn) {
        e.preventDefault();
        e.stopPropagation();
        const tab = openBtn.getAttribute("data-open-ctx-xray") || "heavy";
        open(tab);
        return;
      }
      const segRow = target.closest(".ctx-pop-row[data-seg-key]");
      if (segRow) {
        e.preventDefault();
        e.stopPropagation();
        const segKey = segRow.getAttribute("data-seg-key") || "";
        open(mapSegmentKeyToTab(segKey));
      }
    });
  }

  window.ContextXRayUI = {
    init,
    open,
    close,
    refresh,
    isOpen: () => state.open,
    onSessionChanged: () => {
      if (state.open) refresh();
    },
  };
})();
