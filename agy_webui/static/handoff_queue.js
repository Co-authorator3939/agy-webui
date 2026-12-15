/* 4N Handoff Queue UI (Web MCP Delegation Board) */
(function () {
  const $id = (id) => document.getElementById(id);

  let state = {
    open: false,
    filter: "active", // active | all | pending | dispatched | done | verified
    data: null,
    loading: false,
    pollTimer: null,
  };

  const esc = window.AgyCommon.escHtml;

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function statusBadgeMeta(status) {
    switch (status) {
      case "pending":
        return { cls: "st-pending", label: "⏳ 待派給 Web" };
      case "dispatched":
        return { cls: "st-dispatched", label: "🚀 已叫 Web 處理" };
      case "done":
        return { cls: "st-done", label: "✅ Web 已完工" };
      case "verified":
        return { cls: "st-verified", label: "📦 已驗收歸檔" };
      default:
        return { cls: "st-pending", label: status || "待處理" };
    }
  }

  function updateTopbarBadge(data) {
    const btn = $id("topHandoffBtn");
    const badge = $id("topHandoffBadge");
    if (!btn || !badge) return;
    const cnt = Number(data?.pendingCount || 0);
    badge.textContent = String(cnt);
    badge.style.display = cnt > 0 ? "inline-flex" : "none";
    btn.classList.toggle("has-pending", cnt > 0);
    btn.title = cnt > 0
      ? `Gemini 4 Neon有 ${cnt} 張委託單等你交給 Web 端 MCP 處理（點擊查看）`
      : "Gemini 4 Neon派工單（Web 端 MCP 協作待辦區）";
  }

  async function refresh(silent = false) {
    if (state.loading) return;
    state.loading = true;
    const listEl = $id("hoList");
    if (!silent && listEl && !state.data) {
      listEl.innerHTML = `<div class="ho-empty">⏳ 正在掃描委託資料夾…</div>`;
    }
    try {
      const res = await window.api("/api/handoff/requests");
      if (res && res.ok) {
        state.data = res;
        updateTopbarBadge(res);
        if (state.open) renderModal();
      }
    } catch (err) {
      if (!silent && listEl) {
        listEl.innerHTML = `<div class="ho-empty">⚠️ 載入委託單失敗：${esc(err?.message || err)}</div>`;
      }
    } finally {
      state.loading = false;
    }
  }

  function getFilteredItems() {
    const items = Array.isArray(state.data?.items) ? state.data.items : [];
    if (state.filter === "all") return items;
    if (state.filter === "active") return items.filter((x) => x.status !== "verified");
    return items.filter((x) => x.status === state.filter);
  }

  function renderModal() {
    const data = state.data;
    const dirEl = $id("hoDirPath");
    if (dirEl && data) {
      dirEl.textContent = data.rootDir || "data/handoff_requests";
      dirEl.title = data.rootDir || "";
    }

    const counts = data?.counts || {};
    const totalAll = (data?.items || []).length;
    const totalActive = totalAll - Number(counts.verified || 0);
    document.querySelectorAll(".ho-filter-btn").forEach((b) => {
      const f = b.dataset.filter;
      b.classList.toggle("active", f === state.filter);
      const cSpan = b.querySelector(".ho-fc");
      if (cSpan) {
        if (f === "active") cSpan.textContent = String(totalActive);
        else if (f === "all") cSpan.textContent = String(totalAll);
        else cSpan.textContent = String(Number(counts[f] || 0));
      }
    });

    const listEl = $id("hoList");
    if (!listEl) return;
    const items = getFilteredItems();
    if (!items.length) {
      listEl.innerHTML = `
        <div class="ho-empty">
          <div style="font-size:26px;margin-bottom:6px">📬</div>
          <div><strong>目前沒有符合條件的委託單</strong></div>
          <div style="margin-top:6px;opacity:.8;font-size:12px">
            當 Gemini 4 Neon把局部小功能寫進委託資料夾後，右上角「📬 委託單」會自動亮起紅點提醒你，<br/>
            點進來一鍵複製 Prompt 就能叫 Web 端 Gemini 4 Neon透過 MCP 過來完成！
          </div>
        </div>`;
      return;
    }

    listEl.innerHTML = items.map((it) => {
      const st = statusBadgeMeta(it.status);
      const targets = Array.isArray(it.targetFiles) && it.targetFiles.length
        ? `<div class="ho-tags">${it.targetFiles.map((f) => `<span class="ho-tag">📄 ${esc(f)}</span>`).join("")}</div>`
        : "";
      const ctxBadge = it.contextFiles?.length
        ? `<span class="ho-meta-pill">📎 參考檔 ${it.contextFiles.length}</span>`
        : "";
      const resBadge = it.resultFiles?.length
        ? `<span class="ho-meta-pill is-result">🎉 已交付 ${it.resultFiles.length} 檔</span>`
        : "";
      const resListHtml = it.resultFiles?.length
        ? `<div class="ho-subfiles"><strong>🎉 Web 端交付檔案（result/）：</strong>${it.resultFiles
            .map((f) => `<code>${esc(f.name)} (${fmtSize(f.size)})</code>`)
            .join(" · ")}</div>`
        : "";
      const ctxListHtml = it.contextFiles?.length
        ? `<div class="ho-subfiles"><strong>📎 附帶參考檔（context/）：</strong>${it.contextFiles
            .map((f) => `<code>${esc(f.name)} (${fmtSize(f.size)})</code>`)
            .join(" · ")}</div>`
        : "";

      return `
        <article class="ho-card ${st.cls}" data-id="${esc(it.id)}">
          <div class="ho-card-head">
            <div class="ho-card-title-wrap">
              <span class="ho-status-pill ${st.cls}">${esc(st.label)}</span>
              <h4 class="ho-card-title">${esc(it.title)}</h4>
            </div>
            <div class="ho-card-meta">
              <span>💜 ${esc(it.sender || "Gemini 4 Neon")}</span>
              <span>· ${esc(it.createdAt || "")}</span>
              ${ctxBadge}${resBadge}
            </div>
          </div>
          ${it.summary ? `<div class="ho-card-summary">${esc(it.summary)}</div>` : ""}
          ${targets}
          <div class="ho-card-actions">
            <button type="button" class="ho-btn-primary ho-act-copy" data-id="${esc(it.id)}" title="複製可直接貼到 Gemini Web 端的 MCP 領單指令">📋 複製給 Web Gemini 4 Neon</button>
            <button type="button" class="ho-btn ho-act-open" data-id="${esc(it.id)}" title="在檔案總管開啟這張工單的資料夾">📂 開資料夾</button>
            <select class="ho-status-sel" data-id="${esc(it.id)}" title="切換工單處理狀態">
              <option value="pending" ${it.status === "pending" ? "selected" : ""}>⏳ 待派給 Web</option>
              <option value="dispatched" ${it.status === "dispatched" ? "selected" : ""}>🚀 已叫 Web 處理</option>
              <option value="done" ${it.status === "done" ? "selected" : ""}>✅ Web 已完工</option>
              <option value="verified" ${it.status === "verified" ? "selected" : ""}>📦 已驗收歸檔</option>
            </select>
            <button type="button" class="ho-btn ho-btn-danger ho-act-del" data-id="${esc(it.id)}" title="刪除這張委託單">🗑️</button>
          </div>
          <details class="ho-details">
            <summary>檢視任務單全文（PROMPT.md）與附檔明細</summary>
            ${ctxListHtml}
            ${resListHtml}
            <pre class="ho-prompt-pre">${esc(it.prompt || "(空白)")}</pre>
          </details>
        </article>
      `;
    }).join("");
  }

  async function copyText(txt, btnEl) {
    try {
      await navigator.clipboard.writeText(txt);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = txt;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = "✓ 已複製！去貼給 Web Gemini 4 Neon吧";
      setTimeout(() => { btnEl.textContent = orig; }, 1800);
    }
  }

  function openModal() {
    const m = $id("handoffModal");
    if (!m) return;
    state.open = true;
    m.classList.add("show");
    if (state.data) renderModal();
    refresh(false);
  }

  function closeModal() {
    const m = $id("handoffModal");
    if (!m) return;
    state.open = false;
    m.classList.remove("show");
  }

  function bindEvents() {
    $id("topHandoffBtn")?.addEventListener("click", openModal);
    $id("hoCloseBtn")?.addEventListener("click", closeModal);
    $id("handoffModal")?.addEventListener("click", (e) => {
      if (e.target === $id("handoffModal")) closeModal();
    });
    $id("hoRefreshBtn")?.addEventListener("click", () => refresh(false));
    $id("hoOpenRootBtn")?.addEventListener("click", async () => {
      try {
        await window.api("/api/handoff/requests/open-dir", {});
      } catch (err) {
        alert("開啟資料夾失敗：" + (err?.message || err));
      }
    });
    $id("hoToggleNewBtn")?.addEventListener("click", () => {
      const box = $id("hoNewFormWrap");
      if (!box) return;
      const show = box.style.display === "none" || !box.style.display;
      box.style.display = show ? "block" : "none";
      if (show) $id("hoNewTitle")?.focus();
    });
    $id("hoCreateCancelBtn")?.addEventListener("click", () => {
      const box = $id("hoNewFormWrap");
      if (box) box.style.display = "none";
    });
    $id("hoCreateSubmitBtn")?.addEventListener("click", async () => {
      const title = ($id("hoNewTitle")?.value || "").trim();
      const targetFiles = ($id("hoNewTargets")?.value || "").trim();
      const prompt = ($id("hoNewPrompt")?.value || "").trim();
      if (!title || !prompt) {
        alert("請填寫標題與給 Web 端 Gemini 4 Neon的任務說明！");
        return;
      }
      const btn = $id("hoCreateSubmitBtn");
      if (btn) btn.disabled = true;
      try {
        const res = await window.api("/api/handoff/requests/create", {
          title,
          targetFiles,
          prompt,
          sender: "使用者 / Gemini 4 Neon",
        });
        if (res && res.ok) {
          if ($id("hoNewTitle")) $id("hoNewTitle").value = "";
          if ($id("hoNewTargets")) $id("hoNewTargets").value = "";
          if ($id("hoNewPrompt")) $id("hoNewPrompt").value = "";
          const box = $id("hoNewFormWrap");
          if (box) box.style.display = "none";
          if (res.list) {
            state.data = res.list;
            updateTopbarBadge(res.list);
            renderModal();
          } else {
            await refresh(false);
          }
        } else {
          alert("建立失敗：" + (res?.error || "未知錯誤"));
        }
      } catch (err) {
        alert("建立失敗：" + (err?.message || err));
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.querySelectorAll(".ho-filter-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filter = btn.dataset.filter || "active";
        renderModal();
      });
    });

    $id("hoList")?.addEventListener("click", async (e) => {
      const copyBtn = e.target.closest(".ho-act-copy");
      if (copyBtn) {
        const id = copyBtn.dataset.id;
        const it = (state.data?.items || []).find((x) => x.id === id);
        if (it) {
          await copyText(it.webPrompt || it.prompt || "", copyBtn);
          if (it.status === "pending") {
            // Auto mark dispatched gently so user knows it's been handed off
            try {
              const res = await window.api("/api/handoff/requests/status", { id, status: "dispatched" });
              if (res?.list) {
                state.data = res.list;
                updateTopbarBadge(res.list);
                setTimeout(() => { if (state.open) renderModal(); }, 1200);
              }
            } catch {}
          }
        }
        return;
      }
      const openBtn = e.target.closest(".ho-act-open");
      if (openBtn) {
        const id = openBtn.dataset.id;
        try {
          await window.api("/api/handoff/requests/open-dir", { id });
        } catch (err) {
          alert("開啟資料夾失敗：" + (err?.message || err));
        }
        return;
      }
      const delBtn = e.target.closest(".ho-act-del");
      if (delBtn) {
        const id = delBtn.dataset.id;
        if (!confirm(`確定要刪除委託單「${id}」及其資料夾嗎？`)) return;
        try {
          const res = await window.api("/api/handoff/requests/delete", { id });
          if (res?.list) {
            state.data = res.list;
            updateTopbarBadge(res.list);
            renderModal();
          }
        } catch (err) {
          alert("刪除失敗：" + (err?.message || err));
        }
      }
    });

    $id("hoList")?.addEventListener("change", async (e) => {
      const sel = e.target.closest(".ho-status-sel");
      if (!sel) return;
      const id = sel.dataset.id;
      const status = sel.value;
      try {
        const res = await window.api("/api/handoff/requests/status", { id, status });
        if (res?.list) {
          state.data = res.list;
          updateTopbarBadge(res.list);
          renderModal();
        }
      } catch (err) {
        alert("更新狀態失敗：" + (err?.message || err));
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.open) closeModal();
    });
  }

  function init() {
    bindEvents();
    refresh(true);
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") refresh(true);
    }, 30000);
  }

  window.HandoffQueueUI = {
    init,
    open: openModal,
    close: closeModal,
    refresh,
  };
})();
