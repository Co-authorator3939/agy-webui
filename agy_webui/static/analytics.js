/* AGY WebUI v0.7 — Cosmic Analytics Dashboard, Subagent Inspector, File Preview Drawer, Auto-Approve & 200K/80K Model Guard */
(function () {
  const $id = (id) => document.getElementById(id);

  let currentRange = "latest_reset";
  let currentPeriod = "";
  let currentModelFilter = "";
  let analyticsData = null;
  let ledgerTabMode = "cycles";
  let mvWindowMode = "weekly";
  let mvSortMode = "value";
  let trendHitBoxes = [];
  let currentSubagent = { sessionId: "", parentId: "" };
  let currentPreviewFile = { path: "", content: "" };
  let settings = {
    autoApprove: false,
    autonomyMode: "confirm",
    maxConcurrentWorkers: 3,
    geminiSoftLimit: 320000,
    geminiSwitchWarnTokens: 60000,
    claudeAlwaysWarn: true,
  };
  let pendingSwitch = null;

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  function is200kModel(id) {
    const low = String(id || "").toLowerCase();
    return low.includes("claude") || low.includes("gpt");
  }

  function isGptOssModel(id) {
    const low = String(id || "").toLowerCase();
    return low.includes("gpt-oss") || low.includes("120b") || low === "gpt";
  }

  function getModelDisplayName(id) {
    const opts = window.state?.configOptions || [];
    const mOpt = opts.find((o) => o.id === "model");
    const found = (mOpt?.options || []).find((x) => x.value === id);
    return found ? found.name : id;
  }

  /* =========================================================
   * 1. Settings UI: ⚡ Auto-Approve & 🐾 Cat Autonomy Mode
   * ========================================================= */
  function renderSettingsUI() {
    // Sync integrated Mode dropdown with autoApprove state
    const modeSel = document.querySelector('#configBar select[data-config-id="mode"]');
    if (modeSel) {
      const on = Boolean(settings.autoApprove);
      modeSel.classList.toggle("mode-auto-approve-on", on);
      if (on) {
        modeSel.value = "__auto_approve__";
      } else {
        const modeOpt = (window.state?.configOptions || []).find((o) => o.id === "mode");
        if (modeOpt && modeOpt.currentValue) modeSel.value = modeOpt.currentValue;
      }
    }
    const poolSel = $id("poolCapSel");
    if (poolSel && settings.maxConcurrentWorkers) {
      const cap = Number(settings.maxConcurrentWorkers);
      poolSel.value = String(cap);
      if (typeof window.applyPoolStatus === "function") {
        window.applyPoolStatus({ ...(window.state?.pool || {}), maxWorkers: cap });
      }
    }
  }

  async function patchSettings(patch) {
    try {
      const r = await window.api("/api/settings", patch);
      if (r.settings) {
        settings = { ...settings, ...r.settings };
        renderSettingsUI();
      }
    } catch (e) {
      window.log?.("[settings] " + e.message);
    }
  }

  function applyStatus(st) {
    if (!st) return;
    if (st.settings) {
      settings = { ...settings, ...st.settings };
      renderSettingsUI();
    }
    if (Array.isArray(st.pendingProposals)) {
      renderProposalBar(st.pendingProposals);
    }
    if (st.localProvider) {
      renderLocalProvider(st.localProvider);
    }
  }

  /* =========================================================
   * 2. Inline Chat Audit Pills & Cat Handoff Proposals
   * ========================================================= */
  let proposalsList = [];
  function renderProposalBar(list) {
    proposalsList = list || [];
    const bar = $id("handoffProposalBar");
    if (!bar) return;
    bar.innerHTML = "";
    for (const p of proposalsList) {
      const card = document.createElement("div");
      card.className = "handoff-proposal-card";
      const tgt = p.targetModel ? getModelDisplayName(p.targetModel) : "維持目前模型";
      const cmpTag = p.needCompact
        ? (p.hard200k ? "🔒 200K 硬鎖：必先 /compact 再切換" : "🗜️ 先 /compact 再交班")
        : "直接切換（不壓縮）";
      card.innerHTML = `
        <div class="handoff-proposal-head">
          <span>🐾 AI 助手提出自主${p.action === "compact" ? "記憶壓縮" : "交班換模型"}申請</span>
          <span style="font-size:11px; color:var(--muted)">${window.escapeHtml(p.createdAt || "")}</span>
        </div>
        <div class="handoff-proposal-meta">
          <div>目標：<strong>${window.escapeHtml(tgt)}</strong> · 動作：<strong>${window.escapeHtml(cmpTag)}</strong> · 目前上下文：<strong>${fmtNum(p.currentTokens)}</strong></div>
          <div>原因：${window.escapeHtml(p.reason || "-")}</div>
          ${p.task ? `<div>接力任務：${window.escapeHtml(p.task)}</div>` : ""}
        </div>
        <div class="handoff-proposal-actions">
          <button class="primary hp-approve">✅ 批准執行</button>
          <button class="hp-dismiss">❌ 略過</button>
        </div>
      `;
      card.querySelector(".hp-approve").onclick = async () => {
        card.querySelector(".hp-approve").disabled = true;
        try {
          await window.api("/api/handoff/execute", {
            sessionId: p.sessionId,
            targetModel: p.targetModel,
            thoughtLevel: p.thoughtLevel,
            compactFirst: p.needCompact,
            taskPrompt: p.task,
            reason: p.reason,
            byCat: true,
            proposalId: p.id,
          });
        } catch (e) {
          window.log?.("[handoff] " + e.message);
        }
      };
      card.querySelector(".hp-dismiss").onclick = () => {
        window.api("/api/handoff/dismiss", { proposalId: p.id }).catch(() => {});
      };
      bar.appendChild(card);
    }
  }

  function buildAutoApprovePillEl(p) {
    const rawStr = p.rawInput ? JSON.stringify(p.rawInput, null, 2) : "";
    const firstLine = String(p.title || "工具執行").replace(/\s+/g, " ").trim();
    const shortTitle = firstLine.length > 56 ? firstLine.slice(0, 56) + "…" : firstLine;
    const pill = document.createElement("div");
    pill.className = "auto-approve-pill";
    pill.title = "點擊查看完整自動放行明細";
    pill.innerHTML = `<span class="aa-txt">⚡ 已自動放行：<strong>${window.escapeHtml(shortTitle)}</strong></span><span class="aa-time">${window.escapeHtml(p.at || "")}</span>`;
    pill.onclick = () => {
      alert(`⚡ 自動放行明細（${p.at || ""}）\n\n選項：${p.optionName || "allow"}\n標題：\n${p.title || "-"}${rawStr ? "\n\n參數：\n" + rawStr.slice(0, 2000) : ""}`);
    };
    return pill;
  }

  function appendAutoApprovePill(p) {
    if (p.sessionId && window.state?.sessionId && p.sessionId !== window.state.sessionId) return;
    // Prefer marking the exact .tool-card inside the AI bubble in amber-gold (in-place, no floating duplicates!)
    if (window.markActiveToolAutoApproved && window.markActiveToolAutoApproved(p)) {
      return;
    }
    const chat = $id("chat");
    if (!chat) return;
    chat.appendChild(buildAutoApprovePillEl(p));
    chat.scrollTop = chat.scrollHeight;
  }

  function appendHandoffStatusPill(p) {
    const chat = $id("chat");
    if (!chat) return;
    const pill = document.createElement("div");
    pill.className = "handoff-status-pill " + (p.status || "");
    pill.textContent = p.message || "";
    chat.appendChild(pill);
    chat.scrollTop = chat.scrollHeight;
  }

  /* =========================================================
   * 3. Model Switch Guard Modal (200K always warn; Gemini >80K warn)
   * ========================================================= */
  async function handleModelChange(selEl, opt, prevValue) {
    const targetVal = selEl.value;
    if (!window.state?.sessionId || targetVal === prevValue) return;
    if (String(window.state.sessionId).startsWith("local_") || String(window.state.sessionId).startsWith("claude_")) {
      try {
        const r = await window.api("/api/config", {
          sessionId: window.state.sessionId,
          configId: opt.id,
          value: targetVal,
        });
        if (r.configOptions && window.renderConfigOptions) window.renderConfigOptions(r.configOptions);
        if (window.V05?.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
      } catch (e) {
        selEl.value = prevValue;
        window.log?.("[local-model] " + e.message);
      }
      return;
    }

    const ctx = window.state?.lastContext || {};
    const curTokens = Number(ctx.totalContextTokens || 0);
    const isCompacted = Boolean(ctx.compactedPending);
    const targetIs200k = is200kModel(targetVal);
    const targetIsGptOss = isGptOssModel(targetVal);
    const warnThreshold = Number(settings.geminiSwitchWarnTokens || 80000);
    const shouldWarn =
      targetIsGptOss ||
      (targetIs200k && settings.claudeAlwaysWarn !== false) ||
      (!targetIs200k && !isCompacted && curTokens > warnThreshold);

    if (!shouldWarn) {
      try {
        const r = await window.api("/api/config", {
          sessionId: window.state.sessionId,
          configId: opt.id,
          value: targetVal,
        });
        if (r.configOptions && window.renderConfigOptions) window.renderConfigOptions(r.configOptions);
        if (window.V05?.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
      } catch (e) {
        selEl.value = prevValue;
        window.log?.("[model] " + e.message);
      }
      return;
    }

    // Revert dropdown temporarily until Master chooses in the modal
    selEl.value = prevValue;
    openModelSwitchModal({
      sessionId: window.state.sessionId,
      fromModel: prevValue,
      targetModel: targetVal,
      curTokens,
      targetIs200k,
      targetIsGptOss,
      compactedPending: Boolean(ctx.compactedPending),
    });
  }

  function openModelSwitchModal(info) {
    pendingSwitch = info;
    const bd = $id("modelSwitchModal");
    const box = $id("modelSwitchBox");
    if (!bd || !box) return;
    const isGptOss = Boolean(info.targetIsGptOss);
    box.classList.toggle("danger-200k", info.targetIs200k || isGptOss);

    const tgtName = getModelDisplayName(info.targetModel);
    const maxWin = info.targetIs200k ? 200000 : 512000;
    const pct = Math.min(100, Math.round((info.curTokens / maxWin) * 100));
    const over200k = info.targetIs200k && info.curTokens > 165000;

    const cancelBtn = $id("msCancelBtn");
    const directBtn = $id("msDirectSwitchBtn");
    const compactBtn = $id("msCompactSwitchBtn");
    const fill = $id("msGaugeFill");

    if (isGptOss) {
      const shortName = tgtName.replace(/\s*\([^)]*\)\s*$/, "").trim() || tgtName;
      $id("msModalTitle").textContent = `🗑️ 骨董模型警報：確定切給 ${shortName} 嗎？`;
      $id("msModalDesc").innerHTML =
        `<strong>${window.escapeHtml(tgtName)}</strong> 是幾年前的骨董級小模型，卻跟 Sonnet / Opus 共用珍貴的 <strong>Claude &amp; GPT 週額度池</strong>（比 Gemini 池貴約 35 倍）！` +
        `<br><span style="color:#fda4af;font-weight:700">真的要把寶貴的額度交給這種骨董垃圾嗎？（建議優先改用主力模型或本地 0 額度模型！）</span>`;
      $id("msGaugeLabel").textContent = `⚠️ 與 Claude 共用高價週額度池 · 強烈建議留在原模型`;
      fill.style.width = "100%";
      fill.style.background = "linear-gradient(90deg, #f97316, #ef4444)";
      if (cancelBtn) {
        cancelBtn.textContent = "🐾 算了，別浪費額度";
        cancelBtn.classList.add("primary");
      }
      if (directBtn) {
        directBtn.textContent = "💸 我偏要切過去";
        directBtn.classList.remove("primary");
      }
      if (compactBtn) compactBtn.style.display = "none";
    } else {
      const isCompacted = Boolean(info.compactedPending);
      const effTokens = isCompacted ? 0 : info.curTokens;
      const effPct = isCompacted ? 4 : Math.min(100, Math.round((effTokens / maxWin) * 100));
      const effOver200k = info.targetIs200k && !isCompacted && info.curTokens > 165000;
      if (isCompacted) box.classList.remove("danger-200k");

      $id("msModalTitle").textContent = info.targetIs200k
        ? (isCompacted
            ? `✅ 已壓縮完成 · 切換至 200K 模型：${tgtName}`
            : `⚠️ 切換至 200K 記憶上限模型：${tgtName}`)
        : `💡 跨模型冷啟動提醒：切換至 ${tgtName}`;

      $id("msModalDesc").innerHTML = info.targetIs200k
        ? (isCompacted
            ? `目標模型 <strong>${window.escapeHtml(tgtName)}</strong> 的記憶上限為 <strong>200K tokens</strong>。<br><span style="color:#5eead4;font-weight:700">目前對話已完成 <code>/compact</code> 瘦身，可直接安心切換！</span>`
            : `目標模型 <strong>${window.escapeHtml(tgtName)}</strong> 的記憶上限只有 <strong>200K tokens</strong>。${
                effOver200k
                  ? '<br><span style="color:#fda4af;font-weight:700">目前對話記憶已逼近或超過 200K！強烈建議先 /compact 再切換。</span>'
                  : "<br>建議先確認目前對話長度，決定是否先執行 <code>/compact</code> 瘦身後再切。"
              }`)
        : `目前對話已累積 <strong>${fmtNum(info.curTokens)} tokens</strong>（超過 80K 提醒線）。直接切換至不同模型會觸發 <strong>0% 快取冷啟動</strong>，一次計入大量未命中 Input 額度。<br>先執行 <code>/compact</code> 再切換可大幅省下週額度！`;

      $id("msGaugeLabel").textContent = isCompacted
        ? `已完成 /compact 瘦身（原 ${fmtNum(info.curTokens)}，下輪更新） · 目標上限 ${fmtNum(maxWin)}`
        : `目前記憶佔用：${fmtNum(info.curTokens)} / 目標上限 ${fmtNum(maxWin)} (${pct}%)`;
      fill.style.width = Math.max(4, effPct) + "%";
      fill.style.background = isCompacted
        ? "linear-gradient(90deg, #14b8a6, #38bdf8)"
        : effOver200k
        ? "linear-gradient(90deg, #f97316, #ef4444)"
        : info.targetIs200k
        ? "linear-gradient(90deg, #f59e0b, #f97316)"
        : "linear-gradient(90deg, #38bdf8, #a855f7)";
      if (cancelBtn) {
        cancelBtn.textContent = "取消";
        cancelBtn.classList.remove("primary");
      }
      if (directBtn) {
        directBtn.textContent = isCompacted ? "✅ 立即切換" : "⚡ 直接切換";
        directBtn.classList.toggle("primary", isCompacted);
      }
      if (compactBtn) compactBtn.style.display = isCompacted ? "none" : "";
    }

    bd.classList.add("show");
  }

  function closeModelSwitchModal() {
    pendingSwitch = null;
    $id("modelSwitchModal")?.classList.remove("show");
  }

  async function confirmModelSwitch(compactFirst) {
    if (!pendingSwitch) return;
    const info = pendingSwitch;
    closeModelSwitchModal();
    try {
      if (compactFirst) {
        await window.api("/api/handoff/execute", {
          sessionId: info.sessionId,
          targetModel: info.targetModel,
          compactFirst: true,
          reason: `使用者選擇先壓縮再切換至 ${getModelDisplayName(info.targetModel)}`,
          byCat: false,
        });
      } else {
        const r = await window.api("/api/config", {
          sessionId: info.sessionId,
          configId: "model",
          value: info.targetModel,
        });
        if (r.configOptions && window.renderConfigOptions) window.renderConfigOptions(r.configOptions);
      }
      if (window.V05?.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
    } catch (e) {
      alert("切換模型失敗：" + e.message);
    }
  }

  /* =========================================================
   * 4. Local File Preview Drawer (Fixes dead file:/// links!)
   * ========================================================= */
  async function openFilePreview(rawPath) {
    const bd = $id("filePreviewDrawer");
    const body = $id("fileDrawerBody");
    if (!bd || !body) return;
    $id("fileDrawerName").textContent = "載入中…";
    $id("fileDrawerPath").textContent = rawPath;
    body.innerHTML = `<div style="color:var(--muted);padding:24px;text-align:center">📂 讀取本機檔案中…</div>`;
    bd.classList.add("show");

    try {
      const data = await window.api(`/api/file/preview?path=${encodeURIComponent(rawPath)}`);
      currentPreviewFile = { path: data.path, content: data.content || "" };
      $id("fileDrawerName").textContent = `📄 ${data.name}` + (data.startLine ? ` (L${data.startLine}${data.endLine && data.endLine !== data.startLine ? "-L" + data.endLine : ""})` : "");
      $id("fileDrawerPath").textContent = `${data.path} · ${fmtNum(data.size)} B${data.totalLines ? ` · ${data.totalLines} 行` : ""}${data.truncated ? " · 已截斷前 512KB" : ""}`;

      if (data.kind === "image") {
        body.innerHTML = `<img class="file-preview-img" src="/api/file/raw?path=${encodeURIComponent(data.path)}" alt="${window.escapeHtml(data.name)}" />`;
      } else if (data.kind === "markdown" && window.renderMarkdown) {
        body.innerHTML = `<div class="report-body" style="padding:0">${window.renderMarkdown(data.content || "")}</div>`;
      } else {
        const lines = String(data.content || "").split("\n");
        const sL = data.startLine || 0;
        const eL = data.endLine || sL;
        let rows = "";
        for (let i = 0; i < lines.length; i++) {
          const ln = i + 1;
          const hl = sL > 0 && ln >= sL && ln <= eL ? " class=\"hl\"" : "";
          const idAttr = ln === sL ? ' id="filePreviewTargetLine"' : "";
          rows += `<tr${hl}${idAttr}><td class="ln">${ln}</td><td class="lc">${window.escapeHtml(lines[i])}</td></tr>`;
        }
        body.innerHTML = `<table class="file-code-table"><tbody>${rows}</tbody></table>`;
        if (sL > 0) {
          requestAnimationFrame(() => {
            const target = document.getElementById("filePreviewTargetLine");
            if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
          });
        }
      }
    } catch (e) {
      currentPreviewFile = { path: rawPath, content: "" };
      $id("fileDrawerName").textContent = "⚠️ 無法預覽檔案";
      body.innerHTML = `<div style="color:#fda4af;padding:16px">讀取失敗：${window.escapeHtml(e.message)}<br><br><span style="color:var(--muted)">仍可點擊右上角「複製路徑」手動開啟。</span></div>`;
    }
  }

  function closeFilePreview() {
    $id("filePreviewDrawer")?.classList.remove("show");
  }

  /* =========================================================
   * 5. Subagent Folder Inspector View
   * ========================================================= */
  async function openSubagent(sessionId, parentId = "") {
    currentSubagent = { sessionId, parentId };
    if (window.V05?.switchView) window.V05.switchView("subagent");
    // Highlight active subagent node in sidebar
    document.querySelectorAll(".subagent-node").forEach((el) => {
      el.classList.toggle("active", el.dataset.subId === sessionId);
    });
    await refreshSubagentDetail();
  }

  async function refreshSubagentDetail() {
    const { sessionId, parentId } = currentSubagent;
    if (!sessionId) return;
    const body = $id("subagentBody");
    const kpi = $id("subagentKpi");
    if (body) body.innerHTML = `<div style="color:var(--muted);padding:20px">🔍 載入子代理工作紀錄中…</div>`;
    try {
      const d = await window.api(`/api/subagent/detail?sessionId=${encodeURIComponent(sessionId)}&parentId=${encodeURIComponent(parentId || "")}`);
      const stTxt = d.status === "running" ? "🟡 執行中" : d.status === "error" ? "🔴 有錯誤" : "🟢 已完成";
      const mColor = window.AgyCommon?.safeColor?.(d.modelColor, "#38bdf8") || "#38bdf8";
      $id("subagentRoleTitle").innerHTML =
        `<span class="sub-status-dot ${window.escapeHtml(d.status)}"></span> ` +
        `<span>${window.escapeHtml(d.role || sessionId)}</span> ` +
        `<span class="sub-model-pill" style="color:${window.escapeHtml(mColor)}">${window.escapeHtml(d.modelEmoji || "🤖")} ${window.escapeHtml(d.model || "未知模型")}</span>`;
      $id("subagentMetaSub").textContent = `類型：${d.typeName} · ${stTxt} · ID：${d.sessionId.slice(0, 12)}… · 時間：${d.startedAt || "-"} ~ ${d.endedAt || "-"}`;

      if (kpi) {
        const tok = d.tokens || {};
        const ts = d.toolStats || {};
        kpi.innerHTML = `
          <div class="sub-kpi"><div class="k-lbl">總 Token</div><div class="k-val">${fmtNum(tok.total)}</div></div>
          <div class="sub-kpi"><div class="k-lbl">未命中 Input / Output</div><div class="k-val">${fmtNum(tok.uncached)} / ${fmtNum(tok.output)}</div></div>
          <div class="sub-kpi"><div class="k-lbl">快取命中率</div><div class="k-val" style="color:#3fb950">${tok.cacheHitPct || 0}%</div></div>
          <div class="sub-kpi"><div class="k-lbl">工具成功 / 失敗</div><div class="k-val">${ts.ok || 0} / <span style="color:${(ts.failed || 0) > 0 ? '#f85149' : '#94a3b8'}">${ts.failed || 0}</span></div></div>
          <div class="sub-kpi"><div class="k-lbl">耗時</div><div class="k-val">${d.durationSec || 0}s</div></div>
        `;
      }

      if (body) {
        let html = "";
        if (d.taskPrompt) {
          html += `<div class="sub-task-box"><div class="st-head">📋 交辦任務（Prompt）</div><div style="white-space:pre-wrap;font-size:12.5px;line-height:1.55">${window.escapeHtml(d.taskPrompt)}</div></div>`;
        }
        if (d.artifacts && d.artifacts.length) {
          html += `<div class="sub-step-card"><div class="sub-step-head"><span>📎 子代理產出檔案 (${d.artifacts.length})</span></div><div class="sub-artifact-list">` +
            d.artifacts.map((a) => `<button class="sub-artifact-pill" data-preview-path="${window.escapeHtml(a.path)}">📄 ${window.escapeHtml(a.name)} (${fmtNum(a.size)}B)</button>`).join("") +
            `</div></div>`;
        }
        for (const item of d.timeline || []) {
          if (item.kind === "prompt") continue;
          if (item.kind === "planner") {
            const chips = (item.toolCalls || []).map((tc) => {
              const argsPreview = Object.entries(tc.args || {}).map(([k, v]) => `${k}=${v}`).join(", ").slice(0, 120);
              return `<span class="sub-tool-chip" title="${window.escapeHtml(argsPreview)}">🛠️ ${window.escapeHtml(tc.name)}${argsPreview ? `: ${window.escapeHtml(argsPreview)}` : ""}</span>`;
            }).join("");
            html += `<div class="sub-step-card">
              <div class="sub-step-head">
                <span><strong>Step #${item.step ?? "-"}</strong> · ${window.escapeHtml(item.model || "")}</span>
                <span>${window.escapeHtml(item.at || "")} · In ${fmtNum(item.inTokens)} / Cache ${fmtNum(item.cacheTokens)} / Out ${fmtNum(item.outTokens)}</span>
              </div>
              ${item.thought ? `<details><summary style="cursor:pointer;font-size:11.5px;color:#c084fc">💭 思考過程 (${item.thought.length} 字)</summary><pre class="sub-code-pre" style="margin-top:6px">${window.escapeHtml(item.thought)}</pre></details>` : ""}
              ${chips ? `<div>${chips}</div>` : ""}
              ${item.text ? `<div class="report-body" style="padding:2px 0;font-size:13px">${window.renderMarkdown ? window.renderMarkdown(item.text) : window.escapeHtml(item.text)}</div>` : ""}
            </div>`;
          } else if (item.kind === "tool_result") {
            html += `<div class="sub-step-card ${item.ok ? "" : "is-err"}">
              <div class="sub-step-head">
                <span>${item.ok ? "✅ 工具回傳" : "❌ 工具失敗"} (Step #${item.step ?? "-"})</span>
                <span>${window.escapeHtml(item.at || "")}</span>
              </div>
              ${item.error ? `<div style="color:#fda4af;font-size:12px">${window.escapeHtml(item.error)}</div>` : ""}
              ${item.output ? `<details ${item.ok ? "" : "open"}><summary style="cursor:pointer;font-size:11.5px;color:var(--muted)">查看輸出 (${item.output.length} 字)</summary><pre class="sub-code-pre" style="margin-top:6px">${window.escapeHtml(item.output)}</pre></details>` : ""}
            </div>`;
          } else if (item.kind === "error") {
            html += `<div class="sub-step-card is-err"><div class="sub-step-head"><span>🚨 系統錯誤</span><span>${window.escapeHtml(item.at || "")}</span></div><div style="color:#fda4af;font-size:12px">${window.escapeHtml(item.error || "")}</div></div>`;
          }
        }
        body.innerHTML = html || `<div style="color:var(--muted)">尚無步驟紀錄</div>`;
        body.querySelectorAll("[data-preview-path]").forEach((btn) => {
          btn.onclick = () => openFilePreview(btn.dataset.previewPath);
        });
      }
    } catch (e) {
      if (body) body.innerHTML = `<div style="color:#fda4af;padding:18px">載入失敗：${window.escapeHtml(e.message)}</div>`;
    }
  }

  /* =========================================================
   * 6. 📊 Cosmic Analytics Dashboard
   * ========================================================= */
  function isClaudeWorkbench() {
    return document.body.classList.contains("workbench-claude") || window.state?.workbenchMode === "claude";
  }

  async function loadAnalytics() {
    const sub = $id("anSubtitle");
    const clMode = isClaudeWorkbench();
    if (sub) {
      sub.textContent = clMode
        ? "0-Token 掃描本機 Claude Code 對話紀錄（WebUI + CLI）中…"
        : "0-Token 掃描本機所有對話與子代理紀錄中…";
    }
    try {
      const qs = new URLSearchParams({
        range: currentRange || "latest_reset",
        period: currentPeriod || "",
        model: currentModelFilter || "",
        source: clMode ? "claude" : "agy",
      });
      const url = `/api/analytics?${qs.toString()}`;
      analyticsData = await window.api(url);
      if (analyticsData?.range) currentRange = analyticsData.range;
      if (typeof analyticsData?.period === "string") currentPeriod = analyticsData.period;
      renderAnalytics(analyticsData);
    } catch (e) {
      if (sub) sub.textContent = "讀取失敗：" + e.message;
    }
  }

  function switchAnalyticsWindow(range, period = "") {
    currentRange = range || "latest_reset";
    currentPeriod = period || "";
    loadAnalytics();
  }

  function renderTimeDimensions(td) {
    if (!td) return;
    const aw = td.activeWindow || {};
    const cycles = Array.isArray(td.resetCycles) ? td.resetCycles : [];
    const realCycles = cycles.filter((c) => Number(c.index || 0) > 0);
    const weeks = Array.isArray(td.weeks) ? td.weeks : [];
    const days = Array.isArray(td.days) ? td.days : [];

    // 1. Dynamically sync top range buttons (supports future reset_3 / normal weekly resets automatically!)
    const grp = $id("anRangeGroup");
    if (grp) {
      const btns = [
        { range: "all", label: "🌟 創帳至今", title: "創帳號首日至今全部累計" },
        { range: "week", label: "📅 每週(一~日)", title: "以週日跨禮拜一 00:00 劃分之自然週" },
        { range: "day", label: "📆 每日", title: "每日 00:00 ～ 23:59" },
      ];
      // Show up to latest 3 reset cycles directly as quick buttons (always including reset_1 & reset_2)
      const quickCycles = realCycles.slice(-3);
      for (const c of quickCycles) {
        const ico = c.kind === "normal_weekly" ? "🏆" : "🔄";
        btns.push({
          range: c.id,
          label: `${ico} ${c.shortLabel || c.label}`,
          title: `${c.label}（${c.rangeDesc}）`,
        });
      }
      grp.innerHTML = btns
        .map((b) => {
          const isAct = aw.range === b.range;
          return `<button class="an-range-btn${isAct ? " active" : ""}" data-range="${window.escapeHtml(b.range)}" title="${window.escapeHtml(b.title)}">${window.escapeHtml(b.label)}</button>`;
        })
        .join("");
      grp.querySelectorAll(".an-range-btn").forEach((btn) => {
        btn.onclick = () => {
          const r = btn.dataset.range || "all";
          switchAnalyticsWindow(r, "");
        };
      });
    }

    // 2. Context-aware sub-period selector (pick any week / day / reset cycle!)
    const pSel = $id("anPeriodSelect");
    if (pSel) {
      let opts = [];
      let curVal = aw.period || "";
      if (aw.range === "week" && weeks.length) {
        opts = weeks.map((w) => ({ val: w.period, text: w.label, range: "week" }));
      } else if (aw.range === "day" && days.length) {
        opts = days.map((d) => ({ val: d.period, text: d.label, range: "day" }));
      } else if ((aw.range === "pre_reset" || String(aw.range || "").startsWith("reset_")) && cycles.length) {
        opts = cycles.slice().reverse().map((c) => ({
          val: c.id,
          text: `${c.badge.split(" ")[0]} ${c.label} (${c.durationDays}天)`,
          range: c.id,
        }));
      }
      if (opts.length > 0) {
        pSel.style.display = "inline-block";
        pSel.innerHTML = opts
          .map((o) => `<option value="${window.escapeHtml(o.val)}" data-r="${window.escapeHtml(o.range)}" ${o.val === curVal ? "selected" : ""}>${window.escapeHtml(o.text)}</option>`)
          .join("");
        pSel.onchange = () => {
          const opt = pSel.options[pSel.selectedIndex];
          const r = opt?.dataset?.r || currentRange;
          switchAnalyticsWindow(r, pSel.value);
        };
      } else {
        pSel.style.display = "none";
      }
    }

    // 3. Render Multi-Dimension Historical Comparison Ledger Panel
    const panel = $id("anLedgerPanel");
    const allBar = $id("anLedgerAllTimeBar");
    const wrap = $id("anLedgerTableWrap");
    if (!panel || !wrap) return;
    panel.style.display = "block";

    const at = td.allTime;
    if (allBar && at) {
      const isActAll = aw.range === "all";
      allBar.className = "an-ledger-alltime" + (isActAll ? " is-active" : "");
      allBar.innerHTML = `
        <div class="an-la-left">
          <strong>${window.escapeHtml(at.label)}</strong>
          <span class="an-la-sub">雲端總計 <strong>${fmtNum(at.cloudTotal)}</strong>（未命中 ${fmtNum(at.uncached)} · 輸出 ${fmtNum(at.output)}）· 快取 <strong>${at.cacheHitPct}%</strong> · ${at.steps} 步${at.localTotal > 0 ? ` · 🏠 本地免額度 ${fmtNum(at.localTotal)}` : ""}</span>
        </div>
        <button type="button" class="an-la-btn">${isActAll ? "✓ 目前檢視中" : "切換查看全期 →"}</button>`;
      allBar.onclick = () => switchAnalyticsWindow("all", "all");
    }

    const renderRows = (list, mode) => {
      if (!list.length) {
        return `<div class="amv-delta-note" style="padding:12px">目前尚無此維度紀錄</div>`;
      }
      const trs = list
        .map((r) => {
          const isAct = (mode === "cycles" && aw.range === r.id) || (mode !== "cycles" && aw.range === r.range && aw.period === r.period);
          const badgeHtml = mode === "cycles"
            ? `<span class="an-cyc-badge kind-${window.escapeHtml(r.kind || "official_early")}">${window.escapeHtml(r.badge)}</span>${r.isCurrent ? `<span class="an-cyc-live">進行中</span>` : ""}`
            : r.isCurrent
            ? `<span class="an-cyc-live">${mode === "weeks" ? "本週" : "今日"}</span>`
            : "";
          const durHtml = mode === "cycles"
            ? `<span class="amv-sub-val">${window.escapeHtml(r.rangeDesc)} · 歷時 ${r.durationDays} 天${r.recordedUsedPct > 0 ? ` · 實測耗池 ${r.recordedUsedPct}%` : ""}</span>`
            : `<span class="amv-sub-val">${window.escapeHtml(r.rangeDesc)}</span>`;
          return `<tr class="an-ledger-row${isAct ? " is-active" : ""}" data-l-range="${window.escapeHtml(r.range)}" data-l-period="${window.escapeHtml(r.period)}">
            <td>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <strong style="color:${isAct ? "#7dd3fc" : "#f1f5f9"}">${window.escapeHtml(r.label)}</strong>
                ${badgeHtml}
              </div>
              ${durHtml}
            </td>
            <td class="amv-mono"><strong>${fmtNum(r.cloudTotal)}</strong><span class="amv-sub-val">未命中 ${fmtNum(r.uncached)} · 輸出 ${fmtNum(r.output)}</span></td>
            <td class="amv-mono"><strong style="color:${r.cacheHitPct >= 80 ? "#86efac" : r.cacheHitPct >= 50 ? "#fde68a" : "#94a3b8"}">${r.cacheHitPct}%</strong><span class="amv-sub-val">${r.steps} 步</span></td>
            <td class="amv-mono">${r.localTotal > 0 ? `<span style="color:#5eead4">${fmtNum(r.localTotal)}</span><span class="amv-sub-val">${r.localSteps} 步免額度</span>` : `<span style="color:#64748b">-</span>`}</td>
            <td><span style="font-size:12px;color:#cbd5e1">${window.escapeHtml(r.topModel || "-")}</span></td>
          </tr>`;
        })
        .join("");

      const col1Title = mode === "cycles" ? "官方重置週期（自動區分擅自重置／滿週正常重置）" : mode === "weeks" ? "自然週（週日跨禮拜一 00:00 劃分）" : "日期（00:00 ～ 23:59）";
      return `<table class="amv-table an-ledger-table">
        <thead>
          <tr>
            <th>${col1Title}</th>
            <th>雲端 Token 總量</th>
            <th>快取命中 / 步數</th>
            <th>本地 GPU 扛量</th>
            <th>主力模型</th>
          </tr>
        </thead>
        <tbody>${trs}</tbody>
      </table>`;
    };

    if (ledgerTabMode === "weeks") {
      wrap.innerHTML = renderRows(weeks, "weeks");
    } else if (ledgerTabMode === "days") {
      wrap.innerHTML = renderRows(days, "days");
    } else {
      wrap.innerHTML = renderRows(cycles.slice().reverse(), "cycles");
    }

    wrap.querySelectorAll("tr.an-ledger-row").forEach((tr) => {
      tr.onclick = () => {
        const r = tr.dataset.lRange || "all";
        const p = tr.dataset.lPeriod || "";
        switchAnalyticsWindow(r, p);
      };
    });
  }

  function renderAnalytics(d) {
    if (!d || !d.kpi) return;
    const k = d.kpi;
    const aw = d.timeDimensions?.activeWindow || {};
    const rngNames = { today: "今日 (24H)", "7d": "近 7 天", "30d": "近 30 天", all: "創帳號至今" };
    const winTitle = aw.label || rngNames[d.range] || d.range;
    const winDesc = aw.rangeDesc ? `（${aw.rangeDesc}）` : "";
    const scanUnit = isClaudeWorkbench() ? "個 Claude Code 對話" : "個大腦檔案";
    $id("anSubtitle").textContent = `${winTitle}${winDesc} · 已掃描 ${d.brainsScanned} ${scanUnit}（0-Token · 耗時 ${d.scanMs}ms）`;

    // 0. Sync multi-dimension controls & historical comparison ledger
    if (d.timeDimensions) renderTimeDimensions(d.timeDimensions);

    // 1. 6 Glowing KPI Cards
    const localExtraHtml = k.localTotalTokens > 0 && !(d.modelFilter && /local|strata|qwen/i.test(d.modelFilter))
      ? `<div class="an-kpi-local">🏠 本地 0 額度另計 <strong>${fmtNum(k.localTotalTokens)}</strong>（${k.localSteps || 0} 步）</div>`
      : "";
    $id("anKpiGrid").innerHTML = `
      <div class="an-kpi-card" style="--kpi-accent:#a855f7">
        <div class="an-kpi-lbl"><span>🌌 雲端 Token 吞吐量</span><span>💎</span></div>
        <div class="an-kpi-val">${fmtNum(k.totalTokens)}</div>
        <div class="an-kpi-sub">未命中 <strong>${fmtNum(k.uncachedInput)}</strong> · 輸出 <strong>${fmtNum(k.outputTokens)}</strong></div>
        ${localExtraHtml}
      </div>
      <div class="an-kpi-card" style="--kpi-accent:#3fb950">
        <div class="an-kpi-lbl"><span>⚡ 快取命中率</span><span>♻️</span></div>
        <div class="an-kpi-val" style="color:${k.cacheHitPct >= 80 ? '#4ade80' : k.cacheHitPct >= 50 ? '#fbbf24' : '#fb7185'}">${k.cacheHitPct}%</div>
        <div class="an-kpi-sub">累計省下 <strong>${fmtNum(k.savedTokens)}</strong> Input Token</div>
      </div>
      <div class="an-kpi-card" style="--kpi-accent:#38bdf8">
        <div class="an-kpi-lbl"><span>🛠️ 工具執行成功率</span><span>🎯</span></div>
        <div class="an-kpi-val">${k.toolSuccessPct}%</div>
        <div class="an-kpi-sub">共 ${fmtNum(k.toolCalls)} 次呼叫 · 成功 ${k.toolOk} / 失敗 <span style="color:${k.toolFailed ? '#f87171' : '#94a3b8'}">${k.toolFailed}</span></div>
      </div>
      <div class="an-kpi-card" style="--kpi-accent:#facc15">
        <div class="an-kpi-lbl"><span>⚡ 輸出效率 & 回合數</span><span>🚀</span></div>
        <div class="an-kpi-val">${k.avgTps ? `${k.avgTps} <span style="font-size:13px;font-weight:600;color:#fde68a">t/s</span>` : `${fmtNum(k.plannerSteps)} 步`}</div>
        <div class="an-kpi-sub">${k.fastestModel ? `最快 ${window.escapeHtml(k.fastestModel.emoji)} ${window.escapeHtml(k.fastestModel.label.split(" ")[0])} (${k.fastestModel.avgTps} t/s)` : `${k.userTurns} 輪 · ${fmtNum(k.plannerSteps)} 步`} · 首響 ${k.avgLatencyMs ? (k.avgLatencyMs / 1000).toFixed(1) + "s" : "-"}</div>
      </div>
      <div class="an-kpi-card" style="--kpi-accent:#fb7185">
        <div class="an-kpi-lbl"><span>📁 活躍會話 & 子代理</span><span>🐱</span></div>
        <div class="an-kpi-val">${k.activeSessions} <span style="font-size:13px;font-weight:500;color:var(--muted)">室</span></div>
        <div class="an-kpi-sub">含子代理 <strong>${k.subagentCount}</strong> 隻 · 壓縮 <strong>${k.compactCount}</strong> 次</div>
      </div>
      <div class="an-kpi-card" style="--kpi-accent:#f97316">
        <div class="an-kpi-lbl"><span>🚨 冷啟動 / 系統錯</span><span>🛡️</span></div>
        <div class="an-kpi-val">${(d.coldStarts || []).length} <span style="font-size:13px;font-weight:500;color:var(--muted)">次冷啟</span></div>
        <div class="an-kpi-sub">系統錯誤 ${k.systemErrors} 次 · 點擊下方雷達復盤</div>
      </div>
    `;

    // 1.5 Quota Pools Breakdown & Conversion Rate
    renderQuotaPools(d.quotaPools || []);

    // 1.6 Per-Model Value & Real Unit Cost Matrix
    renderModelValueMatrix(d.modelValue || null);

    // 2. Dual-axis Trend Chart (Canvas 2D)
    requestAnimationFrame(() => drawTrendChart(d.dailySeries || []));

    // 3. Model Donut & Breakdown
    renderModelBreakdown(d.models || [], d);

    // 4. Tool Success/Fail Bars
    renderToolBars(d.tools || []);

    // 5. 24h x 7d Activity Heatmap
    renderHeatmap(d.heatmap || []);

    // 6. Cold-Start Radar
    renderColdStarts(d.coldStarts || []);

    // 7. Top Sessions Table
    renderTopSessions(d.topSessions || []);

    // 8. System Health Strip (Memory + Schedules + Quota)
    renderHealthStrip(d.health || {});
  }

  function renderQuotaPools(pools) {
    const panel = $id("anQuotaPoolsPanel");
    const grid = $id("anQuotaPoolsGrid");
    if (!panel || !grid) return;
    if (!pools || !pools.length) {
      panel.style.display = "none";
      return;
    }
    panel.style.display = "block";
    grid.innerHTML = pools.map((p) => {
      const usedW = Math.min(100, Math.max(0, Number(p.usedPct || 0)));
      const membersHtml = (p.members || []).length
        ? p.members.map((m) => {
          const mult = Number(m.costMultiplier || 1);
          const mCls = mult <= 1.25 ? "cheap" : mult <= 3.5 ? "mid" : "heavy";
          const mTag = `<span class="aqp-mult-tag ${mCls}" title="相對 Gemini 基準單價倍率">${mult.toFixed(1)}x</span>`;
          return `
          <div class="aqp-mem-row">
            <span class="aqp-mem-name">${window.escapeHtml(m.emoji)} ${window.escapeHtml(m.label.replace(/\s*\([^)]*\)/g, ""))}${mTag}</span>
            <span class="aqp-mem-val">~<strong>${m.estPoolPct.toFixed(1)}%</strong> <span style="color:var(--muted)">(佔已用 ${m.shareOfUsedPct}%)</span></span>
          </div>`;
        }).join("")
        : `<div class="aqp-mem-empty">本週視窗內尚無本機消耗紀錄</div>`;
      const h5Ratio = Number(p.h5ToWeeklyRatio || 3.5);
      const h5Html = typeof p.h5RemainingPct === "number"
        ? `<div class="aqp-h5-line" title="5 小時爆發池容量較小，短時間連聊大約會比 7 天週額度提早 ${h5Ratio.toFixed(1)} 倍耗盡"><span>⏱️ 5h 連聊爆發池：已用 <strong>${Number(p.h5UsedPct || 0).toFixed(1)}%</strong> / 剩 ${p.h5RemainingPct.toFixed(1)}%</span><span style="color:#94a3b8">比週池早滿 ~${h5Ratio.toFixed(1)} 倍</span></div>`
        : "";
      const convHtml = p.per1PctTotal > 0
        ? `每 <strong>1%</strong> 週額度 ≈ <strong>${fmtNum(p.per1PctTotal)}</strong> 總量 <span style="color:var(--muted)">(實際新輸入 ${fmtNum(p.per1PctUncached)} · 回覆 ${fmtNum(p.per1PctOutput)})</span>`
        : `<span style="color:var(--muted)">本週剛開始，累積多聊幾輪後顯示換算率</span>`;
      const fullHtml = p.estFullPoolTotal > 0
        ? `100% 滿池約 <strong>${fmtNum(p.estFullPoolTotal)}</strong> tok`
        : "";
      const bl = p.baseline || {};
      let baseHtml = "";
      if (bl && bl.status && bl.status !== "none") {
        const dPct = Number(bl.deltaPct);
        let effStatus = bl.status;
        if (Number.isFinite(dPct)) {
          if (effStatus === "normal") {
            if (dPct <= -20) effStatus = "shrink_alert";
            else if (dPct <= -10) effStatus = "watch_alert";
          } else if (effStatus === "early_ok" && dPct <= -10) {
            effStatus = "early_watch";
          }
        }
        const sign = bl.deltaPct > 0 ? "+" : "";
        const statusMeta = {
          shrink_alert: { cls: "aqp-bl-alert", tag: "🚨 額度疑似縮水" },
          watch_alert:  { cls: "aqp-bl-watch", tag: "⚠️ 容量偏緊警戒" },
          early_watch:  { cls: "aqp-bl-watch", tag: "👀 容量偏低(早期觀察)" },
          expanded:     { cls: "aqp-bl-up",    tag: "📈 額度疑似擴容" },
        }[effStatus] || { cls: "aqp-bl-ok", tag: "✅ 容量健康正常" };
        const baseEstFull = bl.baselineEstFullWeighted ? fmtNum(bl.baselineEstFullWeighted) : "-";
        const curEstFull = p.estFullWeighted ? fmtNum(p.estFullWeighted) : "-";
        const blTip = `基準：${bl.baselineLabel || "歷史週期"}｜每 1% 加權 ${fmtNum(bl.currentPer1PctWeighted)} vs 基準 ${fmtNum(bl.baselinePer1PctWeighted)}（推算滿池加權 ${curEstFull} vs ${baseEstFull}）｜黃燈警戒線 -10% · 紅燈縮水線 -20%（註：受不同模型混比與 /usage 即時回報 ±0.9% 浮動影響，±10% 左右屬常見波動）`;
        baseHtml = `<div class="aqp-baseline ${statusMeta.cls}" title="${window.escapeHtml(blTip)}"><strong>${statusMeta.tag}</strong>：與歷史基準相差 <strong>${sign}${bl.deltaPct}%</strong></div>`;
      }
      return `
        <div class="aqp-card" style="--pool-color:${window.escapeHtml(p.color)}">
          <div class="aqp-head">
            <span class="aqp-title">${window.escapeHtml(p.emoji)} ${window.escapeHtml(p.title)}</span>
            <span class="aqp-pct">已用 <strong>${p.usedPct.toFixed(1)}%</strong> <span style="color:var(--muted)">/ 剩 ${p.remainingPct.toFixed(1)}%</span></span>
          </div>
          <div class="aqp-bar-track"><div class="aqp-bar-fill" style="width:${usedW.toFixed(1)}%;background:${window.escapeHtml(p.color)}"></div></div>
          ${h5Html}
          <div class="aqp-conv">${convHtml}</div>
          ${fullHtml ? `<div class="aqp-full">${fullHtml} · 本週實跑 ${fmtNum(p.totalTokens)} (${p.steps} 步)</div>` : `<div class="aqp-full">本週實跑 ${fmtNum(p.totalTokens)} (${p.steps} 步)</div>`}
          ${baseHtml}
          <div class="aqp-members">${membersHtml}</div>
        </div>`;
    }).join("");
  }

  function renderModelValueMatrix(mv) {
    const panel = $id("anModelValuePanel");
    if (!panel) return;
    if (!mv || !Array.isArray(mv.models) || !mv.models.length) {
      panel.style.display = "none";
      return;
    }
    panel.style.display = "block";

    const winKey = mvWindowMode === "h5" ? "h5" : "weekly";
    const winLabel = winKey === "h5" ? "5h 額度" : "週額度";

    // Observer status badge
    const obs = mv.observer || {};
    const badge = $id("anMvObserverBadge");
    if (badge) {
      const snaps = Number(obs.snapshotCount || 0);
      const valid = Number(obs.validIntervals || 0);
      badge.textContent = valid > 0
        ? `📡 自動採樣中 · ${snaps} 筆快照`
        : `📡 持續背景採樣中 (${snaps} 筆)`;
      badge.title = `最後採樣：${obs.lastSnapshotAt || "尚無"} · 已捕捉 ${valid} 段大區間（標示「暫估」的模型等日常多跑幾輪就會自動鎖定實價）`;
    }

    // Retired / graduated models (2026-12-01): honor backend flag + client fallback for pre-restart live server
    const RETIRED_MODEL_IDS = new Set(["4-argon", "3.8-flash", "orchestrator-argon", "orchestrator-g1-pro"]);
    const isRetiredRow = (x) => Boolean(x && (x.retired || RETIRED_MODEL_IDS.has(String(x.id || ""))));
    const activeModels = mv.models.filter((x) => !isRetiredRow(x));

    // Derive human-readable 1.0x reference & Claude independent-pool capacity ratio (pure UI clarity)
    const gemVerified = activeModels.filter((x) => !x.isLocal && x.pool === "gemini" && x.costMultiplier > 0 && x.weekly?.per1PctWt > 0);
    const refWtPer1Pct = gemVerified.length
      ? Math.round(gemVerified[0].weekly.per1PctWt * gemVerified[0].costMultiplier)
      : 450909;
    const claudeRows = activeModels.filter((x) => !x.isLocal && x.pool === "claude" && x.costMultiplier > 0);
    const claudeVerified = claudeRows.filter((x) => x.source !== "pool_est" && x.source !== "prior_observed");
    const claudeAnchor = (claudeVerified.length ? claudeVerified : claudeRows)
      .slice()
      .sort((a, b) => a.costMultiplier - b.costMultiplier)[0] || null;
    const claudeBaseMult = claudeAnchor ? Number(claudeAnchor.costMultiplier || 0) : 0;
    const claudeScaleTxt = claudeBaseMult >= 2 ? `1/${claudeBaseMult >= 10 ? claudeBaseMult.toFixed(1).replace(/\.0$/, "") : claudeBaseMult.toFixed(1)}` : "";

    // Filter smartPicks so retired models never appear in active recommendations (also guards pre-restart payloads)
    const pkRaw = mv.smartPicks || {};
    const activeCloud = activeModels.filter((x) => !x.isLocal && x.steps30d > 0);
    const activeCloudPool = activeCloud.length ? activeCloud : activeModels.filter((x) => !x.isLocal);
    const pickActiveOrFallback = (pickObj, fallbackRow) => {
      if (pickObj && !isRetiredRow(pickObj) && !RETIRED_MODEL_IDS.has(String(pickObj.id || ""))) {
        const lbl = String(pickObj.label || "");
        if (!/Argon|3\.8F|3\.8-flash/i.test(lbl)) return pickObj;
      }
      if (!fallbackRow) return null;
      return {
        id: fallbackRow.id,
        label: fallbackRow.label,
        emoji: fallbackRow.emoji,
        grade: fallbackRow.grade,
        costMultiplier: fallbackRow.costMultiplier,
        per1PctTotal: fallbackRow.weekly?.per1PctTotal || 0,
        per1PctSteps: fallbackRow.weekly?.per1PctSteps || 0,
        avgTps: fallbackRow.avgTps || 0,
        avgPctPerStep: fallbackRow.weekly?.avgPctPerStep || 0,
        avgH5PctPerStep: fallbackRow.h5?.avgPctPerStep || 0,
      };
    };
    const fbValueKing = activeCloudPool.slice().sort((a, b) => (b.valueScore - a.valueScore) || ((b.weekly?.per1PctTotal || 0) - (a.weekly?.per1PctTotal || 0)))[0] || null;
    const fbSpeedKing = activeModels.filter((x) => x.avgTps > 0).slice().sort((a, b) => b.avgTps - a.avgTps)[0] || null;
    const fbHeavyKing = activeCloud.slice().sort((a, b) => (b.weekly?.avgPctPerStep || 0) - (a.weekly?.avgPctPerStep || 0))[0] || null;
    const pk = {
      freeKing: pkRaw.freeKing || null,
      cloudValueKing: pickActiveOrFallback(pkRaw.cloudValueKing, fbValueKing),
      speedKing: pickActiveOrFallback(pkRaw.speedKing, fbSpeedKing),
      heavyWarning: pickActiveOrFallback(pkRaw.heavyWarning, fbHeavyKing),
    };

    // One-line Plain-Language Decision Banner (active cats only — retired alumni stay in the memorial hall)
    const bannerEl = $id("anMvBanner");
    if (bannerEl) {
      const cloudPick = pk.cloudValueKing ? `${pk.cloudValueKing.emoji} ${pk.cloudValueKing.label.replace(/\s*\([^)]*\)/g, "")}` : "💜 4N / 💙 4H";
      const gemHeavyVerified = activeModels
        .filter((x) => !x.isLocal && x.pool === "gemini" && x.source !== "pool_est" && x.source !== "prior_observed" && !String(x.id || "").startsWith("orchestrator"))
        .sort((a, b) => (b.costMultiplier || 0) - (a.costMultiplier || 0))[0];
      const rowHeavy = gemHeavyVerified || activeModels.find((x) => x.id === "4-carbon");
      const rowClaude = claudeAnchor || claudeRows[0];
      const mHeavyPrefix = rowHeavy && rowHeavy.source === "prior_observed" ? "舊約 " : "";
      const heavyName = rowHeavy ? `${rowHeavy.emoji} ${rowHeavy.label.replace(/\s*\([^)]*\)/g, "")}` : "💎 Gemini 4 Carbon";
      const mHeavyTxt = rowHeavy ? `${mHeavyPrefix}${Number(rowHeavy.costMultiplier || 2.0).toFixed(1)}x` : "2.0x";
      const clName = rowClaude ? rowClaude.label.replace(/\s*\([^)]*\)/g, "") : "Claude";
      const mClTxt = rowClaude ? `獨立小池 ${Number(rowClaude.costMultiplier || 17).toFixed(1)}x` : "獨立小池";
      const estCnt = activeModels.filter((x) => x.source === "pool_est").length;
      const legacyCnt = activeModels.filter((x) => x.source === "prior_observed").length;
      const retiredCnt = mv.models.filter((x) => isRetiredRow(x)).length;
      const noteParts = [];
      if (legacyCnt > 0) noteParts.push(`${legacyCnt} 款採「併池前舊參考」待新池重測`);
      if (estCnt > 0) noteParts.push(`${estCnt} 款仍在累積樣本`);
      if (retiredCnt > 0) noteParts.push(`${retiredCnt} 款已收錄至底部榮譽畢業殿堂`);
      const estNote = noteParts.length ? `（${noteParts.join("；")}）` : "";
      bannerEl.innerHTML = `
        <span class="amv-banner-ico">💡</span>
        <span class="amv-banner-txt">
          <strong>一句話選模型結論：</strong>長文整理／翻譯／早報交給 <strong>🏠 Strata（免費 0 額度）</strong>；雲端日常寫碼首選 <strong>${window.escapeHtml(cloudPick)}</strong>；<strong>${window.escapeHtml(heavyName)}（${mHeavyTxt}）</strong>與 <strong>🟠 ${window.escapeHtml(clName)}（${mClTxt}）</strong>留給關鍵難題再開火！
          <span class="amv-banner-sub">${window.escapeHtml(estNote)}</span>
        </span>`;
    }

    // 4 Concise Scenario Pick Cards
    const picksEl = $id("anMvPicks");
    if (picksEl) {
      const cards = [];
      if (pk.freeKing) {
        cards.push(`
          <div class="amv-pick-card" style="--pick-accent:#2dd4bf">
            <div class="amv-pick-k">🏠 免費省額度首選</div>
            <div class="amv-pick-v">${window.escapeHtml(pk.freeKing.emoji)} Strata（本地 GPU）</div>
            <div class="amv-pick-s">完全 0 雲端消耗 · 近 30 天已幫扛 <strong>${fmtNum(pk.freeKing.savedTokens30d)}</strong> tok</div>
          </div>`);
      }
      if (pk.cloudValueKing) {
        const mWin = (mv.models.find((x) => x.id === pk.cloudValueKing.id || x.label === pk.cloudValueKing.label) || {})[winKey] || {};
        const totTxt = fmtNum(mWin.per1PctTotal || pk.cloudValueKing.per1PctTotal || 0);
        const stepsTxt = Number(mWin.per1PctSteps || pk.cloudValueKing.per1PctSteps || 0).toFixed(1);
        cards.push(`
          <div class="amv-pick-card" style="--pick-accent:#4ade80">
            <div class="amv-pick-k">👑 雲端日常最划算</div>
            <div class="amv-pick-v">${window.escapeHtml(pk.cloudValueKing.emoji)} ${window.escapeHtml(pk.cloudValueKing.label.replace(/\s*\([^)]*\)/g, ""))}</div>
            <div class="amv-pick-s">每 1% ${winLabel}換 <strong>${totTxt} tok</strong>（約 ~${stepsTxt} 步）· 主力首選</div>
          </div>`);
      }
      if (pk.speedKing) {
        cards.push(`
          <div class="amv-pick-card" style="--pick-accent:#facc15">
            <div class="amv-pick-k">⚡ 回應速度最快</div>
            <div class="amv-pick-v">${window.escapeHtml(pk.speedKing.emoji)} ${window.escapeHtml(pk.speedKing.label.replace(/\s*\([^)]*\)/g, ""))}</div>
            <div class="amv-pick-s">實測 <strong>${pk.speedKing.avgTps} t/s</strong> · 趕時間急件找她最快</div>
          </div>`);
      }
      if (pk.heavyWarning) {
        const sp = winKey === "h5" ? pk.heavyWarning.avgH5PctPerStep : pk.heavyWarning.avgPctPerStep;
        cards.push(`
          <div class="amv-pick-card" style="--pick-accent:#fb7185">
            <div class="amv-pick-k">🔥 高耗能重裝提醒</div>
            <div class="amv-pick-v">${window.escapeHtml(pk.heavyWarning.emoji)} ${window.escapeHtml(pk.heavyWarning.label.replace(/\s*\([^)]*\)/g, ""))}</div>
            <div class="amv-pick-s">單步約耗 <strong>${Number(sp || 0).toFixed(2)}%</strong> ${winLabel} · 建議關鍵任務再開火</div>
          </div>`);
      }
      picksEl.innerHTML = cards.join("");
    }

    // Sort rows according to mvSortMode (keep retired alumni gracefully grouped at the bottom)
    const rows = mv.models.slice();
    rows.sort((a, b) => {
      const aRet = isRetiredRow(a);
      const bRet = isRetiredRow(b);
      if (aRet !== bRet) return aRet ? 1 : -1;
      if (mvSortMode === "cheap") {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        return (a.costMultiplier - b.costMultiplier) || (b.valueScore - a.valueScore);
      }
      if (mvSortMode === "stepCost") {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        return ((a[winKey]?.avgPctPerStep || 999) - (b[winKey]?.avgPctPerStep || 999));
      }
      if (mvSortMode === "outputPerPct") {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        return ((b[winKey]?.per1PctOutput || 0) - (a[winKey]?.per1PctOutput || 0));
      }
      if (mvSortMode === "speed") {
        return ((b.avgTps || 0) - (a.avgTps || 0)) || (b.valueScore - a.valueScore);
      }
      // default: value (put local first, then verified/real before unverified pool_est tiebreak)
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (b.valueScore - a.valueScore) || (b.steps30d - a.steps30d);
    });

    const srcClassMap = {
      pure_delta: "src-pure",
      regression: "src-reg",
      window_dominant: "src-dom",
      prior_observed: "src-prior",
      pool_est: "src-est",
      local_free: "src-free",
    };

    const wrap = $id("anMvTableWrap");
    if (wrap) {
      const renderRow = (r) => {
        const m = r[winKey] || {};
        const mult = Number(r.costMultiplier || 0);
        const isRetired = isRetiredRow(r);
        const isEst = !isRetired && r.source === "pool_est";
        const isLegacy = r.source === "prior_observed";
        const isUnverified = !isRetired && (isEst || isLegacy);
        const barW = r.isLocal
          ? 5
          : Math.min(100, Math.max(12, Math.round((Math.log10(Math.max(0.5, mult) * 2.5 + 1) / Math.log10(110)) * 100)));
        const barColor = r.isLocal
          ? "#2dd4bf"
          : isRetired
          ? "#f472b6"
          : isEst
          ? "#64748b"
          : isLegacy
          ? "#f59e0b"
          : mult <= 1.35
          ? "#38bdf8"
          : mult <= 3.5
          ? "#facc15"
          : "#fb7185";
        const multTxt = r.isLocal
          ? "免費 0x"
          : isEst
          ? `暫估 ~${mult.toFixed(mult >= 10 ? 0 : 1)}x`
          : isLegacy
          ? `舊約 ~${mult.toFixed(2)}x`
          : `${mult.toFixed(mult >= 10 ? 1 : 2)}x`;
        const isClaudePool = !r.isLocal && r.pool === "claude";
        const inPoolRel = isClaudePool && claudeBaseMult > 0 ? mult / claudeBaseMult : 0;
        const legCmp = r.legacyCompare || null;
        let multNote = r.isLocal
          ? "本地 GPU"
          : isRetired
          ? (isLegacy ? "歷史舊基準" : "歷史實測")
          : isClaudePool && inPoolRel > 0
          ? (isEst ? `本池約 ~${inPoolRel.toFixed(1)}x` : `本池基準 ${inPoolRel.toFixed(1)}x`)
          : isEst
          ? "同池均價"
          : isLegacy
          ? "併池前基準"
          : mult <= 1.35
          ? "省額度"
          : mult <= 8
          ? "較耗電"
          : "極耗電";
        if (!isRetired && legCmp && typeof legCmp.deltaPct === "number") {
          multNote = legCmp.deltaPct <= 0
            ? `較併池前省 ${Math.abs(legCmp.deltaPct).toFixed(0)}%`
            : `較併池前貴 ${legCmp.deltaPct.toFixed(0)}%`;
        }
        const multSubNote = isClaudePool
          ? `<div class="amv-mult-sub">獨立小池（容積約 Gemini ${claudeScaleTxt || "1/17"}）</div>`
          : "";
        const multTitle = r.isLocal
          ? "本地 GPU 推論，完全不消耗雲端額度"
          : isClaudePool
          ? `以 Gemini 池 1% 週額度（≈${fmtNum(refWtPer1Pct)} 有效偷啃）為 1.0x 基準換算：Claude 獨立池滿池容量約為 Gemini 池的 ${claudeScaleTxt || "1/17"}，因此相同工作量扣掉 Claude 池的 % 數速度為 Gemini 的 ${mult.toFixed(1)} 倍（互不扣 Gemini 額度；在 Claude 池內相對基準約 ${inPoolRel.toFixed(1)}x）。`
          : `以 Gemini 池 1% 週額度（≈${fmtNum(refWtPer1Pct)} 有效偷啃）為 1.0x 基準；數字越小代表同樣工作量扣越少 % 額度。`;
        const srcCls = srcClassMap[r.source] || "src-est";
        const gradeCls = r.grade === "∞" ? "g-inf" : `g-${r.grade}`;
        const stepPct = Number(m.avgPctPerStep || 0);
        const stepsPer1 = Number(m.per1PctSteps || 0);
        const totPer1 = Number(m.per1PctTotal || 0);
        const wtPer1 = Number(m.per1PctWt || 0);
        const outPer1 = Number(m.per1PctOutput || 0);
        const thinkPer1 = Number(m.per1PctThink || 0);
        const ansPer1 = Number(m.per1PctAnswer || 0);
        const thinkPct = Number(r.thinkSharePct || 0);
        const stepsStr = `${isUnverified ? "約 " : "~"}${stepsPer1 >= 10 ? Math.round(stepsPer1) : stepsPer1.toFixed(1)} 步`;

        const capHtml = r.isLocal
          ? `<span style="color:#5eead4;font-weight:700;font-size:13px">∞ 無限暢聊</span><span class="amv-sub-val">近30天扛 ${fmtNum(r.total30d)} tok · ${r.steps30d} 步</span>`
          : `<span class="amv-tok-main ${isEst ? "amv-est-dim" : ""}" title="每 1% ${winLabel}可消耗的總偷啃（含快取讀取）；括號為有效計費偷啃與換算出手次數"><strong>${fmtNum(totPer1)}</strong> <span class="amv-tok-unit">tok</span></span><span class="amv-sub-val">有效 ${fmtNum(wtPer1)} · ${stepsStr} (${stepPct.toFixed(2)}%/步)</span>`;

        let thinkOutHtml = "";
        if (r.isLocal) {
          const lt = Number(r.think30d || 0);
          const la = Number(r.answer30d || 0);
          const lo = Number(r.output30d || 0);
          const lPct = lo > 0 ? Math.round((lt / lo) * 100) : 0;
          thinkOutHtml = lo > 0
            ? `<div class="amv-io-box" title="Strata 近 30 天實際累計（0 雲端額度）">
                <div class="amv-io-top">
                  <span class="amv-io-think">💭 ${fmtNum(lt)}</span>
                  <span class="amv-io-sep">/</span>
                  <span class="amv-io-ans">✍️ ${fmtNum(la)}</span>
                </div>
                <div class="amv-io-bar"><div class="amv-io-bar-think" style="width:${lPct}%"></div><div class="amv-io-bar-ans" style="width:${100 - lPct}%"></div></div>
                <span class="amv-sub-val">近30天累計 ${fmtNum(lo)} (思考 ${lPct}%)</span>
              </div>`
            : `<span style="color:#5eead4;font-size:11.5px">0 雲端消耗</span><span class="amv-sub-val">本時段 ${r.stepsInRange} 步</span>`;
        } else {
          const tBarPct = outPer1 > 0 ? Math.round((thinkPer1 / outPer1) * 100) : Math.round(thinkPct);
          thinkOutHtml = `<div class="amv-io-box ${isEst ? "amv-est-dim" : ""}" title="依 transcript 思考與回答字重拆解每 1% ${winLabel}的思考偷啃 vs 輸出偷啃（合計 ${fmtNum(outPer1)} tok）">
              <div class="amv-io-top">
                <span class="amv-io-think">💭 ${fmtNum(thinkPer1)}</span>
                <span class="amv-io-sep">/</span>
                <span class="amv-io-ans">✍️ ${fmtNum(ansPer1)}</span>
              </div>
              <div class="amv-io-bar"><div class="amv-io-bar-think" style="width:${tBarPct}%"></div><div class="amv-io-bar-ans" style="width:${100 - tBarPct}%"></div></div>
              <span class="amv-sub-val">共 ${fmtNum(outPer1)} · 思考佔 ${Math.round(thinkPct)}%</span>
            </div>`;
        }

        const speedTag = r.avgTps >= 95 ? "極快" : r.avgTps >= 50 ? "順暢" : r.avgTps > 0 ? "沉穩" : "";
        const speedTitle = r.isLocal
          ? "本地 GPU 實測平均吐字速度（不含等待）"
          : "排除慢速網路／子代理工具後的 P75 估算吐字速度";
        const speedHtml = r.avgTps > 0
          ? `<span title="${speedTitle}"><strong>${Math.round(r.avgTps)}</strong> <span style="color:var(--muted)">t/s</span></span><span class="amv-sub-val">${speedTag}</span>`
          : `<span style="color:#64748b">尚無測速</span>`;

        const up = isRetired ? null : (r.unlockProgress || null);
        const srcBadgeTxt = isRetired
          ? `🌸 榮譽畢業 · ${r.retiredAt || "2026-12-01"}`
          : isLegacy && up
          ? (up.pct > 0 ? `📜 併池前舊參考 · 重測 ${up.pct}%` : "📜 併池前舊參考 · 待重測")
          : isEst && up
          ? (up.pct > 0 ? `⏳ 採樣中 ${up.pct}%` : "⏳ 待採樣 0%")
          : r.sourceLabel;
        const srcBadgeTitle = isRetired
          ? `此模型已於 ${r.retiredAt || "2026-12-01"} 從 AGY 正式畢業，永久保留歷史實測數據以資紀念`
          : isUnverified && up
          ? up.hint
          : (r.sampleCount ? `已收錄 ${r.sampleCount} 筆實測資料` : "尚未單獨累積足夠額度變動，暫以同池均價佔位");

        const adviceText = isRetired
          ? "🌸 榮譽畢業 · 歷史留念"
          : r.isLocal
          ? "長文整理 / 翻譯 / 早報首選"
          : isUnverified && up
          ? up.shortHint
          : isEst
          ? "多聊幾輪後自動鎖定實價"
          : mult <= 2.2
          ? "日常開發與聊天主力"
          : mult <= 8
          ? "架構決策 / 難題再開火"
          : "頂級精密 · 關鍵時刻限定";

        const unlockBarHtml = isUnverified && up
          ? `<div class="amv-unlock-bar ${isLegacy ? "is-legacy" : ""}" title="${window.escapeHtml(up.hint)}"><div class="amv-unlock-fill ${isLegacy ? "is-legacy" : ""}" style="width:${Math.max(4, up.pct)}%"></div></div>`
          : "";
        const gradeSuffix = isRetired ? "" : isEst ? "?" : isLegacy ? "*" : "";
        const effSrcCls = isRetired ? "src-retired" : srcCls;

        return `<tr class="${r.isLocal ? "is-local" : ""}${isRetired ? " is-retired" : ""}${isEst ? " is-est" : ""}${!isRetired && isLegacy ? " is-legacy" : ""}">
          <td>
            <div class="amv-model-cell">
              <div class="amv-model-name">
                <span>${window.escapeHtml(r.emoji)}</span>
                <span style="color:${window.escapeHtml(r.color)}">${window.escapeHtml(r.label)}</span>
              </div>
              <div class="amv-model-sub">
                <span class="amv-pool-pill">${window.escapeHtml(r.poolLabel)}</span>
                <span class="amv-src-pill ${effSrcCls}${isEst && up && up.pct >= 50 ? " is-near" : ""}" title="${window.escapeHtml(srcBadgeTitle)}">${window.escapeHtml(srcBadgeTxt)}</span>
              </div>
            </div>
          </td>
          <td>
            <div class="amv-mult-box" title="${window.escapeHtml(multTitle)}">
              <div class="amv-mult-top">
                <strong style="color:${barColor}">${multTxt}</strong>
                <span style="font-size:10.5px;color:${isRetired ? "#f9a8d4" : isLegacy ? "#fcd34d" : isClaudePool ? "#fdba74" : "#94a3b8"}">${multNote}</span>
              </div>
              <div class="amv-mult-bar ${isUnverified ? "is-dashed" : ""}"><div class="amv-mult-fill" style="width:${barW}%;background:${barColor}"></div></div>
              ${multSubNote}
            </div>
          </td>
          <td class="amv-mono">${capHtml}</td>
          <td class="amv-mono">${thinkOutHtml}</td>
          <td class="amv-mono">${speedHtml}</td>
          <td>
            <div class="amv-grade-wrap" title="${window.escapeHtml(srcBadgeTitle)}">
              <span class="amv-grade-badge ${gradeCls}${isUnverified ? " is-est" : ""}${isRetired ? " is-retired" : ""}">${window.escapeHtml(r.grade)}${gradeSuffix}</span>
              <div class="amv-role-col">
                <span class="amv-role-tag">${window.escapeHtml(adviceText)}</span>
                ${unlockBarHtml}
              </div>
            </div>
          </td>
        </tr>`;
      };

      let tbodyHtml = "";
      if (mvSortMode === "value") {
        const effTierOf = (r) => (isRetiredRow(r) ? "retired" : (r.tierGroup || (r.isLocal ? "local" : r.pool === "claude" ? "claude" : "gemini_daily")));
        const heavyLegacyCnt = rows.filter((r) => effTierOf(r) === "gemini_heavy" && r.source === "prior_observed").length;
        const claudeSubTxt = claudeScaleTxt
          ? `獨立額度池（不扣 Gemini）· 滿池容積約 Gemini 的 ${claudeScaleTxt} · 關鍵高難度任務限定`
          : "獨立 Claude 額度池（不扣 Gemini）· 關鍵高難度任務限定";
        const tierOrder = [
          { key: "local", title: "🏠 本地 0 額度 · 零消耗外掛", sub: "完全不扣雲端額度 · 長文摘要與排程首選", accent: "#2dd4bf" },
          { key: "gemini_daily", title: "✨ Gemini 共享池 · 日常省額度主力", sub: "共用 Gemini 週額度 · 日常開發與聊天最划算", accent: "#38bdf8" },
          {
            key: "gemini_heavy",
            title: heavyLegacyCnt > 0 ? "🔥 Gemini 共享池 · 重裝高階（含併池前舊基準）" : "🔥 Gemini 共享池 · 重裝高階",
            sub: heavyLegacyCnt > 0 ? "共用 Gemini 週額度 · 部分模型採併池前舊參考待重測" : "共用 Gemini 週額度 · 高階旗艦主力",
            accent: "#f59e0b",
          },
          { key: "claude", title: "🟠 Claude 獨立池 · 頂級精密", sub: claudeSubTxt, accent: "#fb7185" },
          { key: "retired", title: "🌸 榮譽畢業殿堂 · 歷史採樣紀錄", sub: "2026-12-01 圓滿畢業 · 永久保留歷史實測戰績以資紀念", accent: "#f472b6" },
        ];
        const parts = [];
        for (const grp of tierOrder) {
          const members = rows.filter((r) => effTierOf(r) === grp.key);
          if (!members.length) continue;
          parts.push(`<tr class="amv-group-row${grp.key === "retired" ? " is-retired-grp" : ""}" style="--grp-accent:${grp.accent}"><td colspan="6"><div class="amv-group-hdr"><span class="amv-group-title">${grp.title}</span><span class="amv-group-sub">${grp.sub}</span></div></td></tr>`);
          for (const r of members) parts.push(renderRow(r));
        }
        tbodyHtml = parts.join("");
      } else {
        tbodyHtml = rows.map(renderRow).join("");
      }

      const scaleGuideHtml = `
        <div class="amv-scale-guide">
          <span class="amv-sg-item"><span class="amv-sg-pill">📏 統一尺規</span><strong>1.0x</strong> ＝ Gemini 池每 1% 週額度容量（≈ <strong>${fmtNum(refWtPer1Pct)}</strong> 有效偷啃）</span>
          ${claudeScaleTxt ? `<span class="amv-sg-sep">│</span><span class="amv-sg-item"><span class="amv-sg-pill is-claude">💧 獨立小池</span>Claude 池不扣 Gemini 額度，但滿池容量約 Gemini 的 <strong>${claudeScaleTxt}</strong>，故掉 % 速度較快（池內基準另標於右側）</span>` : ""}
        </div>`;

      wrap.innerHTML = `
        ${scaleGuideHtml}
        <table class="amv-table">
          <thead>
            <tr>
              <th>模型 ＆ 採樣狀態</th>
              <th title="全表統一以 Gemini 池每 1% 週額度容量（≈${fmtNum(refWtPer1Pct)} 有效偷啃）當 1.0x；數字越小越省。獨立池右側另附池內相對倍率。">掉條倍率 <span class="amv-th-sub">(1.0x=Gemini池)</span></th>
              <th title="每消耗 1% ${winLabel}大約能換取多少總偷啃（含快取）＋有效計費偷啃＋約可出手步數">每 1% ${winLabel}偷啃 ＆ 步數</th>
              <th title="依 transcript 思考與回答字重拆解：💭 思考偷啃 / ✍️ 實際輸出偷啃（含工具呼叫）">每 1% 思考 / 輸出</th>
              <th title="近 30 天純吐字速度基準（與下方速率排行同口徑）：雲端模型排除慢速工具與等待後取 P75；本地 GPU 取精準直測">回應速度 <span class="amv-th-sub">(近30天·純吐字)</span></th>
              <th>白話選用建議</th>
            </tr>
          </thead>
          <tbody>${tbodyHtml}</tbody>
        </table>`;
    }

    // Collapsible engineering metrics + transparent delta observation log
    const deltas = mv.recentDeltas || [];
    const sumEl = $id("anMvDeltaSummary");
    const bodyEl = $id("anMvDeltaBody");
    if (sumEl) {
      sumEl.textContent = `🔍 查看進階工程數據 ＆ 差分觀測紀錄（已捕捉 ${deltas.length} 段大區間 · 0-Token 審計）`;
    }
    if (bodyEl) {
      const engRows = rows.map((r) => {
        const m = r[winKey] || {};
        return `<div class="amv-delta-row">
          <span>${window.escapeHtml(r.emoji)} <strong>${window.escapeHtml(r.label)}</strong></span>
          <span>1%${winLabel} 總 ${r.isLocal ? "∞" : fmtNum(m.per1PctTotal)} · 加權 ${r.isLocal ? "∞" : fmtNum(m.per1PctWt)} · 💭${r.isLocal ? fmtNum(r.think30d) : fmtNum(m.per1PctThink)} / ✍️${r.isLocal ? fmtNum(r.answer30d) : fmtNum(m.per1PctAnswer)}</span>
          <span style="color:#94a3b8">快取命中 ${r.hasBehavior ? `${r.cacheHitPct}%` : "-"} · 近30天 ${r.steps30d} 步</span>
        </div>`;
      }).join("");
      const deltaHtml = !deltas.length
        ? `<div class="amv-delta-note">目前正持續累積大區間樣本（已收錄 <strong>${Number(obs.snapshotCount || 0)}</strong> 筆快照）；為了濾除官方 /usage 的 ±0.8% 抖動，系統只會在單段累計 ≥ 2% 週額度或 ≥ 5% 5h 額度時寫入差分區間。</div>`
        : deltas.map((it) => {
          const pureTag = it.pure
            ? `<span class="amv-src-pill src-pure">🎯 純單模 ${it.purityPct}%</span>`
            : `<span class="amv-src-pill src-reg">📐 混跑 ${it.modelsCount} 模</span>`;
          const deltaTxt = it.dw > 0 && it.dh5 > 0
            ? `週 -${it.dw}% · 5h -${it.dh5}%`
            : it.dw > 0
            ? `週 -${it.dw}%`
            : `5h -${it.dh5}% (≈週 -${it.dwEff}%)`;
          return `<div class="amv-delta-row">
            <span>${window.escapeHtml(it.fromAt)} → ${window.escapeHtml(it.toAt)} · <strong>${window.escapeHtml(it.pool.toUpperCase())}</strong> ${pureTag}</span>
            <span>${window.escapeHtml(it.dominantEmoji)} ${window.escapeHtml(it.dominantLabel)} (${it.steps}步 · 加權 ${fmtNum(it.weightedTokens)})</span>
            <span style="color:#bae6fd">${window.escapeHtml(deltaTxt)} → 每1%週 ≈ <strong>${fmtNum(it.estPer1PctWt)}</strong> wt</span>
          </div>`;
        }).join("");
      bodyEl.innerHTML =
        `<div class="amv-delta-note" style="color:#cbd5e1;font-weight:600">📊 各模型進階加權與快取細節</div>` +
        engRows +
        `<div class="amv-delta-note" style="color:#cbd5e1;font-weight:600;margin-top:6px">📡 近期大區間差分審計（過濾官方 API 抖動後）</div>` +
        deltaHtml;
    }
  }

  function drawTrendChart(series) {
    const canvas = $id("anTrendCanvas");
    if (!canvas) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(320, Math.floor(rect.width));
    const H = Math.max(200, Math.floor(rect.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    trendHitBoxes = [];

    if (!series.length) {
      ctx.fillStyle = "#64748b";
      ctx.font = "13px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("此時間區間尚無數據", W / 2, H / 2);
      return;
    }

    const pad = { top: 22, right: 44, bottom: 28, left: 52 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const maxTok = Math.max(1000, ...series.map((s) => s.uncached + s.cacheRead + s.output));

    // Horizontal grid lines
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.font = "10.5px Consolas, monospace";
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (ch * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      const val = maxTok * (1 - i / 4);
      ctx.fillStyle = "#64748b";
      ctx.textAlign = "right";
      ctx.fillText(fmtNum(val), pad.left - 6, y + 3);
      ctx.textAlign = "left";
      ctx.fillStyle = "rgba(74, 222, 128, 0.7)";
      ctx.fillText(`${100 - i * 25}%`, W - pad.right + 6, y + 3);
    }

    const stepX = cw / series.length;
    const barW = Math.max(4, Math.min(28, stepX * 0.62));
    const linePts = [];

    series.forEach((s, idx) => {
      const cx = pad.left + idx * stepX + stepX / 2;
      const x = cx - barW / 2;
      const hCache = (s.cacheRead / maxTok) * ch;
      const hUncached = (s.uncached / maxTok) * ch;
      const hOut = (s.output / maxTok) * ch;

      let y = pad.top + ch;
      // Cache Read (cool indigo-blue)
      if (hCache > 0) {
        y -= hCache;
        ctx.fillStyle = "rgba(56, 189, 248, 0.55)";
        ctx.fillRect(x, y, barW, hCache);
      }
      // Uncached Input (vivid purple-rose)
      if (hUncached > 0) {
        y -= hUncached;
        ctx.fillStyle = "rgba(168, 85, 247, 0.88)";
        ctx.fillRect(x, y, barW, hUncached);
      }
      // Output (amber gold)
      if (hOut > 0) {
        y -= hOut;
        ctx.fillStyle = "rgba(250, 204, 21, 0.9)";
        ctx.fillRect(x, y, barW, Math.max(1.5, hOut));
      }

      const ly = pad.top + ch * (1 - (s.cacheHitPct || 0) / 100);
      if (s.steps > 0) linePts.push({ x: cx, y: ly });

      // X axis label (thin out if many bars)
      const labelStep = series.length > 16 ? Math.ceil(series.length / 8) : 1;
      if (idx % labelStep === 0 || idx === series.length - 1) {
        ctx.fillStyle = "#94a3b8";
        ctx.textAlign = "center";
        ctx.fillText(s.key, cx, H - 8);
      }

      trendHitBoxes.push({ x: pad.left + idx * stepX, w: stepX, item: s });
    });

    // Cache hit % neon line
    if (linePts.length > 1) {
      ctx.beginPath();
      ctx.strokeStyle = "#4ade80";
      ctx.lineWidth = 2;
      linePts.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
      ctx.stroke();
      for (const pt of linePts) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = "#4ade80";
        ctx.fill();
      }
    }
  }

  function renderModelBreakdown(models, payload = null) {
    const svgBox = $id("anDonutBox");
    const listBox = $id("anModelList");
    const hintEl = $id("anModelHint");
    const winLabel = payload?.timeDimensions?.activeWindow?.label || "";
    const shortWin = winLabel ? winLabel.replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/, "").trim() : "當前區間";
    if (hintEl) {
      hintEl.textContent = shortWin;
      hintEl.title = `${shortWin} · 未命中佔比 · 純吐字實測 tok/s`;
    }
    if (!svgBox || !listBox) return;
    if (!models.length) {
      svgBox.innerHTML = `<div style="color:var(--muted);font-size:12px;text-align:center;padding-top:60px">無模型紀錄</div>`;
      listBox.innerHTML = "";
      return;
    }

    const totalCostProxy = models.reduce((acc, m) => acc + m.uncached + m.output, 0) || 1;
    const r = 56;
    const circ = 2 * Math.PI * r;
    let offset = 0;
    let segs = "";
    for (const m of models) {
      const share = (m.uncached + m.output) / totalCostProxy;
      const len = share * circ;
      const mColor = window.AgyCommon?.safeColor?.(m.color) || "#6366f1";
      segs += `<circle cx="75" cy="75" r="${r}" fill="none" stroke="${mColor}" stroke-width="18" stroke-dasharray="${len.toFixed(1)} ${(circ - len).toFixed(1)}" stroke-dashoffset="${(-offset).toFixed(1)}" transform="rotate(-90 75 75)"><title>${window.escapeHtml(m.label)}: ${Math.round(share * 100)}%</title></circle>`;
      offset += len;
    }
    svgBox.innerHTML = `<svg viewBox="0 0 150 150" width="150" height="150">
      <circle cx="75" cy="75" r="${r}" fill="none" stroke="#1e293b" stroke-width="18"/>
      ${segs}
      <text x="75" y="71" text-anchor="middle" fill="#f8fafc" font-size="16" font-weight="800">${models.length}</text>
      <text x="75" y="88" text-anchor="middle" fill="#94a3b8" font-size="10">活躍模型</text>
    </svg>`;

    const tpsHint = (m) => {
      if (m.isLocal || m.tpsMethod === "local_exact") {
        return `本地 GPU 精準直測均速 ${m.avgTps} t/s · P90 峰值 ${m.peakTps} t/s（${m.speedSamples} 步樣本）`;
      }
      const rawPart = m.rawAvgTps ? ` · 含工具等待原始均速 ${m.rawAvgTps} t/s` : "";
      if (m.tpsMethod === "clean_p75") {
        return `去慢工具 P75 速度 ${m.avgTps} t/s · 中位 ${m.medianTps || m.avgTps} t/s · P90 峰值 ${m.peakTps} t/s${rawPart}（去雜訊樣本 ${m.speedSamples} 步，與上方回應速度同口徑）`;
      }
      return `含思考＋吐字平均速度 ${m.avgTps} t/s · P90 峰值 ${m.peakTps} t/s（樣本不足去雜訊門檻，採原始 ${m.speedSamples} 步）`;
    };

    listBox.innerHTML = models.map((m) => {
      const compactLbl = String(m.label || "").replace(/\s*\([^)]*\)/g, "").trim() || m.label;
      return `
      <div class="an-model-row">
        <div class="an-model-row-top">
          <span class="an-model-row-l" title="${window.escapeHtml(m.label)}">${window.escapeHtml(m.emoji)} <strong>${window.escapeHtml(compactLbl)}</strong> <span style="color:var(--muted)">(${m.steps}步)</span>${m.avgTps ? ` <span class="an-tps-pill" title="${window.escapeHtml(tpsHint(m))}">⚡ ${m.avgTps} t/s</span>` : ""}</span>
          <span class="an-model-row-r" style="color:#cbd5e1">${m.isLocal ? `<span style="color:#5eead4">0 額度 · 本地 ${fmtNum(m.total)}</span>` : `未命中 <strong>${fmtNum(m.uncached)}</strong> · 快取 <span style="color:${m.cacheHitPct >= 80 ? '#4ade80' : '#fbbf24'}">${m.cacheHitPct}%</span>`}</span>
        </div>
        <div class="an-bar-bg"><div class="an-bar-fg" style="width:${Math.max(3, m.isLocal ? 6 : m.pctOfUncached)}%;background:${window.AgyCommon?.safeColor?.(m.color) || "#6366f1"}"></div></div>
      </div>
    `;
    }).join("");

    const speedBox = $id("anSpeedBox");
    if (speedBox) {
      const ranked = models.filter((m) => m.speedSamples > 0).sort((a, b) => b.avgTps - a.avgTps);
      if (!ranked.length) {
        speedBox.innerHTML = `<div style="font-size:11.5px;color:var(--muted)">尚無足夠計時樣本計算 t/s</div>`;
      } else {
        const maxTps = Math.max(10, ...ranked.map((m) => Math.max(m.avgTps, m.peakTps || 0)));
        speedBox.innerHTML =
          `<div class="an-speed-title">🚀 各模型純吐字速率排行（${window.escapeHtml(shortWin)} · P75 / P90 峰值 tok/s）</div>` +
          ranked.map((m) => {
            const avgW = Math.max(6, Math.round((m.avgTps / maxTps) * 100));
            const peakW = Math.max(avgW, Math.round(((m.peakTps || m.avgTps) / maxTps) * 100));
            const shortLbl = String(m.label || "")
              .replace(/\s*\([^)]*\)/g, "")
              .replace(/^Claude\s+/i, "")
              .trim()
              .split(" ")[0];
            return `<div class="an-speed-row">
              <div class="an-speed-lbl">${window.escapeHtml(m.emoji)} ${window.escapeHtml(shortLbl)}</div>
              <div class="an-speed-track" title="${window.escapeHtml(m.label)}：${window.escapeHtml(tpsHint(m))}">
                <div class="an-speed-peak" style="width:${peakW}%;background:${window.AgyCommon?.safeColor?.(m.color) || "#6366f1"}"></div>
                <div class="an-speed-avg" style="width:${avgW}%;background:${window.AgyCommon?.safeColor?.(m.color) || "#6366f1"}"></div>
              </div>
              <div class="an-speed-val"><strong>${m.avgTps}</strong> <span style="color:var(--muted)">/ ${m.peakTps} t/s</span></div>
            </div>`;
          }).join("");
      }
    }
  }

  let toolDetailCache = null;
  function closeToolDetailDrawer() {
    $id("toolDetailDrawer")?.classList.remove("show");
  }

  function renderToolDetailItems(filterText = "") {
    const body = $id("toolDrawerBody");
    if (!body || !toolDetailCache) return;
    const q = (filterText || "").trim().toLowerCase();
    const list = (toolDetailCache.items || []).filter((it) => {
      if (!q) return true;
      const hay = `${it.summary} ${it.sessionTitle} ${it.model} ${JSON.stringify(it.args || {})} ${it.outputPreview || ""}`.toLowerCase();
      return hay.includes(q);
    });
    if (!list.length) {
      body.innerHTML = `<div style="color:var(--muted);text-align:center;padding:30px">沒有符合篩選條件的呼叫紀錄</div>`;
      return;
    }
    body.innerHTML = list.map((it, idx) => {
      const argsJson = JSON.stringify(it.args || {}, null, 2);
      return `<div class="td-card ${it.ok ? "" : "is-err"}">
        <div class="td-head">
          <div class="td-left">
            <span class="td-badge ${it.ok ? "ok" : "err"}">${it.ok ? "✅ 成功" : "❌ 失敗"}</span>
            <span style="color:${window.escapeHtml(it.color || "#93c5fd")};font-weight:600">${window.escapeHtml(it.emoji)} ${window.escapeHtml(it.model)}</span>
            <span class="td-time">${window.escapeHtml(it.at)}</span>
          </div>
          <button class="td-jump-btn" data-sid="${window.escapeHtml(it.sessionId)}" data-is-sub="${it.isSubagent ? "1" : "0"}" data-pid="${window.escapeHtml(it.parentId || "")}" title="跳轉到該對話">
            ${it.isSubagent ? "📁" : "💬"} ${window.escapeHtml(it.sessionTitle.slice(0, 26))}
          </button>
        </div>
        <div class="td-summary">${window.escapeHtml(it.summary || "(無參數摘要)")}</div>
        ${it.error ? `<div class="td-err-box">❌ ${window.escapeHtml(it.error)}</div>` : ""}
        <div class="td-details-row">
          <details>
            <summary>查看完整參數 JSON</summary>
            <pre class="sub-code-pre">${window.escapeHtml(argsJson)}</pre>
          </details>
          ${it.outputPreview ? `<details><summary>查看回傳結果（${it.outputPreview.length} 字）</summary><pre class="sub-code-pre">${window.escapeHtml(it.outputPreview)}</pre></details>` : ""}
        </div>
      </div>`;
    }).join("");

    body.querySelectorAll(".td-jump-btn").forEach((btn) => {
      btn.onclick = () => {
        closeToolDetailDrawer();
        const sid = btn.dataset.sid;
        if (btn.dataset.isSub === "1") {
          openSubagent(sid, btn.dataset.pid || "");
        } else {
          if (window.V05?.switchView) window.V05.switchView("chat");
          window.attachSession?.(sid);
        }
      };
    });
  }

  async function openToolDetailDrawer(toolName) {
    const bd = $id("toolDetailDrawer");
    const titleEl = $id("toolDrawerName");
    const subEl = $id("toolDrawerSub");
    const bodyEl = $id("toolDrawerBody");
    const searchEl = $id("toolDrawerSearch");
    if (!bd || !bodyEl) return;
    titleEl.textContent = `🛠️ ${toolName} — 呼叫明細`;
    subEl.textContent = "正在掃描歷史紀錄…";
    bodyEl.innerHTML = `<div style="color:var(--muted);padding:26px;text-align:center">🔍 正在載入 ${window.escapeHtml(toolName)} 每次呼叫內容…</div>`;
    if (searchEl) searchEl.value = "";
    bd.classList.add("show");
    try {
      const qs = new URLSearchParams({
        name: toolName,
        range: currentRange,
        period: currentPeriod || "",
        model: currentModelFilter,
        source: isClaudeWorkbench() ? "claude" : "agy",
      });
      const data = await window.api(`/api/analytics/tool?${qs.toString()}`);
      toolDetailCache = data;
      const pct = data.totalMatched ? ((data.okCount / data.totalMatched) * 100).toFixed(1) : "100.0";
      subEl.textContent = `區間：${currentRange} · 共 ${data.totalMatched} 次呼叫 · 成功 ${data.okCount} / 失敗 ${data.failCount} (${pct}%)`;
      renderToolDetailItems("");
    } catch (e) {
      subEl.textContent = "載入失敗";
      bodyEl.innerHTML = `<div style="color:#f87171;padding:20px">無法載入明細：${window.escapeHtml(e.message)}</div>`;
    }
  }

  function renderToolBars(tools) {
    const box = $id("anToolList");
    if (!box) return;
    if (!tools.length) {
      box.innerHTML = `<div style="color:var(--muted);font-size:12px">此期間無工具呼叫紀錄</div>`;
      return;
    }
    const maxTot = Math.max(1, ...tools.map((t) => t.total));
    box.innerHTML = tools.map((t) => {
      const wPct = Math.max(6, Math.round((t.total / maxTot) * 100));
      return `<div class="an-tool-row clickable" data-tool-name="${window.escapeHtml(t.name)}" title="點擊查看 ${window.escapeHtml(t.name)} 的詳細呼叫內容與結果">
        <div class="an-tool-top">
          <span class="an-tool-name">🔍 ${window.escapeHtml(t.name)}</span>
          <span style="font-size:11px;color:var(--muted)">${t.total} 次 · <span style="color:#4ade80">${t.okPct}% 成功</span>${t.failed ? ` · <span style="color:#f87171">${t.failed} 失敗</span>` : ""} <span style="color:#7dd3fc">▸</span></span>
        </div>
        <div class="an-tool-bar" style="width:${wPct}%">
          <div class="an-tool-ok" style="width:${t.okPct}%"></div>
          <div class="an-tool-fail" style="width:${t.failPct}%"></div>
        </div>
      </div>`;
    }).join("");
    box.querySelectorAll(".an-tool-row[data-tool-name]").forEach((row) => {
      row.onclick = () => openToolDetailDrawer(row.dataset.toolName);
    });
  }

  function renderHeatmap(grid) {
    const box = $id("anHeatmap");
    if (!box) return;
    const days = ["一", "二", "三", "四", "五", "六", "日"];
    let maxVal = 1;
    for (const row of grid) for (const v of row) if (v > maxVal) maxVal = v;

    let html = `<div></div>`;
    for (let h = 0; h < 24; h++) html += `<div class="an-hm-hr">${h % 3 === 0 ? h : ""}</div>`;
    for (let d = 0; d < 7; d++) {
      html += `<div class="an-hm-day">週${days[d]}</div>`;
      const row = grid[d] || [];
      for (let h = 0; h < 24; h++) {
        const v = row[h] || 0;
        const alpha = v === 0 ? 0.08 : 0.22 + (v / maxVal) * 0.78;
        const bg = v === 0 ? "rgba(30,41,59,0.75)" : `rgba(168,85,247,${alpha.toFixed(2)})`;
        html += `<div class="an-hm-cell" style="background:${bg}" title="週${days[d]} ${String(h).padStart(2, "0")}:00 — ${v} 步"></div>`;
      }
    }
    box.innerHTML = html;
  }

  function renderColdStarts(list) {
    const box = $id("anColdList");
    if (!box) return;
    if (!list.length) {
      box.innerHTML = `<div style="color:#4ade80;font-size:12.5px;padding:12px">🎉 太棒了！此期間沒有偵測到 ≥ 50K 的 0% 快取冷啟動燒額度事件！</div>`;
      return;
    }
    box.innerHTML = list.map((c) => `
      <div class="an-cold-item" data-jump-sid="${window.escapeHtml(c.sessionId)}" style="cursor:pointer" title="點擊跳轉到該會話">
        <div class="ci-left">
          <div class="ci-title">${window.escapeHtml(c.emoji)} ${window.escapeHtml(c.title)}</div>
          <div class="ci-meta">${window.escapeHtml(c.at)} · ${window.escapeHtml(c.model)} · 快取命中 ${c.cacheHitPct}%</div>
        </div>
        <div class="ci-val">+${fmtNum(c.uncached)}</div>
      </div>
    `).join("");
    box.querySelectorAll("[data-jump-sid]").forEach((el) => {
      el.onclick = () => {
        if (window.V05?.switchView) window.V05.switchView("chat");
        window.attachSession?.(el.dataset.jumpSid);
      };
    });
  }

  function renderTopSessions(list) {
    const tbody = $id("anTopSessionsBody");
    if (!tbody) return;
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="color:var(--muted);text-align:center">無會話資料</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map((s) => `
      <tr data-sid="${window.escapeHtml(s.sessionId)}" data-is-sub="${s.isSubagent ? '1' : '0'}" data-pid="${window.escapeHtml(s.parentId || '')}">
        <td style="max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${s.isSubagent ? "📁 " : ""}${window.escapeHtml(s.title)}${s.subagentCount ? ` <span style="color:#93c5fd;font-size:10.5px">[📁${s.subagentCount}]</span>` : ""}</td>
        <td>${window.escapeHtml(s.emoji)} ${window.escapeHtml(s.model)}</td>
        <td>${s.steps}</td>
        <td><strong>${fmtNum(s.uncached)}</strong></td>
        <td style="color:${s.cacheHitPct >= 80 ? '#4ade80' : '#fbbf24'}">${s.cacheHitPct}%</td>
        <td style="color:var(--muted)">${window.escapeHtml(s.lastAt)}</td>
      </tr>
    `).join("");
    tbody.querySelectorAll("tr[data-sid]").forEach((tr) => {
      tr.onclick = () => {
        if (tr.dataset.isSub === "1") {
          openSubagent(tr.dataset.sid, tr.dataset.pid);
        } else {
          if (window.V05?.switchView) window.V05.switchView("chat");
          window.attachSession?.(tr.dataset.sid);
        }
      };
    });
  }

  function renderHealthStrip(health) {
    const box = $id("anHealthStrip");
    if (!box) return;
    const mem = health.memory || {};
    const sc = health.schedules || {};
    const q = health.quota || {};
    const pills = [
      `🌌 記憶星海：<strong>${mem.activeNodes || 0}</strong> 活躍 / ${mem.supersededNodes || 0} 歷史灰星${mem.staleNodes ? ` / <span style="color:#fbbf24">⚠ ${mem.staleNodes} 過時</span>` : " / 0 過時"}`,
      `⏰ 排程任務：<strong>${sc.enabledTasks || 0}/${sc.totalTasks || 0}</strong> 啟用 · 今日已跑 ${sc.ranToday || 0} · 報告 ${sc.reportsCount || 0} 份`,
    ];
    for (const pool of (q.pools || []).slice(0, 3)) {
      pills.push(`🔋 ${window.escapeHtml(pool.name || "Pool")}：<strong>${pool.remainingPct ?? "?"}%</strong>`);
    }
    box.innerHTML = pills.map((p) => `<div class="an-health-pill">${p}</div>`).join("");
  }

  /* =========================================================
   * 6.5 Local OpenAI v1 Provider (Strata / LAN LLM) Controller
   * ========================================================= */
  let localProviderState = null;

  function renderLocalProvider(st) {
    if (!st) return;
    localProviderState = st;
    if (window.state) window.state.localProvider = st;
    const cfg = st.config || {};
    const nameEl = $id("localStatusName");
    const pillEl = $id("localStatusPill");
    const metaEl = $id("localStatusMeta");
    const cardEl = $id("localProviderCard");
    if (!nameEl || !pillEl || !metaEl) return;

    const online = Boolean(st.online);
    const enabled = cfg.enabled !== false;
    const dotCls = !enabled ? "off" : online ? "on" : "off";
    const dispName = cfg.name || "Strata";
    nameEl.innerHTML = `<span class="local-dot ${dotCls}"></span>${window.escapeHtml(dispName)}`;
    nameEl.title = `${dispName} (${cfg.baseUrl || ""})`;
    if (!enabled) {
      pillEl.textContent = "已停用";
      pillEl.className = "acct-pill off";
      metaEl.textContent = "點擊「⚙️ 設定」啟用局網模型";
      cardEl?.classList.remove("is-online");
    } else if (online) {
      const ctxK = st.maxContext ? `${Math.round(st.maxContext / 1024)}K` : "";
      const imgTag = st.images ? " · 看圖" : "";
      pillEl.textContent = `${ctxK ? ctxK + " · " : ""}0額度`;
      pillEl.className = "acct-pill local-ok";
      metaEl.textContent = `${st.activeModel || cfg.model || "Strata"} · ${st.latencyMs ?? 0}ms${imgTag}`;
      cardEl?.classList.add("is-online");
    } else {
      pillEl.textContent = "離線";
      pillEl.className = "acct-pill off";
      metaEl.textContent = st.error || `無法連線：${cfg.baseUrl || ""}`;
      cardEl?.classList.remove("is-online");
    }
  }

  async function probeLocalProvider(force = true) {
    const btn = $id("probeLocalBtn");
    if (btn) btn.disabled = true;
    try {
      const st = await window.api(`/api/local/status?probe=${force ? "1" : "0"}`);
      renderLocalProvider(st);
      if (window.V05?.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
      return st;
    } catch (e) {
      window.log?.("[local] " + e.message);
      return null;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function fillLocalModal(st) {
    const cfg = st?.config || {};
    if ($id("lmEnabled")) $id("lmEnabled").checked = cfg.enabled !== false;
    if ($id("lmName")) $id("lmName").value = cfg.name || "Local LLM";
    if ($id("lmBaseUrl")) $id("lmBaseUrl").value = cfg.baseUrl || "http://127.0.0.1:11434/v1";
    if ($id("lmApiKey")) {
      $id("lmApiKey").value = "";
      $id("lmApiKey").placeholder = cfg.hasApiKey ? "已儲存金鑰（留空沿用，填 __CLEAR__ 清除）" : "留空表示無需金鑰";
    }
    if ($id("lmModel")) $id("lmModel").value = cfg.model || st?.activeModel || "local-model";
    if ($id("lmMaxCtx")) $id("lmMaxCtx").value = String(cfg.maxContext || st?.maxContext || 262144);
    if ($id("lmTemp")) $id("lmTemp").value = String(cfg.temperature ?? 0.7);
    if ($id("lmSysPrompt")) $id("lmSysPrompt").value = cfg.systemPrompt || "";
    const dl = $id("lmModelDatalist");
    if (dl) {
      dl.innerHTML = (st?.models || [])
        .map((m) => `<option value="${window.escapeHtml(m.id)}"></option>`)
        .join("");
    }
    const resEl = $id("lmProbeResult");
    if (resEl && st) {
      if (st.online) {
        const ms = (st.models || []).map((m) => m.id).join(", ") || st.activeModel || "-";
        resEl.className = "local-probe-result ok";
        resEl.textContent = `🟢 連線正常（${st.latencyMs}ms · 視窗 ${Math.round((st.maxContext || 0) / 1024)}K${st.images ? " · 支援看圖" : ""}）｜可用模型：${ms}`;
      } else {
        resEl.className = "local-probe-result err";
        resEl.textContent = `🔴 尚未連上：${st.error || "無法連線"}`;
      }
    }
  }

  async function openLocalProviderModal() {
    const bd = $id("localProviderModal");
    if (!bd) return;
    if (localProviderState) fillLocalModal(localProviderState);
    bd.classList.add("show");
    const fresh = await probeLocalProvider(true);
    if (fresh) fillLocalModal(fresh);
  }

  function closeLocalProviderModal() {
    $id("localProviderModal")?.classList.remove("show");
  }

  async function saveLocalProviderConfig(closeOnOk = true) {
    const btn = $id("localModalSaveBtn");
    const resEl = $id("lmProbeResult");
    if (btn) btn.disabled = true;
    if (resEl) {
      resEl.className = "local-probe-result";
      resEl.textContent = "⏳ 儲存設定並測試連線中…";
    }
    try {
      const payload = {
        enabled: Boolean($id("lmEnabled")?.checked),
        name: ($id("lmName")?.value || "").trim(),
        baseUrl: ($id("lmBaseUrl")?.value || "").trim(),
        model: ($id("lmModel")?.value || "").trim(),
        maxContext: Number($id("lmMaxCtx")?.value || 262144),
        temperature: Number($id("lmTemp")?.value ?? 0.7),
        systemPrompt: $id("lmSysPrompt")?.value || "",
      };
      const keyVal = ($id("lmApiKey")?.value || "").trim();
      if (keyVal) payload.apiKey = keyVal;
      const st = await window.api("/api/local/config", payload);
      renderLocalProvider(st);
      fillLocalModal(st);
      if (window.V05?.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
      window.log?.(`[local] 已更新本地模型設定：${st.config?.baseUrl} (${st.online ? "線上" : "離線"})`);
      if (closeOnOk && st.online) setTimeout(closeLocalProviderModal, 600);
    } catch (e) {
      if (resEl) {
        resEl.className = "local-probe-result err";
        resEl.textContent = `❌ 儲存失敗：${e.message}`;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* =========================================================
   * 7. Bind UI Events & SSE Routing
   * ========================================================= */
  function bindUi() {
    // Auto-approve toggle
    const aaBtn = $id("autoApproveBtn");
    if (aaBtn) {
      aaBtn.onclick = () => patchSettings({ autoApprove: !settings.autoApprove });
    }

    // Model switch modal buttons
    $id("msCompactSwitchBtn")?.addEventListener("click", () => confirmModelSwitch(true));
    $id("msDirectSwitchBtn")?.addEventListener("click", () => confirmModelSwitch(false));
    $id("msCancelBtn")?.addEventListener("click", closeModelSwitchModal);
    $id("modelSwitchModal")?.addEventListener("click", (e) => {
      if (e.target.id === "modelSwitchModal") closeModelSwitchModal();
    });

    // File preview drawer buttons
    $id("fileDrawerCloseBtn")?.addEventListener("click", closeFilePreview);
    $id("filePreviewDrawer")?.addEventListener("click", (e) => {
      if (e.target.id === "filePreviewDrawer") closeFilePreview();
    });
    $id("fileDrawerCopyPathBtn")?.addEventListener("click", () => {
      if (currentPreviewFile.path) {
        navigator.clipboard.writeText(currentPreviewFile.path);
        const b = $id("fileDrawerCopyPathBtn");
        b.textContent = "✓ 已複製路徑";
        setTimeout(() => { b.textContent = "📋 複製路徑"; }, 1200);
      }
    });
    $id("fileDrawerCopyTextBtn")?.addEventListener("click", () => {
      if (currentPreviewFile.content) {
        navigator.clipboard.writeText(currentPreviewFile.content);
        const b = $id("fileDrawerCopyTextBtn");
        b.textContent = "✓ 已複製內容";
        setTimeout(() => { b.textContent = "📄 複製內容"; }, 1200);
      }
    });

    // Subagent inspector buttons
    $id("subagentBackBtn")?.addEventListener("click", () => {
      if (window.V05?.switchView) window.V05.switchView("chat");
      if (currentSubagent.parentId && window.state?.sessionId !== currentSubagent.parentId) {
        window.attachSession?.(currentSubagent.parentId);
      }
    });
    $id("subagentRefreshBtn")?.addEventListener("click", refreshSubagentDetail);
    $id("subagentBody")?.addEventListener("click", (e) => {
      const link = e.target.closest("a.local-file-link");
      if (link) {
        e.preventDefault();
        openFilePreview(link.dataset.path || "");
      }
    });

    // Analytics range & ledger tab & model filter & hover tooltip
    document.querySelectorAll(".an-range-btn").forEach((btn) => {
      btn.onclick = () => {
        switchAnalyticsWindow(btn.dataset.range || "latest_reset", "");
      };
    });
    document.querySelectorAll("#anLedgerTabSeg .amv-seg-btn").forEach((btn) => {
      btn.onclick = () => {
        ledgerTabMode = btn.dataset.ledgerTab || "cycles";
        document.querySelectorAll("#anLedgerTabSeg .amv-seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        if (analyticsData?.timeDimensions) renderTimeDimensions(analyticsData.timeDimensions);
      };
    });
    const mf = $id("anModelFilter");
    if (mf) {
      mf.onchange = () => {
        currentModelFilter = mf.value;
        loadAnalytics();
      };
    }
    $id("anRefreshBtn")?.addEventListener("click", loadAnalytics);

    // Per-Model Value Matrix controls (Weekly / 5h switch, Sort, Live Probe)
    document.querySelectorAll("#anMvWindowSeg .amv-seg-btn").forEach((btn) => {
      btn.onclick = () => {
        mvWindowMode = btn.dataset.mvWin === "h5" ? "h5" : "weekly";
        document.querySelectorAll("#anMvWindowSeg .amv-seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
        if (analyticsData?.modelValue) renderModelValueMatrix(analyticsData.modelValue);
      };
    });
    const mvSort = $id("anMvSortSel");
    if (mvSort) {
      mvSort.onchange = () => {
        mvSortMode = mvSort.value || "value";
        if (analyticsData?.modelValue) renderModelValueMatrix(analyticsData.modelValue);
      };
    }
    const mvProbe = $id("anMvProbeBtn");
    if (mvProbe) {
      mvProbe.onclick = async () => {
        mvProbe.disabled = true;
        const orig = mvProbe.textContent;
        mvProbe.textContent = "📡 採樣中…";
        try {
          await window.api("/api/quota?force=1");
          await loadAnalytics();
        } catch (e) {
          window.log?.("[mv-probe] " + e.message);
        } finally {
          mvProbe.disabled = false;
          mvProbe.textContent = orig;
        }
      };
    }

    const canvas = $id("anTrendCanvas");
    const tip = $id("anTrendTooltip");
    if (canvas && tip) {
      canvas.addEventListener("mousemove", (e) => {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const hit = trendHitBoxes.find((b) => mx >= b.x && mx <= b.x + b.w);
        if (!hit) { tip.style.display = "none"; return; }
        const s = hit.item;
        tip.style.display = "block";
        tip.innerHTML = `<strong>${window.escapeHtml(s.key)}</strong> (${s.steps} 步)<br>未命中：${fmtNum(s.uncached)} · 快取：${fmtNum(s.cacheRead)}<br>輸出：${fmtNum(s.output)} · 命中率：<span style="color:#4ade80">${s.cacheHitPct}%</span>`;
        tip.style.left = Math.min(rect.width - 180, Math.max(8, mx + 12)) + "px";
        tip.style.top = Math.max(6, my - 58) + "px";
      });
      canvas.addEventListener("mouseleave", () => { tip.style.display = "none"; });
    }

    window.addEventListener("resize", () => {
      if (analyticsData && $id("analyticsView")?.classList.contains("active")) {
        drawTrendChart(analyticsData.dailySeries || []);
      }
    });

    $id("toolDrawerCloseBtn")?.addEventListener("click", closeToolDetailDrawer);
    $id("toolDetailDrawer")?.addEventListener("click", (e) => {
      if (e.target === $id("toolDetailDrawer")) closeToolDetailDrawer();
    });
    $id("toolDrawerSearch")?.addEventListener("input", (e) => {
      renderToolDetailItems(e.target.value);
    });

    // Local OpenAI v1 provider controls
    $id("probeLocalBtn")?.addEventListener("click", () => probeLocalProvider(true));
    $id("configLocalBtn")?.addEventListener("click", openLocalProviderModal);
    $id("localModalCloseBtn")?.addEventListener("click", closeLocalProviderModal);
    $id("localProviderModal")?.addEventListener("click", (e) => {
      if (e.target.id === "localProviderModal") closeLocalProviderModal();
    });
    $id("localModalFetchBtn")?.addEventListener("click", () => saveLocalProviderConfig(false));
    $id("localModalSaveBtn")?.addEventListener("click", () => saveLocalProviderConfig(true));

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeFilePreview();
        closeToolDetailDrawer();
        closeModelSwitchModal();
        closeLocalProviderModal();
      }
    });
  }

  function handleSse(msg) {
    if (msg.type === "local_status" && msg.payload) {
      renderLocalProvider(msg.payload);
      return true;
    }
    if (msg.type === "settings_update" && msg.payload) {
      settings = { ...settings, ...msg.payload };
      renderSettingsUI();
      return true;
    }
    if (msg.type === "permission_auto_approved" && msg.payload) {
      appendAutoApprovePill(msg.payload);
      return true;
    }
    if (msg.type === "handoff_proposal" && msg.payload) {
      proposalsList = [...proposalsList.filter((x) => x.id !== msg.payload.id), msg.payload];
      renderProposalBar(proposalsList);
      return true;
    }
    if (msg.type === "handoff_resolved" && msg.payload) {
      proposalsList = proposalsList.filter((x) => x.id !== msg.payload.id);
      renderProposalBar(proposalsList);
      return true;
    }
    if (msg.type === "handoff_status" && msg.payload) {
      appendHandoffStatusPill(msg.payload);
      if (msg.payload.configOptions && window.renderConfigOptions) {
        window.renderConfigOptions(msg.payload.configOptions);
      }
      if (msg.payload.status === "done" && window.V05?.loadSessionsTree) {
        window.V05.loadSessionsTree().catch(() => {});
      }
      return true;
    }
    return false;
  }

  window.V07 = {
    bindUi,
    applyStatus,
    handleSse,
    handleModelChange,
    patchSettings,
    renderSettingsUI,
    buildAutoApprovePillEl,
    openFilePreview,
    closeFilePreview,
    openSubagent,
    loadAnalytics,
    renderLocalProvider,
    openLocalProviderModal,
    probeLocalProvider,
    getSettings: () => ({ ...settings }),
  };
})();
