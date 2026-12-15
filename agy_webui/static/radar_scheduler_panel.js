/* ============================================================================
 * AGY WebUI — Daily Scheduler & Multi-Source Hot Radar Panel Module
 * Extracted from static/v05_panels.js for clean modular maintenance
 * ============================================================================ */
(function () {
  const $id = (id) => document.getElementById(id);

  const escapeHtml = window.AgyCommon.escHtml;

  let latestRadarState = null;
  let currentReportFile = "";

  /* =========================================================
   * 4. Daily Scheduler & Morning News Report Viewer
   * ========================================================= */
  async function loadSchedules() {
    try {
      const data = await window.api("/api/schedules");
      renderSchedules(data);
    } catch (e) {
      window.log("[sched] " + e.message);
    }
    loadRedditRadar().catch(() => {});
  }

  async function loadRedditRadar() {
    try {
      const st = await window.api("/api/radar/status");
      renderRedditRadar(st);
    } catch {}
  }

  let _lastRadarState = null;
  let _sourcesTab = "sources"; // "sources" | "profile" | "browser"
  const _browserWizard = { step: "idle", browsers: [], msg: "", err: "" };

  function renderRedditRadar(st) {
    if (!st || typeof st !== "object") return;
    _lastRadarState = st;
    const cfg = st.config || {};
    const chk = $id("radarEnableChk");
    if (chk) chk.checked = Boolean(cfg.enabled);
    const fcChk = $id("radarFactCheckChk");
    if (fcChk) fcChk.checked = cfg.factCheckEnabled !== false;
    const sel = $id("radarIntervalSel");
    if (sel && cfg.intervalMin) {
      const v = String(cfg.intervalMin);
      if ([...sel.options].some((o) => o.value === v)) sel.value = v;
    }
    const scanBtn = $id("radarScanBtn");
    if (scanBtn) {
      scanBtn.disabled = Boolean(st.running);
      scanBtn.textContent = st.running ? "⏳ 掃描中…" : "🔍 立即掃描";
    }
    const badge = $id("radarBadge");
    if (badge) {
      if (st.running) {
        badge.textContent = "掃描中…";
        badge.className = "badge busy";
      } else if (st.lastStatus === "blocked") {
        badge.textContent = "冷卻中";
        badge.className = "badge";
      } else if (st.blackout?.active) {
        badge.textContent = "🌙 禁飛窗禮讓";
        badge.className = "badge";
      } else if (cfg.enabled) {
        badge.textContent = "監控中";
        badge.className = "badge ok";
      } else {
        badge.textContent = "已暫停";
        badge.className = "badge";
      }
    }
    const line = $id("radarStatusLine");
    if (line) {
      const parts = [];
      if (st.lastMessage) parts.push(st.lastMessage);
      if (st.lastScanAt) parts.push(`上次：${st.lastScanAt.slice(5, 16).replace("T", " ")}`);
      if (cfg.enabled && st.nextDueInSec > 0 && !st.running) {
        const mins = Math.max(1, Math.ceil(st.nextDueInSec / 60));
        parts.push(`約 ${mins} 分後再巡`);
      }
      line.textContent = parts.join(" · ") || "待命中";
    }
    const subsRow = $id("radarSubsRow");
    if (subsRow) {
      const pills = [];
      const extras = Array.isArray(cfg.extraSources) ? cfg.extraSources : [];
      let hasLinuxDo = false;
      for (const ex of extras) {
        if (!ex) continue;
        const on = ex.enabled !== false;
        const cls = "radar-sub-pill is-toggleable" + (on ? "" : " is-off");
        if (ex.type === "linux_do") hasLinuxDo = true;
        if (ex.type === "x_profiles") {
          const hCnt = Array.isArray(ex.handles) ? ex.handles.length : 0;
          pills.push(`<button type="button" class="${cls}" data-toggle-extra="${escapeHtml(ex.id)}" title="點擊切換開關｜優先巡邏：${escapeHtml((ex.handles || []).map(h => '@' + h).join(', '))}">📢 ${escapeHtml(ex.label || "X 一手工程師")}${hCnt ? ` (${hCnt})` : ""}</button>`);
        } else if (ex.type === "linux_do" || ex.type === "forum") {
          pills.push(`<button type="button" class="${cls}" data-toggle-extra="${escapeHtml(ex.id)}" title="點擊切換自訂論壇巡邏">💬 ${escapeHtml(ex.label || "自訂論壇來源")}</button>`);
        } else {
          pills.push(`<button type="button" class="${cls}" data-toggle-extra="${escapeHtml(ex.id)}" title="點擊切換 ${escapeHtml(ex.label || ex.type)} 開關">${escapeHtml(ex.label || ex.type || "論壇")}</button>`);
        }
      }
      const disSubs = new Set((Array.isArray(cfg.disabledSubreddits) ? cfg.disabledSubreddits : []).map((s) => String(s).toLowerCase()));
      for (const sub of (Array.isArray(cfg.subreddits) ? cfg.subreddits : [])) {
        const subOn = !disSubs.has(String(sub).toLowerCase());
        const subCls = "radar-sub-pill is-toggleable" + (subOn ? "" : " is-off");
        pills.push(`<button type="button" class="${subCls}" data-toggle-sub="${escapeHtml(sub)}" title="點擊切換 r/${escapeHtml(sub)} 開關">r/${escapeHtml(sub)}</button>`);
      }
      const adapters = Array.isArray(st.adapters) ? st.adapters : [];
      for (const adp of adapters) {
        if (!adp) continue;
        const on = adp.enabled !== false;
        const h = adp.health || {};
        const bad = h.ok === false ? " ⚠️" : "";
        const cls = "radar-sub-pill is-toggleable" + (on ? "" : " is-off");
        const tip = `熱插拔外掛（點擊切換開關）｜${adp.url || ""}${h.error ? "｜異常：" + h.error : ""}`;
        pills.push(`<button type="button" class="${cls}" data-toggle-adapter="${escapeHtml(adp.id)}" style="border-color:rgba(167,139,250,0.45)" title="${escapeHtml(tip)}">${escapeHtml(adp.icon || "🧩")} ${escapeHtml(adp.name || adp.id)}${bad}</button>`);
      }
      const ms = st.memoryStats || {};
      const memCnt = Number(ms.activeStories || 0);
      const memLabel = memCnt > 0 ? ` · 🧠 ${memCnt}事件` : "";
      const fcLabel = cfg.factCheckEnabled !== false ? " · 🛡️覆核" : "";
      const bm = st.browserMode || {};
      const modePref = String(cfg.scanModePref || "auto").toLowerCase();
      if (modePref === "public_http") {
        pills.push(`<button type="button" class="radar-sub-pill" data-open-browser-adv="1" style="border-color:rgba(148,163,184,0.45)" title="已手動鎖定公開免設定模式；點擊可切換回瀏覽器模式或自動切換">🌍 公開免設定（手動）</button>`);
      } else if (bm.cdpAlive === true) {
        pills.push(`<button type="button" class="radar-sub-pill" data-open-browser-adv="1" style="border-color:rgba(52,211,153,0.45);color:#6ee7b7" title="已連上專屬掃描瀏覽器，可掃描全站與需登入的論壇（點擊可切換模式或重選瀏覽器）">🌐 瀏覽器模式</button>`);
      } else {
        pills.push(`<button type="button" class="radar-sub-pill" data-open-browser-adv="1" style="border-color:rgba(148,163,184,0.42)" title="免設瀏覽器即可掃描公開來源（如 Hacker News）；點擊可至進階區切換模式或開啟專屬獨立瀏覽器">🌍 公開免設定</button>`);
      }
      pills.push(`<span class="radar-zero-pill" title="本地模型 深讀內文＋事件記憶去重＋全記憶二次覆核（0 雲端額度）">🏠 本地模型${memLabel}${fcLabel}</span>`);
      subsRow.innerHTML = pills.join("");
    }

    const srcBox = $id("radarSourcesBox");
    if (srcBox && srcBox.style.display !== "none") {
      renderRadarSourcesBox(st);
    }

    // Commander Missions list
    const missions = Array.isArray(cfg.missions) ? cfg.missions : [];
    const activeMissions = missions.filter((m) => m && m.enabled !== false);
    const mCntEl = $id("radarMissionCount");
    if (mCntEl) {
      mCntEl.textContent = String(activeMissions.length);
      mCntEl.className = "badge" + (activeMissions.length > 0 ? " ok" : "");
    }
    const mListEl = $id("radarMissionsList");
    if (mListEl) {
      if (!missions.length) {
        mListEl.innerHTML = `<div class="radar-mission-empty">尚未派發特別任務 — 點「➕ 派任務」可交代 本地模型必盯主題、關鍵詞與屏蔽詞</div>`;
      } else {
        mListEl.innerHTML = missions
          .map((m) => {
            const on = m.enabled !== false;
            const pTag = m.priority === "high" ? `<span class="rm-chip is-hot">🔥 高優先</span>` : "";
            const kwChips = (m.keywords || []).map((k) => `<span class="rm-chip">+${escapeHtml(k)}</span>`).join("");
            const exChips = (m.excludeKeywords || []).map((k) => `<span class="rm-chip is-ex">-${escapeHtml(k)}</span>`).join("");
            const expTxt = m.expiresAt ? `<span class="rm-exp">至 ${escapeHtml(m.expiresAt)}</span>` : "";
            const insTxt = m.instruction ? `<div class="rm-inst">${escapeHtml(m.instruction)}</div>` : "";
            return `<div class="radar-mission-card${on ? "" : " is-off"}" data-mid="${escapeHtml(m.id)}">`
              + `<div class="rm-head">`
              + `  <label class="rm-title"><input type="checkbox" class="rm-en-chk" ${on ? "checked" : ""} /> <span>${escapeHtml(m.title)}</span></label>`
              + `  <div class="rm-head-r">${expTxt}<button type="button" class="rm-del-btn" title="刪除任務">✕</button></div>`
              + `</div>`
              + insTxt
              + ((pTag || kwChips || exChips) ? `<div class="rm-chips">${pTag}${kwChips}${exChips}</div>` : "")
              + `</div>`;
          })
          .join("");
      }
    }

    // Transparency audit log (recent fact-checks + muted noise)
    const auditBox = $id("radarAuditBox");
    if (auditBox && auditBox.style.display !== "none") {
      renderRadarAuditBox(st);
    }

    const recentEl = $id("radarRecentList");
    if (recentEl) {
      const alerts = Array.isArray(st.recentAlerts) ? st.recentAlerts.slice(0, 5) : [];
      const pending = Array.isArray(st.pendingPreview) ? st.pendingPreview.slice(0, 4) : [];
      const blocks = [];
      if (Number(st.pendingCount || 0) > 0) {
        blocks.push(
          `<div class="radar-pending-note" style="display:flex;align-items:center;justify-content:space-between;gap:6px">`
          + `<span>⏳ 暫存 ${Number(st.pendingCount)} 篇熱度候選（待 本地模型深讀私訊）</span>`
          + `<button type="button" class="radar-force-btn" style="padding:2px 8px;font-size:11px;white-space:nowrap" ${st.running ? "disabled" : ""} title="立刻由 本地模型排隊篩選並私訊回報">⚡ 立即整理</button>`
          + `</div>`
        );
      }
      if (alerts.length) {
        blocks.push(
          alerts
            .map((a) => {
              const ic = (a.isUpdate || a.tier === "update") ? "🔄" : (a.tier === "hot" ? "🔥" : "⚡");
              const srcLbl = a.sourceLabel || (a.subreddit ? `r/${a.subreddit}` : "");
              const readIc = a.deepRead ? " · 📖" : "";
              const fcIc = a.factChecked === "revised" ? " · 🛡️修訂" : "";
              const metaTxt = (a.sourceType === "x_profiles"
                ? `📢 ${escapeHtml(a.flair || "X")} · ⏱ ${Number(a.ageHours || 0)}h`
                : (a.sourceType === "lcz" || a.sourceType === "linux_do" || a.sourceType === "forum")
                ? `👍 ${Number(a.score || 0)} · 💬 ${Number(a.comments || 0)} · 👁 ${Number(a.views || 0)}`
                : a.sourceType === "nga"
                ? `💬 ${Number(a.comments || 0)}回覆 · ${Number(a.ageHours || 0)}h`
                : `👍 ${Number(a.score || 0)} · 💬 ${Number(a.comments || 0)} · ${Number(a.scorePerHour || 0)}/時`) + readIc + fcIc;
              const safeHref = window.AgyCommon.safeUrl(a.url) || "#";
              return `<a class="radar-hit" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(a.why || a.origTitle || "")}">`
                + `<span class="radar-hit-top">${ic} <span class="radar-hit-sub">${escapeHtml(srcLbl)}</span> ${escapeHtml(a.zhTitle || a.origTitle || "")}</span>`
                + `<span class="radar-hit-meta">${metaTxt}</span>`
                + `</a>`;
            })
            .join("")
        );
      } else if (pending.length) {
        blocks.push(
          pending
            .map((p) => {
              const srcLbl = p.sourceLabel || (p.subreddit ? `r/${p.subreddit}` : "");
              const metaTxt = (p.sourceType === "lcz" || p.sourceType === "linux_do" || p.sourceType === "forum")
                ? `👍 ${Number(p.score || 0)} · 💬 ${Number(p.comments || 0)} · 👁 ${Number(p.views || 0)}`
                : p.sourceType === "nga"
                ? `💬 ${Number(p.comments || 0)}回覆 · ${Number(p.ageHours || 0)}h`
                : `👍 ${Number(p.score || 0)} · 💬 ${Number(p.comments || 0)} · ${Number(p.ageHours || 0)}h`;
              const safeHref = window.AgyCommon.safeUrl(p.url) || "#";
              return `<a class="radar-hit is-pending" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">`
                + `<span class="radar-hit-top"><span class="radar-hit-sub">${escapeHtml(srcLbl)}</span> ${escapeHtml(p.title || "")}</span>`
                + `<span class="radar-hit-meta">${metaTxt}</span>`
                + `</a>`;
            })
            .join("")
        );
      }
      recentEl.innerHTML = blocks.join("");
    }
  }

  function renderRadarAuditBox(st) {
    const box = $id("radarAuditBox");
    if (!box) return;
    const fcs = Array.isArray(st?.recentFactChecks) ? st.recentFactChecks.slice(0, 8) : [];
    const muted = Array.isArray(st?.recentMuted) ? st.recentMuted.slice(0, 6) : [];
    const parts = [];
    parts.push(`<div class="radar-audit-hd">🛡️ 全記憶二次覆核紀錄</div>`);
    if (!fcs.length) {
      parts.push(`<div class="radar-mission-empty">尚未有覆核紀錄（下次撈到新快報時會自動記錄通過／修訂／攔截理由）</div>`);
    } else {
      for (const r of fcs) {
        const v = r.verdict || "approve";
        const tag = v === "drop" ? `<span class="ra-tag is-drop">🚫 攔截</span>` : v === "revise" ? `<span class="ra-tag is-rev">✏️ 修訂</span>` : `<span class="ra-tag is-ok">✅ 通過</span>`;
        parts.push(
          `<div class="radar-audit-row">${tag} <span class="ra-src">${escapeHtml(r.sourceLabel || "")}</span> `
          + `<span class="ra-ttl">${escapeHtml(r.origTitle || "")}</span>`
          + (r.reason ? `<div class="ra-why">${escapeHtml(r.reason)}</div>` : "")
          + `</div>`
        );
      }
    }
    if (muted.length) {
      parts.push(`<div class="radar-audit-hd" style="margin-top:6px">🔇 近期擋掉的雜訊（為什麼沒推）</div>`);
      for (const m of muted) {
        parts.push(
          `<div class="radar-audit-row"><span class="ra-src">${escapeHtml(m.sourceLabel || "")}</span> `
          + `<span class="ra-ttl">${escapeHtml(m.title || "")}</span>`
          + `<div class="ra-why">理由：${escapeHtml(m.reason || "低訊噪")}</div></div>`
        );
      }
    }
    box.innerHTML = parts.join("");
  }

  function build4NAdaptPrompt({ url, name, category, taste, repairId }) {
    const isRepair = Boolean(repairId);
    const header = isRepair
      ? `請幫我修復／更新社群熱度雷達的熱插拔適配器 \`${repairId}\`：`
      : `請幫我為社群熱度雷達新增一個熱插拔網站適配器（免改主程式、免重啟 server.py）：`;
    return [
      header,
      `- 目標網址／作者主頁：${url}`,
      name ? `- 期望來源名稱：${name}` : "- 來源名稱：請依網頁內容自動取簡短易懂名稱",
      category ? `- 分類：${category}` : "- 分類：請自動歸類（例如 遊戲/ACG、科技、作者動態、綜合）",
      taste
        ? `- 此來源專屬口味（優先於預設 本地 GPU 畫像）：${taste}`
        : "- 此來源專屬口味：請依該網站主題寫一段精準的繁體中文篩選品味（不要硬套 本地 GPU 硬體畫像）",
      "",
      "【執行步驟】",
      "1. 使用孤立背景 Chrome CDP 分頁（`BrowserClient`, `activate=False`，用完立刻 `close_tab`，嚴禁碰觸使用者現有分頁與 `server.py`）打開目標網址勘查真實 DOM 結構（如遇 CAPTCHA/驗證請直接回報，不可繞過）。",
      "2. 產出一份熱插拔適配器 JSON 存入 `agy_webui/data/radar_adapters/<id>.json`（欄位：`id`, `name`, `icon`[Win10安全emoji < U+1FA70], `url`, `category`, `enabled: true`, `tastePrompt`, `listJs`, `detailJs`[可留空用通用正文擷取], `minScore`, `minComments`, `maxAgeHours`, `limit`, `waitMs`, `createdBy: \"4N\"`）。",
      "   - `listJs` 須為純同步/非同步 JS 運算式，回傳 `JSON.stringify({ posts: [{ id, title, url, author, score, comments, ts, snippet }] })`。",
      "3. 實測執行 `listJs` 確認能正確抓到貼文，並把抓到的前 3～5 篇標題樣本列出來給我驗收！",
    ].join("\n");
  }

  function renderRadarSourcesBox(st) {
    const box = $id("radarSourcesBox");
    if (!box) return;
    const cfg = st?.config || {};
    const adapters = Array.isArray(st?.adapters) ? st.adapters : [];
    const subs = Array.isArray(cfg.subreddits) ? cfg.subreddits : [];
    const disSubs = new Set((Array.isArray(cfg.disabledSubreddits) ? cfg.disabledSubreddits : []).map((s) => String(s).toLowerCase()));
    const extras = Array.isArray(cfg.extraSources) ? cfg.extraSources : [];
    const tastes = (cfg.sourceTastes && typeof cfg.sourceTastes === "object") ? cfg.sourceTastes : {};
    const bm = st?.browserMode || {};
    const cdpOn = bm.cdpAlive === true;
    const totalSrc = extras.length + subs.length + adapters.length;

    const tabBtn = (id, label) => {
      const active = _sourcesTab === id;
      const stStyle = active
        ? "background:rgba(59,130,246,0.22);border-color:rgba(96,165,250,0.6);color:#e0f2fe;font-weight:600"
        : "background:rgba(30,41,59,0.55);border-color:rgba(148,163,184,0.22);color:#94a3b8";
      return `<button type="button" class="radar-mini-btn" data-src-tab="${id}" style="padding:4px 10px;font-size:11.5px;border-radius:7px;${stStyle}">${label}</button>`;
    };

    const parts = [];
    parts.push(
      `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid rgba(148,163,184,0.16)">`
      + tabBtn("sources", `📡 來源清單 (${totalSrc})`)
      + tabBtn("profile", "🧠 篩選畫像")
      + tabBtn("browser", cdpOn ? "🌐 掃描瀏覽器 · 已連線" : "⚙️ 掃描瀏覽器")
      + `<div style="flex:1"></div>`
      + `<button type="button" class="radar-mini-btn" data-src-close="1" title="收起面板" style="padding:2px 7px">✕</button>`
      + `</div>`
    );

    if (_sourcesTab === "sources") {
      parts.push(`<div class="radar-audit-hd">📡 內建社群來源（勾選開關，點「🎨 口味」可設獨立條件）</div>`);
      const gridItems = [];
      for (const ex of extras) {
        if (!ex) continue;
        const on = ex.enabled !== false;
        const tKey = ex.label || ex.type || "";
        gridItems.push(
          `<div style="display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:7px;background:rgba(30,41,59,0.55);border:1px solid rgba(148,163,184,0.16)">`
          + `<label style="display:inline-flex;flex-direction:row;align-items:center;gap:6px;cursor:pointer;min-width:0;flex:1;width:auto;margin:0;font-size:12px;color:#e2e8f0"><input type="checkbox" style="display:inline-block;width:14px;height:14px;min-width:14px;margin:0;flex:0 0 auto" data-src-extra-chk="${escapeHtml(ex.id)}" ${on ? "checked" : ""} /> <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(ex.label || ex.type)}</span></label>`
          + (tastes[tKey] ? `<span class="ra-src" title="${escapeHtml(tastes[tKey])}" style="flex:0 0 auto">獨立</span>` : "")
          + `<button type="button" class="radar-mini-btn" data-src-taste-edit="${escapeHtml(tKey)}" title="設定獨立口味" style="padding:2px 6px;flex:0 0 auto">🎨</button>`
          + `<button type="button" class="radar-mini-btn" data-src-extra-del="${escapeHtml(ex.id)}" title="移除此來源" style="padding:2px 6px;flex:0 0 auto">✕</button>`
          + `</div>`
        );
      }
      for (const sub of subs) {
        const on = !disSubs.has(String(sub).toLowerCase());
        const tKey = `r/${sub}`;
        gridItems.push(
          `<div style="display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:7px;background:rgba(30,41,59,0.55);border:1px solid rgba(148,163,184,0.16)">`
          + `<label style="display:inline-flex;flex-direction:row;align-items:center;gap:6px;cursor:pointer;min-width:0;flex:1;width:auto;margin:0;font-size:12px;color:#e2e8f0"><input type="checkbox" style="display:inline-block;width:14px;height:14px;min-width:14px;margin:0;flex:0 0 auto" data-src-sub-chk="${escapeHtml(sub)}" ${on ? "checked" : ""} /> <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">r/${escapeHtml(sub)}</span></label>`
          + (tastes[tKey] ? `<span class="ra-src" title="${escapeHtml(tastes[tKey])}" style="flex:0 0 auto">獨立</span>` : "")
          + `<button type="button" class="radar-mini-btn" data-src-taste-edit="${escapeHtml(tKey)}" title="設定獨立口味" style="padding:2px 6px;flex:0 0 auto">🎨</button>`
          + `<button type="button" class="radar-mini-btn" data-src-sub-del="${escapeHtml(sub)}" title="移除此看板" style="padding:2px 6px;flex:0 0 auto">✕</button>`
          + `</div>`
        );
      }
      parts.push(`<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:6px">${gridItems.join("")}</div>`);
      parts.push(
        `<div style="display:flex;gap:6px;margin-top:2px">`
        + `<input id="radarNewSubInput" type="text" placeholder="快速新增 Reddit 看板（例：gachagaming、hardware）" style="flex:1;padding:5px 9px;font-size:12px" />`
        + `<button id="radarAddSubBtn" type="button" class="radar-mini-btn" style="padding:4px 10px">➕ 加看板</button>`
        + `</div>`
      );

      parts.push(`<div class="radar-audit-hd" style="color:#d8b4fe;margin-top:4px">🧩 自訂網站外掛（${adapters.length} 個 · 免重啟生效）</div>`);
      if (!adapters.length) {
        parts.push(`<div class="radar-mission-empty" style="padding:4px 2px">尚未安裝自訂網站外掛 — 可點上方「🤖 派 AI 適配」新增任意網站。</div>`);
      } else {
        for (const a of adapters) {
          const on = a.enabled !== false;
          const h = a.health || {};
          const hTxt = h.ok === false
            ? `<span class="ra-tag is-drop">⚠️ 異常：${escapeHtml(h.error || "擷取失敗")}</span>`
            : (h.at ? `<span class="ra-tag is-ok">✅ 上次 ${Number(h.count || 0)} 篇</span>` : `<span class="ra-tag">待巡邏</span>`);
          parts.push(
            `<div style="display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:7px;background:rgba(30,41,59,0.55);border:1px solid rgba(167,139,250,0.22)">`
            + `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">`
            + `  <label style="display:inline-flex;flex-direction:row;align-items:center;gap:6px;cursor:pointer;font-weight:600;width:auto;margin:0;font-size:12px"><input type="checkbox" style="display:inline-block;width:14px;height:14px;min-width:14px;margin:0;flex:0 0 auto" data-adp-chk="${escapeHtml(a.id)}" ${on ? "checked" : ""} /> <span>${escapeHtml(a.icon || "🧩")} ${escapeHtml(a.name)}</span></label>`
            + `  <span class="ra-src">${escapeHtml(a.category || "自訂")}</span>`
            + `  ${hTxt}`
            + `  <div style="flex:1"></div>`
            + `  <button type="button" class="radar-mini-btn" data-adp-repair="${escapeHtml(a.id)}">🔧 4N 修復</button>`
            + `  <button type="button" class="radar-mini-btn" data-adp-del="${escapeHtml(a.id)}">✕</button>`
            + `</div>`
            + `<div class="ra-why" style="word-break:break-all">${escapeHtml(a.url || "")}</div>`
            + (a.tastePrompt ? `<div class="ra-why" style="color:#cbd5e1">口味：${escapeHtml(a.tastePrompt)}</div>` : "")
            + `</div>`
          );
        }
      }
    } else if (_sourcesTab === "profile") {
      parts.push(`<div class="radar-audit-hd">🧠 全域預設篩選畫像（未設獨立口味的來源將套用此標準）</div>`);
      parts.push(
        `<textarea id="radarMasterProfileInput" rows="6" style="width:100%;font-size:12px;line-height:1.55;padding:8px 10px;resize:vertical">${escapeHtml(cfg.masterProfile || "")}</textarea>`
        + `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px">`
        + `<span class="ra-why">說明：可自由填寫你關心的技術、遊戲或屏蔽主題，留白則由 AI 以一般標準篩選。</span>`
        + `<button id="radarSaveProfileBtn" type="button" class="primary" style="padding:4px 12px;font-size:12px;flex:0 0 auto">💾 儲存全域畫像</button>`
        + `</div>`
      );
    } else if (_sourcesTab === "browser") {
      const modePref = String(cfg.scanModePref || "auto").toLowerCase();
      const modeBtn = (val, label, tip) => {
        const active = modePref === val;
        const stStyle = active
          ? "background:rgba(16,185,129,0.2);border-color:rgba(52,211,153,0.6);color:#a7f3d0;font-weight:600"
          : "background:rgba(30,41,59,0.55);border-color:rgba(148,163,184,0.22);color:#94a3b8";
        return `<button type="button" class="radar-mini-btn" data-scan-mode-pref="${val}" title="${tip}" style="padding:4px 10px;font-size:11.5px;border-radius:7px;${stStyle}">${label}</button>`;
      };
      parts.push(`<div id="radarBrowserAdvSection" class="radar-audit-hd">⚙️ 掃描模式選擇（隨時可手動切換）</div>`);
      parts.push(
        `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">`
        + modeBtn("auto", "✨ 自動切換（推薦）", "有開專屬瀏覽器時自動深度掃描，沒開時自動退回公開免設定模式")
        + modeBtn("public_http", "🌍 只用公開免設定", "強制只走公開接口，不呼叫瀏覽器")
        + modeBtn("browser_cdp", "🌐 瀏覽器深度模式", "使用專屬獨立瀏覽器掃描全站與需登入論壇")
        + `</div>`
      );

      if (_browserWizard.step === "confirm") {
        parts.push(
          `<div style="padding:10px 12px;border-radius:8px;background:rgba(30,58,138,0.18);border:1px solid rgba(96,165,250,0.45);display:flex;flex-direction:column;gap:8px">`
          + `<div style="font-weight:600;color:#93c5fd;font-size:12.5px">開啟前確認（確認後才會檢查本機瀏覽器）</div>`
          + `<div class="ra-why" style="color:#e2e8f0;line-height:1.65">`
          + `• 會檢查電腦已安裝的 <b>Chrome / Brave / Edge</b>，<b>不需要額外下載任何程式</b>。<br>`
          + `• 會用<b>全新獨立的瀏覽器設定檔</b>開啟新視窗（像全新剛裝好一樣），<b>預設看不到你原本的分頁、書籤與登入帳號</b>，也不會干擾你現在正在逛的網頁。<br>`
          + `• 若要掃描需要登入的自訂論壇，在那個獨立視窗裡登入一次即可記住。`
          + `</div>`
          + `<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">`
          + `<button id="radarBrowserCancelBtn" type="button" class="radar-mini-btn" style="padding:4px 10px">取消</button>`
          + `<button id="radarBrowserConfirmDetectBtn" type="button" class="primary" style="padding:4px 12px;font-size:12px">✅ 確認，檢查可用瀏覽器</button>`
          + `</div>`
          + `</div>`
        );
      } else if (_browserWizard.step === "detected" || _browserWizard.step === "launching") {
        const busy = _browserWizard.step === "launching";
        const iconMap = { brave: "🦁", chrome: "🌐", edge: "🧭" };
        const btns = (_browserWizard.browsers || []).map((b) =>
          `<button type="button" class="radar-mini-btn" data-launch-browser="${escapeHtml(b.id)}" ${busy ? "disabled" : ""} style="border-color:rgba(96,165,250,0.5);padding:5px 12px;font-size:12px">${iconMap[b.id] || "🌐"} 用 ${escapeHtml(b.name)} 開啟獨立視窗</button>`
        ).join("");
        parts.push(
          `<div style="padding:10px 12px;border-radius:8px;background:rgba(30,58,138,0.18);border:1px solid rgba(96,165,250,0.45);display:flex;flex-direction:column;gap:8px">`
          + `<div style="font-size:12.5px;color:#e2e8f0">${busy ? "⏳ 正在以獨立空白設定檔開啟瀏覽器，請稍候…" : (btns ? "請選擇要以「全新獨立設定檔」開啟的瀏覽器（不影響原本視窗）：" : "未在常見安裝路徑找到 Chrome / Brave / Edge，維持「公開免設定模式」即可正常使用。")}</div>`
          + (btns ? `<div style="display:flex;gap:8px;flex-wrap:wrap">${btns}</div>` : "")
          + (_browserWizard.msg ? `<div class="ra-why" style="color:#6ee7b7">${escapeHtml(_browserWizard.msg)}</div>` : "")
          + (_browserWizard.err ? `<div class="ra-why" style="color:#fca5a5">${escapeHtml(_browserWizard.err)}</div>` : "")
          + `<div style="display:flex;justify-content:flex-end"><button id="radarBrowserCancelBtn" type="button" class="radar-mini-btn" style="padding:4px 10px">返回</button></div>`
          + `</div>`
        );
      } else if (cdpOn) {
        parts.push(
          `<div style="padding:10px 12px;border-radius:8px;background:rgba(16,185,129,0.1);border:1px solid rgba(52,211,153,0.35);display:flex;align-items:center;gap:10px;flex-wrap:wrap">`
          + `<div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:3px">`
          + `  <div style="color:#6ee7b7;font-size:12.5px;font-weight:600">✅ 已連上專屬掃描瀏覽器</div>`
          + `  <div class="ra-why" style="color:#cbd5e1;line-height:1.5">${modePref === "public_http" ? "你目前已手動鎖定「只用公開免設定」，不會呼叫此瀏覽器；想恢復全站掃描可切回自動切換或瀏覽器模式。" : "目前可直接掃描全部已啟用來源（包含 Reddit、X、自訂論壇與熱插拔外掛）。"}</div>`
          + `</div>`
          + `<button id="radarBrowserStartBtn" type="button" class="radar-mini-btn" style="padding:4px 10px;flex:0 0 auto">🔄 檢查／重選瀏覽器…</button>`
          + `</div>`
        );
      } else {
        parts.push(
          `<div style="padding:10px 12px;border-radius:8px;background:rgba(30,41,59,0.55);border:1px solid rgba(148,163,184,0.2);display:flex;align-items:center;gap:10px;flex-wrap:wrap">`
          + `<div class="ra-why" style="flex:1;min-width:220px;color:#cbd5e1;line-height:1.55">目前未連線專屬瀏覽器，會以「<b>公開免設定模式</b>」掃描公開來源（如 Hacker News）；若要掃描 Reddit 或需登入的自訂論壇，可點右側開啟獨立瀏覽器。</div>`
          + `<button id="radarBrowserStartBtn" type="button" class="primary" style="padding:5px 12px;font-size:12px;flex:0 0 auto">🌐 開啟專屬瀏覽器…</button>`
          + `</div>`
        );
      }
    }
    box.innerHTML = parts.join("");
  }

  let _lastSchedData = null;
  function renderSchedules(data) {
    _lastSchedData = data;
    const list = $id("schedTaskList");
    if (list) {
      list.innerHTML = "";
      const isFreeTier = (window.AgyTier?.get?.()?.tier || document.body.dataset.planTier) === "free";
      if (isFreeTier) {
        const tip = document.createElement("div");
        tip.style.cssText = "padding:7px 10px; margin-bottom:8px; border-radius:8px; background:rgba(56,189,248,0.09); border:1px solid rgba(56,189,248,0.28); font-size:11.5px; color:#bae6fd; line-height:1.45;";
        tip.textContent = "ℹ️ 目前偵測為免費帳號（單條 Gemini 週額度，僅 4H 可用）。Pro 專屬模型已自動標示鎖定；請留意排程頻率以節省週額度。";
        list.appendChild(tip);
      }
      for (const t of data.tasks || []) {
        const card = document.createElement("div");
        const isGradTask = (t.id === "cat_diary_4a" || t.id === "cat_diary_38f") && !t.enabled;
        card.className = "sched-task" + (isGradTask ? " is-graduated" : "");
        const kindLabel = isGradTask ? "🌸 榮譽畢業 · 已靜音" : t.kind === "news_digest" ? "📰 自主早報" : t.kind === "auto_dream" ? "🌙 自動做夢" : t.kind === "cat_diary" ? "📔 每日工作筆記" : t.kind === "bedtime_chat" ? "🍵 睡前圓桌討論" : t.kind === "ops_audit" ? "🔧 系統巡檢" : "🤖 自訂提示";
        const curModel = t.model || (t.kind === "ops_audit" ? "system:0-token" : t.kind === "bedtime_chat" ? "four-sisters-medium" : "gemini-4-hydrogen-medium");
        const modelList = t.kind === "bedtime_chat"
          ? [["four-sisters-medium", "🔄 多模型輪流 (Medium)"]]
          : t.kind === "ops_audit"
          ? [["system:0-token", "🔧 純本地 Python（0 Token / 0 GPU）"]]
          : [
              ["gemini-4-hydrogen-medium", "💙 Gemini 4 Hydrogen · Med (免費可用)"],
              ["gemini-4-hydrogen-high", "💙 Gemini 4 Hydrogen · High (免費可用)"],
              ["gemini-4-hydrogen", "💙 Gemini 4 Hydrogen (免費可用)"],
              ["local:strata", "🏠 本地模型（0 額度）"],
              ["gemini-4-neon-medium", "💜 Gemini 4 Neon · Med (Pro)"],
              ["gemini-4-neon", "💜 Gemini 4 Neon (Pro)"],
              ["gemini-4-carbon-medium", "💎 Gemini 4 Carbon · Med (Pro)"],
              ["gemini-4-carbon", "💎 Gemini 4 Carbon (Pro)"],
              ["gemini-pro-orchestrator-neon", "🎼 Orchestrator Neon (Pro)"],
              ["gemini-pro-orchestrator", "🎼 Orchestrator Carbon (Pro)"],
            ];
        if (!modelList.some(([v]) => v === curModel)) modelList.unshift([curModel, curModel]);
        const isProOnlyModel = (v) => /neon|carbon|orchestrator|claude|argon|3\.8-flash/i.test(String(v || ""));
        const modelOptsHtml = modelList
          .map(([v, lbl]) => {
            const locked = isFreeTier && isProOnlyModel(v);
            const showLbl = locked && !String(lbl).includes("需 Pro") ? `${lbl}（需 Pro）` : lbl;
            return `<option value="${escapeHtml(v)}" ${curModel === v ? "selected" : ""} ${locked ? "disabled" : ""}>${escapeHtml(showLbl)}</option>`;
          })
          .join("");
        card.innerHTML = `
          <div class="sched-task-head">
            <span class="sched-task-title">${escapeHtml(t.name)}</span>
            <span class="badge">${escapeHtml(kindLabel)}</span>
          </div>
          <div class="row" style="align-items:center; flex-wrap:wrap">
            <label style="display:flex; align-items:center; gap:5px; font-size:12px; color:var(--muted)">
              <input type="checkbox" class="t-en" ${t.enabled ? "checked" : ""} style="width:auto" /> 啟用
            </label>
            <input type="time" class="t-time" value="${escapeHtml(t.time || "08:00")}" style="width:128px; padding:4px 7px; font-size:12.5px" />
            <select class="t-model" style="width:auto; flex:1; min-width:130px; padding:4px 7px; font-size:12px">${modelOptsHtml}</select>
          </div>
          <div class="row" style="align-items:center">
            <button class="t-save" style="padding:4px 9px; font-size:12px">💾 儲存</button>
            <button class="t-run${isGradTask ? "" : " primary"}" style="padding:4px 10px; font-size:12px; flex:1" ${t.running || isGradTask ? "disabled" : ""} title="${isGradTask ? "已榮譽畢業並靜音（如日後設定 AI Studio Key 可重新勾選啟用）" : ""}">${isGradTask ? "🌸 榮譽畢業（已靜音）" : t.running ? "⏳ 執行中" : "▶ 立即跑"}</button>
            <button class="t-del danger" style="padding:4px 7px; font-size:11.5px" title="刪除排程">🗑️</button>
          </div>
          <div class="sched-status">
            上次執行：${escapeHtml(t.lastRunAt || "尚未執行")} ｜ 狀態：${escapeHtml(t.lastStatus || "待命中")}
          </div>
        `;
        card.querySelector(".t-save").onclick = async () => {
          await window.api("/api/schedules/save", {
            ...t,
            enabled: card.querySelector(".t-en").checked,
            time: card.querySelector(".t-time").value || t.time,
            model: card.querySelector(".t-model").value || curModel,
          });
          window.log(`[sched] 已更新排程：${t.name} (${card.querySelector(".t-model").value})`);
          await loadSchedules();
        };
        card.querySelector(".t-run").onclick = async () => {
          await window.api("/api/schedules/run", { id: t.id });
          window.log(`[sched] 已手動觸發：${t.name}`);
          await loadSchedules();
        };
        card.querySelector(".t-del").onclick = async () => {
          if (!confirm(`確定刪除排程「${t.name}」嗎？`)) return;
          await window.api("/api/schedules/delete", { id: t.id });
          await loadSchedules();
        };
        list.appendChild(card);
      }
    }

    const bar = $id("schedReportBar");
    const reports = data.reports || [];
    if (bar) {
      bar.innerHTML = "";
      if (!reports.length) {
        bar.innerHTML = `<span style="font-size:12px; color:var(--muted)">尚未產出任何日報／夢境報告 — 點左邊「▶ 立即跑」試試看！</span>`;
      } else {
        for (const r of reports) {
          const chip = document.createElement("button");
          chip.className = "report-chip" + (r.file === currentReportFile ? " active" : "");
          chip.textContent = `${r.file.startsWith("news_") ? "📰" : r.file.startsWith("dream_") ? "🌙" : r.file.startsWith("bedtime_") ? "🍵" : "📄"} ${r.title.slice(0, 26)}`;
          chip.title = `${r.file} (${r.updatedAt})`;
          chip.onclick = () => openReport(r.file);
          bar.appendChild(chip);
        }
        if (!currentReportFile && reports[0]) openReport(reports[0].file);
      }
    }
  }

  async function openReport(file) {
    currentReportFile = file;
    document.querySelectorAll(".report-chip").forEach((c) => {
      c.classList.toggle("active", (c.title || "").startsWith(file + " "));
    });
    const body = $id("schedReportBody");
    if (!body) return;
    body.innerHTML = `<span style="color:var(--muted)">讀取報告中…</span>`;
    try {
      const res = await window.api(`/api/reports/read?file=${encodeURIComponent(file)}`);
      body.innerHTML = window.renderMarkdown(res.content || "");
    } catch (e) {
      body.innerHTML = `<span style="color:var(--danger)">讀取失敗：${escapeHtml(e.message)}</span>`;
    }
  }


  function bindEvents() {
    // Reddit Radar controls
    $id("radarEnableChk")?.addEventListener("change", async (e) => {
      try {
        const st = await window.api("/api/radar/config", { enabled: Boolean(e.target.checked) });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarFactCheckChk")?.addEventListener("change", async (e) => {
      try {
        const st = await window.api("/api/radar/config", { factCheckEnabled: Boolean(e.target.checked) });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarSubsRow")?.addEventListener("click", async (e) => {
      const openAdv = e.target?.closest?.("[data-open-browser-adv]");
      if (openAdv) {
        _sourcesTab = "browser";
        const box = $id("radarSourcesBox");
        if (box) {
          box.style.display = "flex";
          if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
        }
        return;
      }
      const addLdo = e.target?.closest?.("[data-add-linuxdo]");
      const togEx = e.target?.closest?.("[data-toggle-extra]");
      const togSub = e.target?.closest?.("[data-toggle-sub]");
      const togAdp = e.target?.closest?.("[data-toggle-adapter]");
      if (!addLdo && !togEx && !togSub && !togAdp) return;
      try {
        if (togAdp) {
          const aid = togAdp.getAttribute("data-toggle-adapter");
          const curAdp = (Array.isArray(_lastRadarState?.adapters) ? _lastRadarState.adapters : []).find((a) => a.id === aid);
          const nextEn = curAdp ? curAdp.enabled === false : true;
          const res = await window.api("/api/radar/adapters/toggle", { id: aid, enabled: nextEn });
          if (res?.status) renderRedditRadar(res.status);
          return;
        }
        if (togSub) {
          const sub = togSub.getAttribute("data-toggle-sub");
          const curDis = Array.isArray(_lastRadarState?.config?.disabledSubreddits) ? [..._lastRadarState.config.disabledSubreddits] : [];
          const idx = curDis.findIndex((s) => String(s).toLowerCase() === String(sub).toLowerCase());
          if (idx >= 0) curDis.splice(idx, 1);
          else curDis.push(sub);
          const st = await window.api("/api/radar/config", { disabledSubreddits: curDis });
          renderRedditRadar(st);
          return;
        }
        const extras = Array.isArray(_lastRadarState?.config?.extraSources)
          ? _lastRadarState.config.extraSources.map((x) => ({ ...x }))
          : [];
        if (addLdo) {
          extras.push({
            id: "custom_forum_top",
            type: "forum",
            label: "自訂論壇來源",
            url: "",
            enabled: true,
          });
        } else if (togEx) {
          const id = togEx.getAttribute("data-toggle-extra");
          for (const item of extras) {
            if (item.id === id) item.enabled = item.enabled === false ? true : false;
          }
        }
        const st = await window.api("/api/radar/config", { extraSources: extras });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    function populateAdaptModelSelect() {
      const sel = $id("raModelSel");
      if (!sel) return;
      const prev = sel.value;
      const opts = window.state?.configOptions || [];
      const modelOpt = opts.find((o) => o.type === "select" && /model/i.test(String(o.id || o.name || "")));
      const list = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
      if (list.length > 0) {
        sel.innerHTML = list.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.name || o.label || o.value)}</option>`).join("");
        if (prev && list.some((o) => String(o.value) === prev)) {
          sel.value = prev;
        } else {
          const def =
            list.find((o) => String(o.value || "").toLowerCase() === "gemini-4-neon-medium") ||
            list.find((o) => /neon/i.test(String(o.value || ""))) ||
            list.find((o) => String(o.value || "") === String(modelOpt.currentValue || "")) ||
            list[0];
          if (def) sel.value = String(def.value);
        }
      } else {
        sel.innerHTML = `<option value="">使用目前對話模型</option>`;
      }
    }
    $id("radarAdaptToggle")?.addEventListener("click", () => {
      const f = $id("radarAdaptForm");
      if (!f) return;
      const show = f.style.display === "none";
      f.style.display = show ? "flex" : "none";
      if (show) {
        populateAdaptModelSelect();
        $id("raUrl")?.focus();
      }
    });
    $id("raCancelBtn")?.addEventListener("click", () => {
      const f = $id("radarAdaptForm");
      if (f) f.style.display = "none";
    });
    $id("raDispatchBtn")?.addEventListener("click", async () => {
      const url = ($id("raUrl")?.value || "").trim();
      if (!url || !/^https?:\/\//i.test(url)) return alert("請貼上以 http:// 或 https:// 開頭的目標網址或作者主頁！");
      const name = ($id("raName")?.value || "").trim();
      const category = ($id("raCategory")?.value || "").trim();
      const taste = ($id("raTaste")?.value || "").trim();
      const chosenModel = ($id("raModelSel")?.value || "").trim();
      const prompt = build4NAdaptPrompt({ url, name, category, taste });
      const f = $id("radarAdaptForm");
      if (f) f.style.display = "none";
      if ($id("raUrl")) $id("raUrl").value = "";
      if ($id("raName")) $id("raName").value = "";
      if ($id("raCategory")) $id("raCategory").value = "";
      if ($id("raTaste")) $id("raTaste").value = "";
      try {
        if (typeof window.dispatchTaskTo4N === "function") {
          await window.dispatchTaskTo4N(prompt, chosenModel);
        } else {
          alert("找不到 dispatchTaskTo4N，請先按 F5 重新整理頁面。");
        }
      } catch (err) {
        window.log("[radar-adapt] " + err.message);
      }
    });
    $id("radarSourcesToggle")?.addEventListener("click", () => {
      const box = $id("radarSourcesBox");
      if (!box) return;
      const show = box.style.display === "none";
      box.style.display = show ? "flex" : "none";
      if (show && _lastRadarState) renderRadarSourcesBox(_lastRadarState);
    });
    $id("radarSourcesBox")?.addEventListener("change", async (e) => {
      try {
        const adpChk = e.target?.closest?.("[data-adp-chk]");
        if (adpChk) {
          const aid = adpChk.getAttribute("data-adp-chk");
          const res = await window.api("/api/radar/adapters/toggle", { id: aid, enabled: Boolean(adpChk.checked) });
          if (res?.status) renderRedditRadar(res.status);
          return;
        }
        const exChk = e.target?.closest?.("[data-src-extra-chk]");
        if (exChk) {
          const id = exChk.getAttribute("data-src-extra-chk");
          const extras = (Array.isArray(_lastRadarState?.config?.extraSources) ? _lastRadarState.config.extraSources : []).map((x) =>
            x.id === id ? { ...x, enabled: Boolean(exChk.checked) } : x
          );
          const st = await window.api("/api/radar/config", { extraSources: extras });
          renderRedditRadar(st);
          return;
        }
        const subChk = e.target?.closest?.("[data-src-sub-chk]");
        if (subChk) {
          const sub = subChk.getAttribute("data-src-sub-chk");
          let curDis = Array.isArray(_lastRadarState?.config?.disabledSubreddits) ? [..._lastRadarState.config.disabledSubreddits] : [];
          curDis = curDis.filter((s) => String(s).toLowerCase() !== String(sub).toLowerCase());
          if (!subChk.checked) curDis.push(sub);
          const st = await window.api("/api/radar/config", { disabledSubreddits: curDis });
          renderRedditRadar(st);
        }
      } catch (err) {
        window.log("[radar-src] " + err.message);
      }
    });
    $id("radarSourcesBox")?.addEventListener("click", async (e) => {
      try {
        const modePrefBtn = e.target?.closest?.("[data-scan-mode-pref]");
        if (modePrefBtn) {
          const val = modePrefBtn.getAttribute("data-scan-mode-pref") || "auto";
          const st = await window.api("/api/radar/config", { scanModePref: val });
          renderRedditRadar(st);
          return;
        }
        const tabBtn = e.target?.closest?.("[data-src-tab]");
        if (tabBtn) {
          _sourcesTab = tabBtn.getAttribute("data-src-tab") || "sources";
          if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
          return;
        }
        if (e.target?.closest?.("[data-src-close]")) {
          const box = $id("radarSourcesBox");
          if (box) box.style.display = "none";
          return;
        }
        const delAdp = e.target?.closest?.("[data-adp-del]");
        if (delAdp) {
          const aid = delAdp.getAttribute("data-adp-del");
          if (!confirm(`確定要移除熱插拔適配器「${aid}」嗎？`)) return;
          const res = await window.api("/api/radar/adapters/delete", { id: aid });
          if (res?.status) renderRedditRadar(res.status);
          return;
        }
        const repAdp = e.target?.closest?.("[data-adp-repair]");
        if (repAdp) {
          const aid = repAdp.getAttribute("data-adp-repair");
          const a = (Array.isArray(_lastRadarState?.adapters) ? _lastRadarState.adapters : []).find((x) => x.id === aid);
          if (!a) return;
          const prompt = build4NAdaptPrompt({
            url: a.url,
            name: a.name,
            category: a.category,
            taste: a.tastePrompt,
            repairId: a.id,
          });
          if (typeof window.dispatchTaskTo4N === "function") await window.dispatchTaskTo4N(prompt);
          return;
        }
        const delEx = e.target?.closest?.("[data-src-extra-del]");
        if (delEx) {
          const id = delEx.getAttribute("data-src-extra-del");
          if (!confirm("確定要移除此內建社群來源嗎？")) return;
          const extras = (Array.isArray(_lastRadarState?.config?.extraSources) ? _lastRadarState.config.extraSources : []).filter((x) => x.id !== id);
          const st = await window.api("/api/radar/config", { extraSources: extras });
          renderRedditRadar(st);
          return;
        }
        const delSub = e.target?.closest?.("[data-src-sub-del]");
        if (delSub) {
          const sub = delSub.getAttribute("data-src-sub-del");
          if (!confirm(`確定要移除 r/${sub} 嗎？`)) return;
          const subs = (Array.isArray(_lastRadarState?.config?.subreddits) ? _lastRadarState.config.subreddits : []).filter(
            (s) => String(s).toLowerCase() !== String(sub).toLowerCase()
          );
          const st = await window.api("/api/radar/config", { subreddits: subs });
          renderRedditRadar(st);
          return;
        }
        const editTaste = e.target?.closest?.("[data-src-taste-edit]");
        if (editTaste) {
          const key = editTaste.getAttribute("data-src-taste-edit");
          const tastes = { ...((_lastRadarState?.config?.sourceTastes && typeof _lastRadarState.config.sourceTastes === "object") ? _lastRadarState.config.sourceTastes : {}) };
          const curVal = tastes[key] || "";
          const nextVal = prompt(`設定「${key}」的獨立篩選口味（留空則恢復套用全域預設畫像）：`, curVal);
          if (nextVal === null) return;
          if (nextVal.trim()) tastes[key] = nextVal.trim();
          else delete tastes[key];
          const st = await window.api("/api/radar/config", { sourceTastes: tastes });
          renderRedditRadar(st);
          return;
        }
        if (e.target?.closest?.("#radarAddSubBtn")) {
          const raw = ($id("radarNewSubInput")?.value || "").trim().replace(/^r\//i, "").replace(/[^A-Za-z0-9_]/g, "");
          if (!raw) return alert("請輸入合法的 Reddit 看板名稱（英文/數字/底線）！");
          const subs = Array.isArray(_lastRadarState?.config?.subreddits) ? [..._lastRadarState.config.subreddits] : [];
          if (!subs.some((s) => String(s).toLowerCase() === raw.toLowerCase())) subs.push(raw);
          const st = await window.api("/api/radar/config", { subreddits: subs });
          renderRedditRadar(st);
          return;
        }
        if (e.target?.closest?.("#radarSaveProfileBtn")) {
          const mp = ($id("radarMasterProfileInput")?.value || "").trim();
          if (!mp) return alert("全域畫像不可為空白！");
          const st = await window.api("/api/radar/config", { masterProfile: mp });
          renderRedditRadar(st);
          window.log("[radar] 已更新全域預設興趣畫像");
          return;
        }
        if (e.target?.closest?.("#radarBrowserStartBtn")) {
          _browserWizard.step = "confirm";
          _browserWizard.msg = "";
          _browserWizard.err = "";
          if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
          return;
        }
        if (e.target?.closest?.("#radarBrowserCancelBtn")) {
          _browserWizard.step = "idle";
          _browserWizard.msg = "";
          _browserWizard.err = "";
          if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
          return;
        }
        if (e.target?.closest?.("#radarBrowserConfirmDetectBtn")) {
          const btn = e.target.closest("#radarBrowserConfirmDetectBtn");
          btn.disabled = true;
          btn.textContent = "⏳ 檢查中…";
          const res = await window.api("/api/radar/browser/detect", { confirmed: true });
          _browserWizard.browsers = Array.isArray(res?.browsers) ? res.browsers : [];
          _browserWizard.step = "detected";
          _browserWizard.msg = "";
          _browserWizard.err = res?.ok === false ? (res.error || "檢查失敗") : "";
          if (res?.cdpAlive && _lastRadarState) {
            _lastRadarState.browserMode = { ...(_lastRadarState.browserMode || {}), cdpAlive: true };
            renderRedditRadar(_lastRadarState);
          } else if (_lastRadarState) {
            renderRadarSourcesBox(_lastRadarState);
          }
          return;
        }
        const launchBtn = e.target?.closest?.("[data-launch-browser]");
        if (launchBtn) {
          const bid = launchBtn.getAttribute("data-launch-browser");
          _browserWizard.step = "launching";
          _browserWizard.msg = "";
          _browserWizard.err = "";
          if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
          const res = await window.api("/api/radar/browser/launch", { confirmed: true, browserId: bid });
          if (res?.ok) {
            _browserWizard.step = "idle";
            _browserWizard.msg = res.message || "已開啟專屬掃描瀏覽器";
            if (res.status) renderRedditRadar(res.status);
            else await loadRedditRadar();
          } else {
            _browserWizard.step = "detected";
            _browserWizard.err = res?.error || "開啟失敗";
            if (_lastRadarState) renderRadarSourcesBox(_lastRadarState);
          }
        }
      } catch (err) {
        window.log("[radar-src] " + err.message);
      }
    });
    $id("radarAddMissionToggle")?.addEventListener("click", () => {
      const f = $id("radarMissionForm");
      if (!f) return;
      const show = f.style.display === "none";
      f.style.display = show ? "flex" : "none";
      if (show) $id("rmTitle")?.focus();
    });
    $id("rmCancelBtn")?.addEventListener("click", () => {
      const f = $id("radarMissionForm");
      if (f) f.style.display = "none";
    });
    $id("rmSaveBtn")?.addEventListener("click", async () => {
      const title = ($id("rmTitle")?.value || "").trim();
      if (!title) return alert("請填寫任務主題！");
      const instruction = ($id("rmInstruction")?.value || "").trim();
      const keywords = ($id("rmKeywords")?.value || "").split(/[,，、;\n]+/).map((s) => s.trim()).filter(Boolean);
      const excludeKeywords = ($id("rmExcludes")?.value || "").split(/[,，、;\n]+/).map((s) => s.trim()).filter(Boolean);
      const priority = $id("rmHighPrio")?.checked ? "high" : "normal";
      const expiresAt = ($id("rmExpires")?.value || "").trim();
      const cur = Array.isArray(_lastRadarState?.config?.missions) ? _lastRadarState.config.missions.map((x) => ({ ...x })) : [];
      cur.unshift({
        id: `m_${Date.now()}`,
        title,
        instruction,
        keywords,
        excludeKeywords,
        priority,
        expiresAt,
        enabled: true,
      });
      try {
        const st = await window.api("/api/radar/config", { missions: cur });
        renderRedditRadar(st);
        if ($id("rmTitle")) $id("rmTitle").value = "";
        if ($id("rmInstruction")) $id("rmInstruction").value = "";
        if ($id("rmKeywords")) $id("rmKeywords").value = "";
        if ($id("rmExcludes")) $id("rmExcludes").value = "";
        if ($id("rmExpires")) $id("rmExpires").value = "";
        const f = $id("radarMissionForm");
        if (f) f.style.display = "none";
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarMissionsList")?.addEventListener("click", async (e) => {
      const delBtn = e.target?.closest?.(".rm-del-btn");
      if (!delBtn) return;
      const card = delBtn.closest(".radar-mission-card");
      const mid = card?.getAttribute("data-mid");
      if (!mid) return;
      const cur = (Array.isArray(_lastRadarState?.config?.missions) ? _lastRadarState.config.missions : []).filter((m) => m.id !== mid);
      try {
        const st = await window.api("/api/radar/config", { missions: cur });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarMissionsList")?.addEventListener("change", async (e) => {
      const chk = e.target?.closest?.(".rm-en-chk");
      if (!chk) return;
      const card = chk.closest(".radar-mission-card");
      const mid = card?.getAttribute("data-mid");
      if (!mid) return;
      const cur = (Array.isArray(_lastRadarState?.config?.missions) ? _lastRadarState.config.missions : []).map((m) =>
        m.id === mid ? { ...m, enabled: Boolean(chk.checked) } : m
      );
      try {
        const st = await window.api("/api/radar/config", { missions: cur });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarAuditToggle")?.addEventListener("click", () => {
      const box = $id("radarAuditBox");
      if (!box) return;
      const show = box.style.display === "none";
      box.style.display = show ? "flex" : "none";
      if (show && _lastRadarState) renderRadarAuditBox(_lastRadarState);
    });
    $id("radarIntervalSel")?.addEventListener("change", async (e) => {
      try {
        const st = await window.api("/api/radar/config", { intervalMin: Number(e.target.value) || 20 });
        renderRedditRadar(st);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarScanBtn")?.addEventListener("click", async () => {
      try {
        const res = await window.api("/api/radar/scan", { dryRun: false });
        if (res?.status) renderRedditRadar(res.status);
      } catch (err) {
        window.log("[radar] " + err.message);
      }
    });
    $id("radarOpenDmBtn")?.addEventListener("click", () => {
      window.ChatroomsUI?.openRoom?.("dm_strata");
    });
    $id("radarRecentList")?.addEventListener("click", async (e) => {
      const btn = e.target?.closest?.(".radar-force-btn");
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = "⏳ 整理中…";
      try {
        const res = await window.api("/api/radar/scan", { dryRun: false, drainOnly: true, forceBlackout: true });
        if (res?.status) renderRedditRadar(res.status);
      } catch (err) {
        window.log("[radar] " + err.message);
        btn.disabled = false;
        btn.textContent = "⚡ 強制整理";
      }
    });

    // Add custom schedule
    $id("addSchedBtn")?.addEventListener("click", async () => {
      const name = ($id("newSchedName").value || "").trim();
      const timeVal = ($id("newSchedTime").value || "08:00").trim();
      const kind = $id("newSchedKind").value;
      const model = $id("newSchedModel")?.value || (kind === "auto_dream" ? "gemini-4-neon" : "gemini-4-hydrogen");
      const prompt = ($id("newSchedPrompt").value || "").trim();
      if (!name) return alert("請輸入排程名稱");
      try {
        await window.api("/api/schedules/save", { name, time: timeVal, kind, model, prompt, enabled: true });
        $id("newSchedName").value = "";
        $id("newSchedPrompt").value = "";
        await loadSchedules();
      } catch (e) {
        alert("新增失敗：" + e.message);
      }
    });

    // Copy Windows schtasks command helper (portable, uses current workspace cwd)
    $id("copySchtasksBtn")?.addEventListener("click", () => {
      const wsRoot = String(window.state?.cwd || "").replace(/[\\/]+$/, "") || "<YOUR_WORKSPACE_DIR>";
      const cmd = `schtasks /Create /SC DAILY /ST 08:00 /TN "AGY_DailyNews_0800" /TR "python \\"${wsRoot}\\agy_webui\\run_job.py\\" daily_news_0800" /F`;
      navigator.clipboard.writeText(cmd).then(() => {
        window.log("[sched] 已複製 Windows 每日早 8 工作排程指令（可在 PowerShell 貼上註冊）");
        const btn = $id("copySchtasksBtn");
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已複製 schtasks 指令";
          setTimeout(() => { btn.textContent = orig; }, 1600);
        }
      });
    });

  }

  function handleSse(msg, currentView) {
    if (!msg) return false;
    if (msg.type === "schedule_update") {
      if (currentView === "schedules") renderSchedules(msg.payload);
      return true;
    }
    if (msg.type === "reddit_radar_update") {
      renderRedditRadar(msg.payload);
      return true;
    }
    if (msg.type === "report_ready") {
      const f = msg.payload?.file;
      window.log(`[report] 新報告已就緒：${msg.payload?.name || f}`);
      if (currentView === "schedules" && f) {
        openReport(f);
      } else {
        $id("schedTabDot")?.classList.add("show");
      }
      return true;
    }
    return false;
  }

  window.addEventListener("agy:tier-change", () => {
    if (_lastSchedData) renderSchedules(_lastSchedData);
  });

  window.RadarSchedulerPanel = {
    loadSchedules,
    loadRedditRadar,
    renderRedditRadar,
    renderSchedules,
    openReport,
    bindEvents,
    handleSse,
  };
})();
