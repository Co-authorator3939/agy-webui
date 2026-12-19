/* ============================================================================
 * AGY WebUI — Discord Bot Bridge Settings & Interactive Console Module
 * Extracted from static/ui_settings.js for clean modular maintenance
 * ============================================================================ */
(function () {
  const $id = (id) => document.getElementById(id);

  function escapeHtmlSafe(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(raw) {
    const s = String(raw || "").trim();
    return /^https?:\/\//i.test(s) ? s : "";
  }

  let cachedDiscordConfig = null;
  let cachedDiscordOptions = { personas: [], sessions: [], externalPacks: [], personasDir: "" };
  let dcConsoleState = {
    open: false,
    selectedChannelId: "",
    composerTab: "speak", // speak | director
    replyToId: "",
    replyToLabel: "",
    editingMsgId: "",
    snapshot: null,
    refreshTimer: null,
    reqSeq: 0,
    dirtyDrafts: {},
    listenPanelOpen: false,
    policyPanelOpen: false,
    pendingAttachment: null, // { filename, mimeType, dataBase64, size }
    lastChSig: "",
  };


  function formatThresholdLabel(val) {
    const n = Number(val) || 55;
    if (n <= 35) return `${n} 分（活潑愛聊）`;
    if (n <= 50) return `${n} 分（略偏活潑）`;
    if (n <= 62) return `${n} 分（適中平衡）`;
    if (n <= 75) return `${n} 分（偏冷靜）`;
    return `${n} 分（極度克制）`;
  }

  function syncDiscordListenPanel(gateMode, listenPolicy) {
    const panel = $id("uisDcListenPanel");
    if (panel) {
      panel.style.display = (gateMode === "trusted_listen" || gateMode === "all") ? "" : "none";
    }
    const tw = $id("uisDcThresholdWrap");
    if (tw) {
      tw.style.opacity = listenPolicy === "always" ? "0.45" : "1";
    }
  }


  function syncDiscordEngineFields(engine) {
    const pWrap = $id("uisDcPersonaWrap");
    const gWrap = $id("uisDcGeminiCatWrap");
    const aWrap = $id("uisDcAcpSessWrap");
    const aHint = $id("uisDcAcpSessHint");
    if (pWrap) pWrap.style.display = engine === "local" ? "" : "none";
    if (gWrap) gWrap.style.display = engine === "gemini" ? "" : "none";
    if (aWrap) aWrap.style.display = engine === "acp" ? "" : "none";
    if (aHint) aHint.style.display = engine === "acp" ? "" : "none";
  }

  function renderDiscordOptions(opts, cfg) {
    if (opts && typeof opts === "object") cachedDiscordOptions = opts;
    const pSel = $id("uisDcPersonaSel");
    if (pSel && Array.isArray(cachedDiscordOptions.personas) && cachedDiscordOptions.personas.length) {
      const cur = cfg ? String(cfg.personaId ?? "") : pSel.value;
      pSel.innerHTML = cachedDiscordOptions.personas
        .map((p) => `<option value="${escapeHtmlSafe(p.id)}">${escapeHtmlSafe(p.name)}</option>`)
        .join("");
      pSel.value = cur;
    }
    const aSel = $id("uisDcAcpSessSel");
    if (aSel && Array.isArray(cachedDiscordOptions.sessions)) {
      const cur = cfg ? String(cfg.acpSessionId ?? "") : aSel.value;
      const localItems = [];
      const pinnedItems = [];
      const cloudItems = [];
      for (const s of cachedDiscordOptions.sessions) {
        if (!s || !s.id) continue;
        const kind = s.kind || (String(s.id).startsWith("local_") ? "local" : "cloud");
        const opt = `<option value="${escapeHtmlSafe(s.id)}">${escapeHtmlSafe(s.title)} (${escapeHtmlSafe(String(s.id).slice(0, 8))})</option>`;
        if (kind === "local") localItems.push(opt);
        else if (kind === "pinned") pinnedItems.push(opt);
        else cloudItems.push(opt);
      }
      const parts = [`<option value="">請選擇要綁定的本地或雲端對話…</option>`];
      if (localItems.length) parts.push(`<optgroup label="🏠 本地模型 (0額度)">${localItems.join("")}</optgroup>`);
      if (pinnedItems.length) parts.push(`<optgroup label="📌 置頂對話">${pinnedItems.join("")}</optgroup>`);
      if (cloudItems.length) parts.push(`<optgroup label="💬 近期雲端對話">${cloudItems.join("")}</optgroup>`);
      aSel.innerHTML = parts.join("");
      if (cur) aSel.value = cur;
    }
  }

  function renderDiscordCard(cfg) {
    if (!cfg) return;
    cachedDiscordConfig = cfg;
    const rt = cfg.runtime || {};
    const hasTok = Boolean(cfg.hasToken);
    const enabled = Boolean(cfg.enabled);
    const status = String(rt.status || "stopped");

    const badge = $id("uisDcStatus");
    if (badge) {
      let lbl = "尚未設定";
      let cls = "is-idle";
      if (status === "ready") {
        const bname = rt.botUser?.globalName || rt.botUser?.username || "Bot";
        lbl = `✓ 已連線 · ${bname}`;
        cls = "is-ok";
      } else if (status === "connecting" || status === "reconnecting") {
        lbl = status === "reconnecting" ? "↻ 重連中…" : "連線中…";
        cls = "is-warn";
      } else if (status === "fatal") {
        lbl = "✕ 連線異常";
        cls = "is-err";
      } else if (hasTok) {
        lbl = enabled ? "待命中" : "已存 Token（停用）";
        cls = "is-idle";
      }
      badge.textContent = lbl;
      badge.className = "uis-gapi-badge " + cls;
    }

    const tog = $id("uisDcEnableToggle");
    if (tog) tog.checked = enabled && hasTok;

    const tokInp = $id("uisDcTokenInput");
    if (tokInp && document.activeElement !== tokInp) {
      tokInp.value = "";
      tokInp.placeholder = hasTok
        ? `已儲存 Token：${cfg.tokenMasked || "••••••••"}（如需更換再貼新 Token）`
        : "貼上 Discord Bot Token 後按儲存即可連線…";
    }
    const clearBtn = $id("uisDcClearBtn");
    if (clearBtn) clearBtn.style.display = hasTok ? "" : "none";
    const reconBtn = $id("uisDcReconnectBtn");
    if (reconBtn) reconBtn.style.display = hasTok && (enabled || status === "fatal") ? "" : "none";

    const msgEl = $id("uisDcStatusMsg");
    if (msgEl) {
      if (status === "fatal" && rt.lastError) {
        msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ ${escapeHtmlSafe(rt.lastError)}</span>`;
      } else if (status === "ready") {
        const gcnt = Number(rt.guildCount || 0);
        const owners = Array.isArray(cfg.ownerUserIds) ? cfg.ownerUserIds : (Array.isArray(cfg.allowedUserIds) ? cfg.allowedUserIds : []);
        const allowCnt = owners.length;
        const wlCnt = Array.isArray(cfg.listenAllowlist) ? cfg.listenAllowlist.filter((x) => x && x.enabled && !x.blocked).length : 0;
        const isCloudAcp = cfg.engine === "acp" && !String(cfg.acpSessionId || "").startsWith("local_");
        const warnNoAllow =
          (cfg.accessMode === "allowlist_only" || isCloudAcp) && allowCnt === 0
            ? ` · <span style="color:#fcd34d">尚未填寫所有者 ID，目前將攔截所有訊息</span>`
            : "";
        const wlTxt = wlCnt > 0 ? ` · 互動白名單 ${wlCnt} 人` : "";
        msgEl.innerHTML = `<span style="color:#6ee7b7">✓ Discord 服務連線正常</span> · 已加入 ${gcnt} 個伺服器 · 所有者 ${allowCnt} 人${wlTxt}${warnNoAllow}`;
      } else if (rt.lastError && (status === "reconnecting" || status === "connecting")) {
        msgEl.innerHTML = `<span style="color:#fcd34d">⏳ ${escapeHtmlSafe(rt.lastError)}</span>`;
      } else if (cfg.lastTest && cfg.lastTest.ok) {
        const lt = cfg.lastTest;
        const rem = typeof lt.remainingSessions === "number" ? ` · 今日剩餘連線額度 ${lt.remainingSessions}/${lt.totalSessions || 1000}` : "";
        msgEl.innerHTML = `<span style="color:#6ee7b7">✓ 驗證通過（${escapeHtmlSafe(lt.testedAt || "")}）</span>· Bot：<strong>${escapeHtmlSafe(lt.botName || lt.botUsername || "")}</strong>${escapeHtmlSafe(rem)}`;
      } else if (cfg.lastTest && cfg.lastTest.error) {
        msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ 驗證失敗：${escapeHtmlSafe(cfg.lastTest.error)}</span>`;
      } else if (hasTok) {
        msgEl.textContent = "已安全儲存本機 Token！點「🧪 測試」確認憑證，或開啟右上角開關立即連線至 Discord。";
      } else {
        msgEl.textContent = "貼上 Discord Bot Token 並開啟右上開關，即可讓本機 AI 安全駐守 Discord（自動對外連線，無需設定路由器）。";
      }
    }

    const engSel = $id("uisDcEngineSel");
    if (engSel && document.activeElement !== engSel) engSel.value = cfg.engine || "local";
    syncDiscordEngineFields(cfg.engine || "local");
    renderDiscordOptions(null, cfg);

    const gcatSel = $id("uisDcGeminiCatSel");
    if (gcatSel && document.activeElement !== gcatSel) gcatSel.value = cfg.geminiCatId || "38f";

    const gateSel = $id("uisDcGateSel");
    if (gateSel && document.activeElement !== gateSel) gateSel.value = cfg.gateMode || "mention";

    const lpSel = $id("uisDcListenPolicySel");
    if (lpSel && document.activeElement !== lpSel) lpSel.value = cfg.listenPolicy || "context";
    const thrRng = $id("uisDcListenThresholdRange");
    const thrVal = $id("uisDcListenThresholdVal");
    const thrNum = Number(cfg.listenThreshold ?? 55);
    if (thrRng && document.activeElement !== thrRng) thrRng.value = String(thrNum);
    if (thrVal) thrVal.textContent = formatThresholdLabel(thrNum);
    const wakeInp = $id("uisDcWakeWordsInp");
    if (wakeInp && document.activeElement !== wakeInp) {
      wakeInp.value = Array.isArray(cfg.wakeWords) ? cfg.wakeWords.join(", ") : "";
    }
    const skipChk = $id("uisDcAllowSkipChk");
    if (skipChk && document.activeElement !== skipChk) {
      skipChk.checked = cfg.allowModelSkip !== false;
    }
    syncDiscordListenPanel(cfg.gateMode || "mention", cfg.listenPolicy || "context");

    const accSel = $id("uisDcAccessSel");
    if (accSel && document.activeElement !== accSel) {
      if (cfg.accessMode === "graded") accSel.value = "graded_dm";
      else if (cfg.dmPolicy === "off") accSel.value = "allowlist_nodm";
      else accSel.value = "allowlist_dm";
    }
    const rmSel = $id("uisDcReplyModeSel");
    if (rmSel && document.activeElement !== rmSel) rmSel.value = cfg.replyMode || "auto";
    const wsSel = $id("uisDcWebSearchSel");
    if (wsSel && document.activeElement !== wsSel) wsSel.value = cfg.webSearchMode || "auto";

    const extInp = $id("uisDcExtPersonaInp");
    if (extInp && document.activeElement !== extInp) {
      extInp.value = String(cfg.externalPersonaDir || "");
    }
    const consoleBtn = $id("uisDcOpenConsoleBtn");
    if (consoleBtn) {
      const dc = Number(rt.pendingDraftCount || 0);
      consoleBtn.textContent = dc > 0 ? `🎛️ 控制台 (${dc})` : "🎛️ 控制台";
      consoleBtn.classList.toggle("has-drafts", dc > 0);
    }
    syncTopbarDcButton(cfg);

    const usersInp = $id("uisDcAllowedUsers");
    if (usersInp && document.activeElement !== usersInp) {
      const owners = Array.isArray(cfg.ownerUserIds) ? cfg.ownerUserIds : (Array.isArray(cfg.allowedUserIds) ? cfg.allowedUserIds : []);
      usersInp.value = owners.join(", ");
    }
    const chInp = $id("uisDcAllowedChannels");
    if (chInp && document.activeElement !== chInp) {
      chInp.value = Array.isArray(cfg.allowedChannelIds) ? cfg.allowedChannelIds.join(", ") : "";
    }
    const custInp = $id("uisDcCustomPrompt");
    if (custInp && document.activeElement !== custInp) {
      custInp.value = String(cfg.customSystemPrompt || "");
    }

    const st = rt.stats || {};
    const statsEl = $id("uisDcStatsLine");
    if (statsEl) {
      statsEl.textContent = `今日統計：收訊 ${st.received || 0} · 回覆 ${st.replied || 0} · 靜音 ${st.silenced || 0} · 收回 ${st.recalled || 0} · 查證 ${st.searched || 0}`;
    }

    const evEl = $id("uisDcEventsList");
    if (evEl) {
      const evs = Array.isArray(rt.recentEvents) ? rt.recentEvents : [];
      if (!evs.length) {
        evEl.innerHTML = `<div class="uis-cli-sub" style="opacity:0.75">尚無 Discord 訊息紀錄。</div>`;
      } else {
        const kLabel = {
          in: "收訊",
          out: "回覆",
          blocked: "攔截",
          error: "錯誤",
          cmd: "指令",
          recall: "收回",
          edit: "編輯",
          manual: "代言",
          director: "悄悄話",
          draft: "草稿",
          silent: "靜音",
          tool: "工具",
          allowlist: "白名單",
        };
        evEl.innerHTML = evs
          .map(
            (e) => `<div class="uis-dc-ev-row kind-${escapeHtmlSafe(e.kind || "in")}">`
              + `<span class="ev-t">${escapeHtmlSafe(e.at || "")}</span>`
              + `<span class="ev-k">[${escapeHtmlSafe(kLabel[e.kind] || e.kind || "")}]</span>`
              + `<span class="ev-msg">#${escapeHtmlSafe(e.channel || "")} ${escapeHtmlSafe(e.author || "")}: ${escapeHtmlSafe(e.preview || "")}</span>`
              + `</div>`
          )
          .join("");
      }
    }
  }

  function renderExternalPersonaInfo(info) {
    const el = $id("uisDcExtPersonaInfo");
    if (!el) return;
    if (!info) {
      const pdir = cachedDiscordOptions?.personasDir || "data/discord_personas/";
      el.innerHTML = `外部角色包位置：<code>${escapeHtmlSafe(pdir)}</code>（不隨分享包匯出，專供搬家使用）`;
      return;
    }
    if (!info.ok) {
      el.innerHTML = `<span style="color:#fca5a5">⚠️ ${escapeHtmlSafe(info.error || "無法讀取外部角色資料夾")}</span>`;
      return;
    }
    const coreTxt = (info.coreFiles || []).length ? info.coreFiles.join("、") : "（尚未放入核心 .md 檔）";
    el.innerHTML = `<span style="color:#6ee7b7">✓ 已偵測外部角色：${escapeHtmlSafe(info.emoji || "📦")} ${escapeHtmlSafe(info.name || "")}</span>`
      + ` · 核心檔 ${info.coreFiles?.length || 0} 份 · 日記 ${info.diaryCount || 0} 篇 · 知識庫 ${info.knowledgeCount || 0} 份`
      + `<div style="opacity:0.8; margin-top:2px">載入清單：${escapeHtmlSafe(coreTxt)}</div>`;
  }

  async function fetchDiscordOptionsWithFallback() {
    const opts = await window.api("/api/discord/options").catch(() => null);
    const hasSessions = opts && Array.isArray(opts.sessions) && opts.sessions.length > 0;
    if (hasSessions) return opts;
    // Fallback to /api/sessions/tree if backend hasn't restarted yet or returned empty list
    const tree = await window.api("/api/sessions/tree").catch(() => null);
    if (!tree || typeof tree !== "object") return opts;
    const merged = [];
    const seen = new Set();
    const pushItem = (it, kind) => {
      const sid = String((it && it.sessionId) || "");
      if (!sid || seen.has(sid)) return;
      seen.add(sid);
      merged.push({
        id: sid,
        title: String((it && it.title) || sid.slice(0, 12)).slice(0, 60),
        kind,
        modelLabel: String((it && (it.modelLabel || it.model)) || ""),
      });
    };
    for (const it of tree.localRooms || []) pushItem(it, "local");
    for (const it of tree.pinned || []) pushItem(it, "pinned");
    for (const grp of tree.groups || []) {
      for (const it of (grp && grp.sessions) || []) pushItem(it, "cloud");
    }
    return Object.assign({}, opts || { ok: true, personas: [] }, { ok: true, sessions: merged.slice(0, 60) });
  }

  async function loadDiscordConfig() {
    try {
      const [cfgRes, optRes] = await Promise.all([
        window.api("/api/discord/config").catch(() => null),
        fetchDiscordOptionsWithFallback().catch(() => null),
      ]);
      if (optRes && optRes.ok) cachedDiscordOptions = optRes;
      if (cfgRes && cfgRes.ok) {
        renderDiscordCard(cfgRes);
        if (cfgRes.externalPersonaDir) {
          const insp = await window.api(`/api/discord/persona/inspect?target=${encodeURIComponent(cfgRes.externalPersonaDir)}`).catch(() => null);
          renderExternalPersonaInfo(insp);
        } else {
          renderExternalPersonaInfo(null);
        }
      }
    } catch {}
  }

  function collectDiscordRulePatch(includeTextFields = true) {
    const accVal = $id("uisDcAccessSel")?.value || "allowlist_dm";
    let accessMode = "allowlist_only";
    let dmPolicy = "allowlist_only";
    if (accVal === "graded_dm") {
      accessMode = "graded";
      dmPolicy = "allowlist_only";
    } else if (accVal === "allowlist_nodm") {
      accessMode = "allowlist_only";
      dmPolicy = "off";
    }
    const patch = {
      engine: $id("uisDcEngineSel")?.value || "local",
      personaId: $id("uisDcPersonaSel")?.value || "",
      geminiCatId: $id("uisDcGeminiCatSel")?.value || "38f",
      acpSessionId: $id("uisDcAcpSessSel")?.value || "",
      gateMode: $id("uisDcGateSel")?.value || "mention",
      listenPolicy: $id("uisDcListenPolicySel")?.value || "context",
      listenThreshold: Number($id("uisDcListenThresholdRange")?.value || 55),
      allowModelSkip: Boolean($id("uisDcAllowSkipChk")?.checked ?? true),
      accessMode,
      dmPolicy,
      replyMode: $id("uisDcReplyModeSel")?.value || "auto",
      webSearchMode: $id("uisDcWebSearchSel")?.value || "auto",
    };
    if (includeTextFields) {
      patch.wakeWords = $id("uisDcWakeWordsInp")?.value || "";
      patch.externalPersonaDir = ($id("uisDcExtPersonaInp")?.value || "").trim();
      patch.ownerUserIds = $id("uisDcAllowedUsers")?.value || "";
      patch.allowedUserIds = $id("uisDcAllowedUsers")?.value || "";
      patch.allowedChannelIds = $id("uisDcAllowedChannels")?.value || "";
      patch.customSystemPrompt = $id("uisDcCustomPrompt")?.value || "";
    }
    return patch;
  }

  // ---------- Discord Interactive Console Modal ----------

  function openDiscordConsole() {
    const bd = $id("dcConsoleModal");
    if (!bd) return;
    dcConsoleState.open = true;
    bd.classList.add("show");
    loadDiscordConsole(true);
  }

  function closeDiscordConsole() {
    const bd = $id("dcConsoleModal");
    if (!bd) return;
    dcConsoleState.open = false;
    dcConsoleState.editingMsgId = "";
    if (dcConsoleState.refreshTimer) {
      clearTimeout(dcConsoleState.refreshTimer);
      dcConsoleState.refreshTimer = null;
    }
    bd.classList.remove("show");
  }

  function scheduleConsoleRefresh() {
    if (!dcConsoleState.open || dcConsoleState.editingMsgId) return;
    if (dcConsoleState.refreshTimer) clearTimeout(dcConsoleState.refreshTimer);
    dcConsoleState.refreshTimer = setTimeout(() => {
      dcConsoleState.refreshTimer = null;
      if (dcConsoleState.open && !dcConsoleState.editingMsgId) {
        loadDiscordConsole(false);
      }
    }, 350);
  }

  async function loadDiscordConsole(scrollBottom) {
    const seq = ++dcConsoleState.reqSeq;
    try {
      const q = dcConsoleState.selectedChannelId
        ? `?channelId=${encodeURIComponent(dcConsoleState.selectedChannelId)}`
        : "";
      const snap = await window.api(`/api/discord/console${q}`);
      if (seq !== dcConsoleState.reqSeq || !dcConsoleState.open) return;
      if (snap && snap.ok) {
        dcConsoleState.snapshot = snap;
        renderDiscordConsole(snap, Boolean(scrollBottom));
      }
    } catch {}
  }

  function renderAttachPill() {
    const pill = $id("dccAttachPill");
    const txt = $id("dccAttachPillText");
    const att = dcConsoleState.pendingAttachment;
    if (!pill || !txt) return;
    if (dcConsoleState.composerTab === "speak" && att) {
      const kb = Math.max(1, Math.round((att.size || 0) / 1024));
      pill.style.display = "";
      txt.textContent = `📎 已附帶：${att.filename}（${kb} KB）`;
    } else {
      pill.style.display = "none";
    }
  }

  function attachFileToComposer(file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      alert("附件超過 8 MB 上限，請壓縮後再上傳！");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      const b64 = idx >= 0 ? res.slice(idx + 1) : res;
      dcConsoleState.pendingAttachment = {
        filename: file.name || `clipboard_${Date.now()}.png`,
        mimeType: file.type || "application/octet-stream",
        dataBase64: b64,
        size: file.size || 0,
      };
      setConsoleComposerTab("speak");
      renderAttachPill();
    };
    reader.readAsDataURL(file);
  }

  function setConsoleComposerTab(tab) {
    dcConsoleState.composerTab = tab === "director" ? "director" : "speak";
    document.querySelectorAll(".dcc-comp-tab").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.tab === dcConsoleState.composerTab);
    });
    const ta = $id("dccComposerInput");
    const btn = $id("dccSendBtn");
    const pWrap = $id("dccPersistWrap");
    const attBtn = $id("dccAttachBtn");
    if (dcConsoleState.composerTab === "director") {
      if (ta) ta.placeholder = "輸入給 Bot 看的場外指導（例如：下一句語氣輕鬆一點、先幫我安撫大家），不會發到 Discord…（Ctrl+Enter 送出）";
      if (btn) btn.textContent = "🎭 注入悄悄話";
      if (pWrap) pWrap.style.display = "";
      if (attBtn) attBtn.style.display = "none";
    } else {
      if (ta) ta.placeholder = "選擇目標頻道後輸入訊息（支援 Ctrl+V 貼上截圖，Ctrl+Enter 送出）…";
      if (btn) btn.textContent = "📢 發送";
      if (pWrap) pWrap.style.display = "none";
      if (attBtn) attBtn.style.display = "";
    }
    renderReplyPill();
    renderAttachPill();
  }

  function renderReplyPill() {
    const pill = $id("dccReplyPill");
    const txt = $id("dccReplyPillText");
    if (!pill || !txt) return;
    if (dcConsoleState.composerTab === "speak" && dcConsoleState.replyToId) {
      pill.style.display = "";
      txt.textContent = `↩️ 指定回覆：${dcConsoleState.replyToLabel || dcConsoleState.replyToId}`;
    } else {
      pill.style.display = "none";
    }
  }

  function renderDiscordConsole(snap, scrollBottom) {
    const cfg = snap.config || {};
    const rt = cfg.runtime || {};
    const st = rt.stats || {};
    const channels = Array.isArray(snap.channels) ? snap.channels : [];
    const messages = Array.isArray(snap.messages) ? snap.messages : [];
    const drafts = Array.isArray(snap.pendingDrafts) ? snap.pendingDrafts : [];

    // Header badge & stats
    const badge = $id("dccStatusBadge");
    if (badge) {
      const bname = rt.botUser?.globalName || rt.botUser?.username || "Bot";
      if (rt.status === "ready") {
        badge.textContent = `✓ 已連線 · ${bname}`;
        badge.className = "uis-gapi-badge is-ok";
      } else if (rt.status === "fatal") {
        badge.textContent = "✕ 連線異常";
        badge.className = "uis-gapi-badge is-err";
      } else if (rt.status === "connecting" || rt.status === "reconnecting") {
        badge.textContent = "↻ 連線中…";
        badge.className = "uis-gapi-badge is-warn";
      } else {
        badge.textContent = "未連線";
        badge.className = "uis-gapi-badge is-idle";
      }
    }
    const statsEl = $id("dccStatsText");
    if (statsEl) {
      statsEl.textContent = `收訊 ${st.received || 0} · 回覆 ${st.replied || 0} · 靜音 ${st.silenced || 0} · 收回 ${st.recalled || 0} · 查證 ${st.searched || 0}`;
    }

    // Mode toggle buttons
    const curMode = cfg.replyMode || "auto";
    document.querySelectorAll(".dcc-mode-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.mode === curMode);
    });

    // Sidebar channel list grouped by guild
    const allBtn = $id("dccAllChBtn");
    if (allBtn) allBtn.classList.toggle("is-active", !dcConsoleState.selectedChannelId);

    const chList = $id("dccChannelList");
    if (chList) {
      if (!channels.length) {
        chList.innerHTML = `<div class="uis-cli-sub" style="padding:8px; opacity:0.75">尚無偵測到文字頻道（請確認 Bot 已連線並加入伺服器）。</div>`;
      } else {
        const groups = new Map();
        for (const ch of channels) {
          const g = ch.guildName || "Discord";
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(ch);
        }
        const parts = [];
        for (const [gname, list] of groups.entries()) {
          parts.push(`<div class="dcc-guild-hdr">${escapeHtmlSafe(gname)}</div>`);
          for (const ch of list) {
            const active = dcConsoleState.selectedChannelId === ch.id ? " is-active" : "";
            const muted = ch.muted ? " is-muted" : "";
            const prefix = ch.isDm ? "💬 " : "# ";
            const noteBadge = ch.directorNotes?.length ? `<span title="有導演悄悄話">🎭${ch.directorNotes.length}</span>` : "";
            const muteBadge = ch.muted ? `<span title="已靜音">🔇</span>` : "";
            const histBadge = ch.historyTurns ? `<span title="對話記憶輪數">${ch.historyTurns}輪</span>` : "";
            parts.push(
              `<button type="button" class="dcc-ch-item${active}${muted}" data-cid="${escapeHtmlSafe(ch.id)}">`
                + `<span class="dcc-ch-name">${prefix}${escapeHtmlSafe(ch.name)}</span>`
                + `<span class="dcc-ch-meta">${muteBadge}${noteBadge}${histBadge}</span>`
                + `</button>`
            );
          }
        }
        chList.innerHTML = parts.join("");
      }
    }

    // Target channel select in composer (avoid rebuilding <option> while unchanged to keep dropdown open)
    const sel = $id("dccTargetChannelSel");
    if (sel) {
      const chSig = channels.map((c) => `${c.id}:${c.guildName}:${c.name}`).join("|");
      const prevVal = dcConsoleState.selectedChannelId || sel.value;
      if (chSig !== dcConsoleState.lastChSig || !sel.options.length) {
        dcConsoleState.lastChSig = chSig;
        sel.innerHTML = channels.length
          ? channels.map((c) => `<option value="${escapeHtmlSafe(c.id)}">${escapeHtmlSafe(c.guildName)} / ${c.isDm ? "" : "#"}${escapeHtmlSafe(c.name)}</option>`).join("")
          : `<option value="">（尚無可用頻道）</option>`;
      }
      if (prevVal && channels.some((c) => c.id === prevVal)) {
        sel.value = prevVal;
      } else if (!sel.value && channels.length) {
        sel.value = channels[0].id;
      }
    }

    // Persona pack summary in sidebar footer
    const pBox = $id("dccPersonaBox");
    if (pBox) {
      const ext = snap.externalPersona;
      const wsLbl = { auto: "🔍 自動查證", always: "🌐 強制查證", off: "🚫 離線" }[cfg.webSearchMode || "auto"] || "自動";
      if (ext && ext.ok) {
        pBox.innerHTML = `<div><strong>${escapeHtmlSafe(ext.emoji || "📦")} ${escapeHtmlSafe(ext.name)}</strong>（外部資料夾）</div>`
          + `<div>設定檔 ${ext.coreFiles?.length || 0} · 日記 ${ext.diaryCount || 0} · 筆記 ${ext.knowledgeCount || 0}</div>`
          + `<div>聯網查證：${wsLbl}</div>`;
      } else {
        const pName = (cachedDiscordOptions.personas || []).find((p) => p.id === cfg.personaId)?.name || cfg.personaId || "預設助理";
        pBox.innerHTML = `<div><strong>角色：${escapeHtmlSafe(pName)}</strong></div>`
          + `<div>聯網查證：${wsLbl}</div>`
          + `<div style="opacity:0.8">外部資料夾角色：${(snap.externalPacks || []).length} 個</div>`;
      }
    }

    // Pending Drafts Queue (preserve unsaved user edits across SSE refreshes)
    const dWrap = $id("dccDraftsWrap");
    const dCnt = $id("dccDraftCount");
    const dList = $id("dccDraftList");
    if (dWrap && dList) {
      if (!drafts.length) {
        dWrap.style.display = "none";
        dcConsoleState.dirtyDrafts = {};
      } else {
        dWrap.style.display = "";
        if (dCnt) dCnt.textContent = String(drafts.length);
        const activeDid = document.activeElement?.dataset?.draftId || "";
        if (!activeDid) {
          dList.innerHTML = drafts.map((d) => {
            const vBadge = d.verifiedSources?.length ? ` · 🔍 已查證 ${d.verifiedSources.length} 筆` : "";
            const val = Object.prototype.hasOwnProperty.call(dcConsoleState.dirtyDrafts, d.id)
              ? dcConsoleState.dirtyDrafts[d.id]
              : (d.draftText || "");
            return `<div class="dcc-draft-card" data-draft-card="${escapeHtmlSafe(d.id)}">`
              + `<div class="dcc-draft-meta">`
              + `<span>#${escapeHtmlSafe(d.channelName)} · 回覆 <strong>${escapeHtmlSafe(d.triggerAuthor)}</strong>：「${escapeHtmlSafe((d.triggerPreview || "").slice(0, 42))}」${vBadge}</span>`
              + `<span>${escapeHtmlSafe(d.timeStr || "")}</span>`
              + `</div>`
              + `<textarea class="dcc-draft-ta" rows="3" data-draft-id="${escapeHtmlSafe(d.id)}">${escapeHtmlSafe(val)}</textarea>`
              + `<div class="dcc-draft-actions">`
              + `<button type="button" class="dcc-mini-btn is-danger" data-draft-act="reject" data-draft-id="${escapeHtmlSafe(d.id)}">❌ 丟棄草稿</button>`
              + `<button type="button" class="dcc-mini-btn is-ok" data-draft-act="approve" data-draft-id="${escapeHtmlSafe(d.id)}">✅ 核准發送</button>`
              + `</div>`
              + `</div>`;
          }).join("");
        }
      }
    }

    // Selected channel header actions, weighted listen state panel & director notes bar
    const selCh = channels.find((c) => c.id === dcConsoleState.selectedChannelId) || null;
    const feedTitle = $id("dccFeedTitle");
    if (feedTitle) {
      feedTitle.textContent = selCh
        ? `💬 #${selCh.name}（${selCh.guildName}）`
        : "💬 即時訊息流（全部頻道）";
    }
    const syncBtn = $id("dccSyncHistBtn");
    const policyBtn = $id("dccPolicyPanelBtn");
    const listenBtn = $id("dccListenPanelBtn");
    const muteBtn = $id("dccMuteChBtn");
    const clrHistBtn = $id("dccClearChHistBtn");
    if (syncBtn) syncBtn.style.display = selCh ? "" : "none";
    if (policyBtn) policyBtn.classList.toggle("is-active", Boolean(dcConsoleState.policyPanelOpen));
    if (listenBtn) listenBtn.classList.toggle("is-active", Boolean(dcConsoleState.listenPanelOpen));
    if (muteBtn) {
      if (selCh) {
        muteBtn.style.display = "";
        muteBtn.textContent = selCh.muted ? "🔊 解除靜音" : "🔇 靜音此頻道";
        muteBtn.classList.toggle("is-danger", Boolean(selCh.muted));
      } else {
        muteBtn.style.display = "none";
      }
    }
    if (clrHistBtn) {
      clrHistBtn.style.display = selCh ? "" : "none";
    }

    // Per-Server Policy Overrides & Interactive Listen Allowlist Manager Panel
    const policyPanel = $id("dccPolicyPanel");
    if (policyPanel) {
      if (!dcConsoleState.policyPanelOpen) {
        policyPanel.style.display = "none";
      } else {
        policyPanel.style.display = "";
        const activeInPanel = document.activeElement && policyPanel.contains(document.activeElement);
        if (!activeInPanel || !policyPanel.innerHTML.trim()) {
          const guilds = Array.isArray(snap.guilds) ? snap.guilds : [];
          const allowlist = Array.isArray(cfg.listenAllowlist) ? cfg.listenAllowlist : [];
          const owners = Array.isArray(cfg.ownerUserIds) ? cfg.ownerUserIds : [];
          const allowModelAl = cfg.allowModelAllowlist !== false;

          const guildRowsHtml = guilds.length
            ? guilds.map((g) => {
                const pol = g.policy || {};
                const isInherit = Boolean(pol.inherit);
                const curGate = isInherit ? "__inherit__" : (pol.gateMode || "mention");
                const curLp = isInherit ? "__inherit__" : (pol.listenPolicy || "context");
                const badgeCls = isInherit ? "dcc-tag" : "dcc-tag is-search";
                const badgeTxt = isInherit ? "跟隨全域" : "已單獨設定";
                return `<div class="dcc-pol-row" data-gid="${escapeHtmlSafe(g.id)}">`
                  + `<div class="dcc-pol-ghead">`
                  + `<span class="dcc-pol-gname" title="${escapeHtmlSafe(g.id)}">🏠 ${escapeHtmlSafe(g.name || g.id)}</span>`
                  + `<span class="${badgeCls}">${badgeTxt}</span>`
                  + `</div>`
                  + `<div class="dcc-pol-controls">`
                  + `<select class="dcc-pol-sel" data-pol-field="gateMode" data-gid="${escapeHtmlSafe(g.id)}" title="此伺服器觸發門檻（強制 @ 會連所有者都要求 @）">`
                  + `<option value="__inherit__" ${curGate === "__inherit__" ? "selected" : ""}>跟隨全域預設</option>`
                  + `<option value="mention" ${curGate === "mention" ? "selected" : ""}>🔒 強制 @（含所有者）</option>`
                  + `<option value="trusted_listen" ${curGate === "trusted_listen" ? "selected" : ""}>👂 所有者與白名單免 @</option>`
                  + `<option value="all" ${curGate === "all" ? "selected" : ""}>🌐 全體免 @ 旁聽</option>`
                  + `</select>`
                  + `<select class="dcc-pol-sel" data-pol-field="listenPolicy" data-gid="${escapeHtmlSafe(g.id)}" ${isInherit ? "disabled" : ""} title="此伺服器免 @ 旁聽時的判定方式">`
                  + `<option value="context" ${curLp === "context" || isInherit ? "selected" : ""}>🧠 混合語境</option>`
                  + `<option value="weighted" ${curLp === "weighted" ? "selected" : ""}>⚖️ 純權重</option>`
                  + `<option value="always" ${curLp === "always" ? "selected" : ""}>💬 聽到就回</option>`
                  + `</select>`
                  + `</div>`
                  + `</div>`;
              }).join("")
            : `<div class="uis-cli-sub" style="opacity:0.78">尚無已連線的 Discord 伺服器（Bot 上線後即會自動列出所有伺服器）。</div>`;

          const alRowsHtml = allowlist.length
            ? allowlist.map((u) => {
                const isOn = Boolean(u.enabled) && !Boolean(u.blocked);
                const isBlk = Boolean(u.blocked);
                const srcBadge = u.source === "model"
                  ? `<span class="dcc-tag is-search" title="由模型在互動中動態加入（零管理權限）">🤖 模型</span>`
                  : `<span class="dcc-tag is-trust" title="由使用者手動加入">👤 使用者</span>`;
                const blkBadge = isBlk ? `<span class="dcc-tag is-del">🔒 禁模型再加</span>` : "";
                const reasonTxt = u.reason ? `<span class="dcc-al-reason">備註：${escapeHtmlSafe(u.reason)}</span>` : "";
                return `<div class="dcc-al-row ${isOn ? "" : "is-off"}" data-al-uid="${escapeHtmlSafe(u.userId)}">`
                  + `<div class="dcc-al-info">`
                  + `<div class="dcc-al-who"><strong>${escapeHtmlSafe(u.name || u.userId)}</strong> <code>${escapeHtmlSafe(u.userId)}</code> ${srcBadge}${blkBadge}</div>`
                  + `${reasonTxt}`
                  + `</div>`
                  + `<div class="dcc-al-acts">`
                  + `<label class="uis-switch dcc-mini-sw" title="個別開關：啟用或暫停此用戶的免 @ 旁聽與加權">`
                  + `<input type="checkbox" data-al-act="toggle" data-uid="${escapeHtmlSafe(u.userId)}" ${isOn ? "checked" : ""} />`
                  + `<span class="uis-slider"></span>`
                  + `</label>`
                  + `<button type="button" class="dcc-mini-btn ${isBlk ? "is-danger" : ""}" data-al-act="block" data-uid="${escapeHtmlSafe(u.userId)}" title="${isBlk ? "解除封鎖（允許再次啟用或加入）" : "停用並禁止模型自動再加入此人"}">${isBlk ? "🔓 解鎖" : "🔒 禁重加"}</button>`
                  + `<button type="button" class="dcc-mini-btn is-danger" data-al-act="remove" data-uid="${escapeHtmlSafe(u.userId)}" title="從白名單移除">✕</button>`
                  + `</div>`
                  + `</div>`;
              }).join("")
            : `<div class="uis-cli-sub" style="opacity:0.78">目前互動旁聽白名單為空。可於上方輸入 User ID 手動加入，或讓模型在自然互動中動態加入（每日上限 3 人，零管理權限）。</div>`;

          policyPanel.innerHTML = `<div class="dcc-pol-grid">`
            + `<div class="dcc-pol-col">`
            + `<div class="dcc-pol-title"><span>🏠 各伺服器獨立開關</span><span class="dcc-pol-sub">👑 所有者 ${owners.length} 人 · 強制 @ 含所有者</span></div>`
            + `<div class="dcc-pol-list">${guildRowsHtml}</div>`
            + `</div>`
            + `<div class="dcc-pol-col">`
            + `<div class="dcc-pol-title">`
            + `<span>⭐ 互動白名單（僅免 @ 與加權·非所有者）</span>`
            + `<label class="uis-dc-skip-chk" title="允許 AI 於自然互動中自動將常聊好友加入旁聽白名單（絕不賦予所有者權限，每日上限 3 人）">`
            + `<input id="dccAllowModelAlChk" type="checkbox" ${allowModelAl ? "checked" : ""} />`
            + `<span>🤖 允許 AI 自動加人</span>`
            + `</label>`
            + `</div>`
            + `<div class="dcc-al-add-row">`
            + `<input id="dccAlUidInp" type="text" class="uis-cli-input dcc-al-inp" placeholder="輸入 User ID（數字）" autocomplete="off" spellcheck="false" />`
            + `<input id="dccAlNameInp" type="text" class="uis-cli-input dcc-al-inp-sm" placeholder="暱稱(選填)" autocomplete="off" />`
            + `<button id="dccAlAddBtn" type="button" class="dcc-mini-btn is-ok">＋ 加入</button>`
            + `</div>`
            + `<div class="dcc-al-list">${alRowsHtml}</div>`
            + `<div class="dcc-pol-note">💡 僅於伺服器關閉強制 @ 時生效，並提供旁聽權重加成；友善度／服從度／親疏遠近為獨立維度，與此名單解耦。</div>`
            + `</div>`
            + `</div>`;
        }
      }
    }

    const listenPanel = $id("dccListenPanel");
    if (listenPanel) {
      if (!dcConsoleState.listenPanelOpen) {
        listenPanel.style.display = "none";
      } else {
        listenPanel.style.display = "";
        const ls = snap.listenState || {};
        const energy = Math.max(0, Math.min(100, Number(ls.energy ?? 85)));
        const gateLbl = {
          mention: "🔒 強制 @ 或回覆",
          trusted_listen: "👂 所有者與白名單免 @",
          all: "🌐 全頻道旁聽",
        }[cfg.gateMode || "mention"] || cfg.gateMode;
        const polLblMap = {
          context: `🧠 混合語境（評分門檻 ${cfg.listenThreshold ?? 55} + 靈魂基準）`,
          weighted: `⚖️ 純權重門檻 ${cfg.listenThreshold ?? 55} 分`,
          always: "💬 強制全回",
        };
        const polLbl = polLblMap[cfg.listenPolicy || "context"] || cfg.listenPolicy;
        const decs = Array.isArray(ls.recentDecisions) ? ls.recentDecisions : [];
        const outBadgeMap = {
          high_intent: `<span class="dcc-tag is-trust">🟢 高意向送模型</span>`,
          context_gray: `<span class="dcc-tag is-search">🟡 語境灰區判定</span>`,
          context_pass: `<span class="dcc-tag is-search">🧠 語境送模型</span>`,
          passed: `<span class="dcc-tag is-trust">✅ 達標送模型</span>`,
          silenced: `<span class="dcc-tag">🤫 0額度靜音</span>`,
          model_skip: `<span class="dcc-tag">✨ 模型自選安靜</span>`,
          react_only: `<span class="dcc-tag is-search">💬 僅按表情</span>`,
        };
        const rowsHtml = decs.length
          ? decs.slice(0, 8).map((d) => {
            const facTxt = (d.factors || [])
              .filter((f) => f.label !== "基礎分")
              .map((f) => `${f.label}${f.delta >= 0 ? "+" : ""}${f.delta}`)
              .join(" · ");
            const isPass = d.outcome !== "silenced";
            return `<div class="dcc-listen-row">`
              + `<span class="dcc-listen-time">${escapeHtmlSafe(d.at || "")}</span>`
              + `<span class="dcc-listen-sc ${isPass ? "is-pass" : "is-low"}">${Number(d.score) || 0}/${Number(d.threshold) || 0}</span>`
              + `${outBadgeMap[d.outcome] || ""}`
              + `<span class="dcc-listen-msg"><strong>${escapeHtmlSafe(d.author || "")}</strong>：「${escapeHtmlSafe(d.preview || "")}」</span>`
              + `<span class="dcc-listen-fac">${escapeHtmlSafe(facTxt || "基準評分")}</span>`
              + `</div>`;
          }).join("")
          : `<div class="uis-cli-sub" style="opacity:0.75">尚無旁聽評分紀錄（在伺服器開啟免 @ 旁聽後，頻道內直接說話即可看到每次評分基準與語境判定結果）。</div>`;
        listenPanel.innerHTML = `<div class="dcc-listen-top">`
          + `<span>⚖️ <strong>旁聽狀態表</strong> · 全域預設：${escapeHtmlSafe(gateLbl)}（${escapeHtmlSafe(polLbl)}）</span>`
          + `<span class="dcc-energy-wrap" title="Bot 主動插嘴會消耗活力並隨時間自動恢復，用來避免連續刷頻吵鬧">互動活力 ${energy}% <span class="dcc-energy-bar"><i style="width:${energy}%"></i></span> · 連插嘴 ${ls.consecutiveInterjections || 0} 次</span>`
          + `</div>`
          + `<div class="dcc-listen-list">${rowsHtml}</div>`;
      }
    }

    const dirBar = $id("dccDirectorBar");
    if (dirBar) {
      const notes = selCh ? (selCh.directorNotes || []) : [];
      if (notes.length) {
        dirBar.style.display = "";
        dirBar.innerHTML = `<span>🎭 生效中導演悄悄話：${notes.map((n) => `「${escapeHtmlSafe(n.text)}」${n.persist ? "(常駐)" : "(單次)"}`).join(" ／ ")}</span>`
          + `<button type="button" class="dcc-mini-btn is-danger" id="dccClearNotesBtn">清除悄悄話</button>`;
      } else {
        dirBar.style.display = "none";
      }
    }

    // Message feed (preserve scroll position unless user was already at bottom or scrollBottom=true)
    const feedEl = $id("dccFeed");
    if (feedEl && !dcConsoleState.editingMsgId) {
      const wasNearBottom = (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight) < 48;
      const prevScrollTop = feedEl.scrollTop;
      if (!messages.length) {
        const emptyHint = selCh
          ? `此頻道目前尚無本機即時紀錄。<br/>可點擊上方「📥 拉取舊訊」載入 Discord 最近 25 則真實訊息，或從下方直接以 Bot 身分發送訊息／圖片！`
          : `目前還沒有即時收發訊息。<br/>在左側選擇頻道後可點「📥 拉取舊訊」，或從下方選擇頻道主動發訊、傳圖，並隨時「✏️ 編輯」或「🗑️ 收回」機器人訊息！`;
        feedEl.innerHTML = `<div class="dcc-empty">${emptyHint}</div>`;
      } else {
        feedEl.innerHTML = messages.map((m) => {
          const isOut = m.direction === "out";
          const isDel = Boolean(m.deleted);
          const dirCls = isOut ? `dir-out src-${escapeHtmlSafe(m.source || "bot")}` : "dir-in";
          const delCls = isDel ? " is-deleted" : "";
          const uRole = m.userRole || (m.isTrusted ? "owner" : "member");
          const roleBadge = isOut
            ? (m.source === "manual" ? `<span class="dcc-tag is-manual">後台代言</span>` : `<span class="dcc-tag is-bot">Bot</span>`)
            : (uRole === "owner"
              ? `<span class="dcc-tag is-owner">👑 所有者</span>`
              : (uRole === "allowlist" ? `<span class="dcc-tag is-trust">⭐ 白名單</span>` : `<span class="dcc-tag">一般</span>`));
          const stateTags = [
            m.edited ? `<span class="dcc-tag">已編輯</span>` : "",
            isDel ? `<span class="dcc-tag is-del">已收回</span>` : "",
            (m.verifiedSources && m.verifiedSources.length) ? `<span class="dcc-tag is-search">🔍 查證 ${m.verifiedSources.length}</span>` : "",
          ].join("");

          let actBtns = "";
          if (isOut && !isDel) {
            actBtns = `<button type="button" class="dcc-mini-btn" data-msg-act="edit" data-cid="${escapeHtmlSafe(m.channelId)}" data-mid="${escapeHtmlSafe(m.id)}">✏️ 編輯</button>`
              + `<button type="button" class="dcc-mini-btn is-danger" data-msg-act="delete" data-cid="${escapeHtmlSafe(m.channelId)}" data-mid="${escapeHtmlSafe(m.id)}">🗑️ 收回</button>`;
          } else if (!isOut && !isDel) {
            actBtns = `<button type="button" class="dcc-mini-btn" data-msg-act="reply" data-cid="${escapeHtmlSafe(m.channelId)}" data-mid="${escapeHtmlSafe(m.id)}" data-author="${escapeHtmlSafe(m.authorName)}">↩️ 回覆</button>`;
          }

          let attHtml = "";
          if (Array.isArray(m.attachments) && m.attachments.length) {
            attHtml = `<div class="dcc-msg-atts">` + m.attachments.slice(0, 4).map((a) => {
              const u = safeHttpUrl(a.url);
              if (a.isImage && u) {
                return `<a href="${escapeHtmlSafe(u)}" target="_blank" rel="noopener noreferrer" class="dcc-att-img-link"><img src="${escapeHtmlSafe(u)}" alt="${escapeHtmlSafe(a.filename || "image")}" loading="lazy" /></a>`;
              }
              if (u) {
                return `<a href="${escapeHtmlSafe(u)}" target="_blank" rel="noopener noreferrer" class="dcc-att-pill">📎 ${escapeHtmlSafe(a.filename || "附件")}</a>`;
              }
              return `<span class="dcc-att-pill">📎 ${escapeHtmlSafe(a.filename || "附件")}</span>`;
            }).join("") + `</div>`;
          }

          let sourcesHtml = "";
          if (Array.isArray(m.verifiedSources) && m.verifiedSources.length) {
            const lis = m.verifiedSources
              .slice(0, 6)
              .map((s) => {
                const su = safeHttpUrl(s.url);
                const lbl = escapeHtmlSafe(s.title || s.query || s.url || "來源");
                return su
                  ? `<li><a href="${escapeHtmlSafe(su)}" target="_blank" rel="noopener noreferrer">${lbl}</a></li>`
                  : `<li><span>${lbl}</span></li>`;
              })
              .join("");
            sourcesHtml = `<details class="dcc-msg-sources"><summary>🔍 檢視查證來源（${m.verifiedSources.length} 筆）</summary><ul>${lis}</ul></details>`;
          }

          return `<div class="dcc-msg ${dirCls}${delCls}" data-msg-row="${escapeHtmlSafe(m.id)}">`
            + `<div class="dcc-msg-top">`
            + `<div class="dcc-msg-who">`
            + `<strong>${escapeHtmlSafe(m.authorName || "")}</strong>`
            + `${roleBadge}`
            + `<span class="dcc-tag">#${escapeHtmlSafe(m.channelName || "")}</span>`
            + `${stateTags}`
            + `<span class="dcc-msg-time">${escapeHtmlSafe(m.timeStr || "")}</span>`
            + `</div>`
            + `<div class="dcc-msg-actions">${actBtns}</div>`
            + `</div>`
            + `<div class="dcc-msg-body">${escapeHtmlSafe(m.content || "")}</div>`
            + `${attHtml}`
            + `${sourcesHtml}`
            + `</div>`;
        }).join("");
        if (scrollBottom || wasNearBottom) {
          feedEl.scrollTop = feedEl.scrollHeight;
        } else {
          feedEl.scrollTop = prevScrollTop;
        }
      }
    }
  }


  function syncTopbarDcButton(cfg) {
    const btn = $id("topDcConsoleBtn");
    if (!btn || !cfg) return;
    const rt = cfg.runtime || {};
    const status = String(rt.status || "stopped");
    const active = Boolean((cfg.enabled && cfg.hasToken) || status === "ready" || status === "connecting" || status === "reconnecting");
    btn.style.display = active ? "inline-flex" : "none";
    if (!active) return;

    const dot = $id("topDcDot");
    if (dot) {
      dot.className = "top-dc-dot " + (
        status === "ready" ? "is-ok" :
        status === "fatal" ? "is-err" :
        (status === "connecting" || status === "reconnecting") ? "is-warn" : "is-idle"
      );
    }
    const dc = Number(rt.pendingDraftCount || 0);
    const badge = $id("topDcDraftBadge");
    if (badge) {
      badge.textContent = String(dc);
      badge.style.display = dc > 0 ? "inline-flex" : "none";
    }
    btn.classList.toggle("has-drafts", dc > 0);
    const bname = rt.botUser?.globalName || rt.botUser?.username || "Discord";
    btn.title = status === "ready"
      ? `Discord 即時控制台（已連線 · ${bname}${dc > 0 ? ` · ${dc} 則待審草稿` : ""}）`
      : "開啟 Discord 即時控制台（收回/編輯訊息、審核草稿、代言發言）";
  }


  function bindDiscordEvents() {
    // Discord Bot Bridge events
    $id("uisDcRevealBtn")?.addEventListener("click", () => {
      const inp = $id("uisDcTokenInput");
      if (!inp) return;
      inp.type = inp.type === "password" ? "text" : "password";
    });
    $id("uisDcEnableToggle")?.addEventListener("change", async (e) => {
      const cb = e.target;
      const tokInp = $id("uisDcTokenInput");
      const rawTok = String(tokInp?.value || "").trim();
      if (cb.checked && !rawTok && !cachedDiscordConfig?.hasToken) {
        cb.checked = false;
        alert("請先貼上 Discord Bot Token 再開啟連線！");
        tokInp?.focus();
        return;
      }
      const patch = { ...collectDiscordRulePatch(), enabled: cb.checked };
      if (rawTok) patch.botToken = rawTok;
      try {
        const res = await window.api("/api/discord/config", patch);
        if (tokInp && rawTok) tokInp.value = "";
        renderDiscordCard(res);
      } catch (err) {
        cb.checked = !cb.checked;
        alert("切換 Discord 連線失敗：" + err.message);
      }
    });
    $id("uisDcSaveBtn")?.addEventListener("click", async () => {
      const inp = $id("uisDcTokenInput");
      const btn = $id("uisDcSaveBtn");
      const rawTok = String(inp?.value || "").trim();
      if (!rawTok && !cachedDiscordConfig?.hasToken) {
        alert("請先貼上 Discord Bot Token");
        inp?.focus();
        return;
      }
      const patch = {
        ...collectDiscordRulePatch(),
        enabled: rawTok ? true : Boolean(cachedDiscordConfig?.enabled),
      };
      if (rawTok) patch.botToken = rawTok;
      try {
        if (btn) btn.disabled = true;
        const res = await window.api("/api/discord/config", patch);
        if (inp) inp.value = "";
        renderDiscordCard(res);
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已儲存";
          setTimeout(() => { btn.textContent = orig; }, 1300);
        }
      } catch (err) {
        alert("儲存 Discord 設定失敗：" + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $id("uisDcTestBtn")?.addEventListener("click", async () => {
      const inp = $id("uisDcTokenInput");
      const btn = $id("uisDcTestBtn");
      const msgEl = $id("uisDcStatusMsg");
      const rawTok = String(inp?.value || "").trim();
      try {
        if (btn) {
          btn.disabled = true;
          btn.textContent = "驗證中…";
        }
        if (msgEl) msgEl.textContent = "正在向 Discord API 驗證 Bot Token 與查詢連線額度…";
        const res = await window.api("/api/discord/test", rawTok ? { botToken: rawTok } : {});
        await loadDiscordConfig();
        if (res && !res.ok && msgEl) {
          msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ 驗證失敗：${escapeHtmlSafe(res.error || "未知錯誤")}</span>`;
        }
      } catch (err) {
        if (msgEl) msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ 驗證錯誤：${escapeHtmlSafe(err.message)}</span>`;
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "🧪 測試";
        }
      }
    });
    $id("uisDcReconnectBtn")?.addEventListener("click", async () => {
      const btn = $id("uisDcReconnectBtn");
      try {
        if (btn) btn.disabled = true;
        const res = await window.api("/api/discord/reconnect", {});
        renderDiscordCard(res);
      } catch (err) {
        alert("重連失敗：" + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $id("uisDcClearBtn")?.addEventListener("click", async () => {
      if (!confirm("確定要停止 Discord Bot 並清除本機儲存的 Bot Token 嗎？")) return;
      try {
        const res = await window.api("/api/discord/config", { clearToken: true });
        renderDiscordCard(res);
      } catch (err) {
        alert("清除失敗：" + err.message);
      }
    });
    const saveDiscordRules = async (flashBtn) => {
      try {
        if (!cachedDiscordConfig && !flashBtn) return;
        const res = await window.api("/api/discord/config", collectDiscordRulePatch(Boolean(flashBtn)));
        renderDiscordCard(res);
        if (flashBtn) {
          const orig = flashBtn.textContent;
          flashBtn.textContent = "✓ 已套用";
          setTimeout(() => { flashBtn.textContent = orig; }, 1200);
        }
      } catch (err) {
        alert("套用 Discord 規則失敗：" + err.message);
      }
    };
    $id("uisDcEngineSel")?.addEventListener("change", (e) => {
      syncDiscordEngineFields(e.target.value);
      if (e.target.value === "acp") {
        fetchDiscordOptionsWithFallback().then((opts) => {
          if (opts) renderDiscordOptions(opts, cachedDiscordConfig);
        }).catch(() => {});
      }
      saveDiscordRules(null);
    });
    $id("uisDcRefreshSessBtn")?.addEventListener("click", async () => {
      const btn = $id("uisDcRefreshSessBtn");
      if (btn) btn.disabled = true;
      try {
        const opts = await fetchDiscordOptionsWithFallback();
        if (opts) renderDiscordOptions(opts, cachedDiscordConfig);
      } catch (_) {}
      if (btn) btn.disabled = false;
    });
    for (const selId of ["uisDcPersonaSel", "uisDcGeminiCatSel", "uisDcAcpSessSel", "uisDcGateSel", "uisDcListenPolicySel", "uisDcAccessSel", "uisDcReplyModeSel", "uisDcWebSearchSel"]) {
      $id(selId)?.addEventListener("change", () => {
        if (selId === "uisDcGateSel" || selId === "uisDcListenPolicySel") {
          syncDiscordListenPanel($id("uisDcGateSel")?.value || "mention", $id("uisDcListenPolicySel")?.value || "context");
        }
        saveDiscordRules(null);
      });
    }
    $id("uisDcListenThresholdRange")?.addEventListener("input", (e) => {
      const lbl = $id("uisDcListenThresholdVal");
      if (lbl) lbl.textContent = formatThresholdLabel(e.target.value);
    });
    $id("uisDcListenThresholdRange")?.addEventListener("change", () => saveDiscordRules(null));
    $id("uisDcAllowSkipChk")?.addEventListener("change", () => saveDiscordRules(null));
    $id("uisDcApplyRulesBtn")?.addEventListener("click", () => saveDiscordRules($id("uisDcApplyRulesBtn")));
    $id("uisDcInspectExtBtn")?.addEventListener("click", async () => {
      const target = ($id("uisDcExtPersonaInp")?.value || "").trim();
      try {
        const res = await window.api(`/api/discord/persona/inspect?target=${encodeURIComponent(target)}`);
        renderExternalPersonaInfo(res);
        if (res && res.ok && target) {
          await saveDiscordRules($id("uisDcApplyRulesBtn"));
        }
      } catch (err) {
        renderExternalPersonaInfo({ ok: false, error: err.message });
      }
    });
    $id("uisDcInitHanabiBtn")?.addEventListener("click", async () => {
      try {
        const res = await window.api("/api/discord/persona/init", { packId: "custom", displayName: "Custom Persona" });
        if (res && res.ok) {
          const inp = $id("uisDcExtPersonaInp");
          if (inp) inp.value = res.spec || "pack:custom";
          renderExternalPersonaInfo(res.summary);
          await loadDiscordConfig();
          alert(`已建立外部角色範本資料夾：\n${res.path}\n\n日後只要將 AGENTS.md、identity/、knowledge/ 複製進該資料夾，再按「✓ 套用設定」即可上線！`);
        }
      } catch (err) {
        alert("建立範本失敗：" + err.message);
      }
    });
    $id("uisDcClearHistBtn")?.addEventListener("click", async () => {
      if (!confirm("確定要清空所有 Discord 頻道的近期對話記憶嗎？")) return;
      try {
        await window.api("/api/discord/clear-history", {});
        const btn = $id("uisDcClearHistBtn");
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已清空";
          setTimeout(() => { btn.textContent = orig; }, 1200);
        }
      } catch (err) {
        alert("清空失敗：" + err.message);
      }
    });

    // Discord Interactive Console events
    $id("uisDcOpenConsoleBtn")?.addEventListener("click", openDiscordConsole);
    $id("topDcConsoleBtn")?.addEventListener("click", openDiscordConsole);
    $id("dccCloseBtn")?.addEventListener("click", closeDiscordConsole);
    $id("dcConsoleModal")?.addEventListener("click", (e) => {
      if (e.target === $id("dcConsoleModal")) closeDiscordConsole();
    });
    $id("dccRefreshBtn")?.addEventListener("click", () => loadDiscordConsole(false));
    document.querySelectorAll(".dcc-mode-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mode = btn.dataset.mode;
        if (!mode) return;
        try {
          const res = await window.api("/api/discord/config", { replyMode: mode });
          renderDiscordCard(res);
          await loadDiscordConsole(false);
        } catch (err) {
          alert("切換模式失敗：" + err.message);
        }
      });
    });
    $id("dccAllChBtn")?.addEventListener("click", () => {
      dcConsoleState.selectedChannelId = "";
      loadDiscordConsole(true);
    });
    $id("dccChannelList")?.addEventListener("click", (e) => {
      const item = e.target.closest(".dcc-ch-item");
      if (!item) return;
      const cid = item.dataset.cid || "";
      dcConsoleState.selectedChannelId = cid;
      const sel = $id("dccTargetChannelSel");
      if (sel && cid) sel.value = cid;
      loadDiscordConsole(true);
    });
    $id("dccSyncHistBtn")?.addEventListener("click", async () => {
      const cid = dcConsoleState.selectedChannelId;
      if (!cid) return;
      const btn = $id("dccSyncHistBtn");
      try {
        if (btn) {
          btn.disabled = true;
          btn.textContent = "⏳ 拉取中…";
        }
        await window.api("/api/discord/channel/sync-history", { channelId: cid, limit: 25 });
        await loadDiscordConsole(true);
      } catch (err) {
        alert("拉取頻道舊訊失敗：" + err.message);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "📥 拉取舊訊";
        }
      }
    });
    $id("dccPolicyPanelBtn")?.addEventListener("click", () => {
      dcConsoleState.policyPanelOpen = !dcConsoleState.policyPanelOpen;
      if (dcConsoleState.policyPanelOpen) dcConsoleState.listenPanelOpen = false;
      if (dcConsoleState.snapshot) {
        renderDiscordConsole(dcConsoleState.snapshot, false);
      } else {
        loadDiscordConsole(false);
      }
    });
    $id("dccListenPanelBtn")?.addEventListener("click", () => {
      dcConsoleState.listenPanelOpen = !dcConsoleState.listenPanelOpen;
      if (dcConsoleState.listenPanelOpen) dcConsoleState.policyPanelOpen = false;
      if (dcConsoleState.snapshot) {
        renderDiscordConsole(dcConsoleState.snapshot, false);
      } else {
        loadDiscordConsole(false);
      }
    });
    $id("dccPolicyPanel")?.addEventListener("change", async (e) => {
      const sel = e.target.closest("select.dcc-pol-sel");
      if (sel) {
        const gid = sel.dataset.gid;
        const field = sel.dataset.polField;
        const val = sel.value;
        if (!gid) return;
        const row = sel.closest(".dcc-pol-row");
        const gateSel = row?.querySelector('select[data-pol-field="gateMode"]');
        const lpSel = row?.querySelector('select[data-pol-field="listenPolicy"]');
        try {
          let payload = { guildId: gid };
          if (field === "gateMode" && val === "__inherit__") {
            payload.inherit = true;
          } else {
            payload.inherit = false;
            payload.gateMode = (gateSel && gateSel.value !== "__inherit__") ? gateSel.value : "mention";
            payload.listenPolicy = (lpSel && lpSel.value) ? lpSel.value : "context";
          }
          await window.api("/api/discord/server-policy", payload);
          const p = $id("dccPolicyPanel");
          if (p) p.innerHTML = "";
          await loadDiscordConsole(false);
        } catch (err) {
          alert("更新伺服器規則失敗：" + err.message);
        }
        return;
      }
      const chkAl = e.target.closest("#dccAllowModelAlChk");
      if (chkAl) {
        try {
          await window.api("/api/discord/config", { allowModelAllowlist: Boolean(chkAl.checked) });
        } catch (err) {
          alert("更新設定失敗：" + err.message);
        }
        return;
      }
      const sw = e.target.closest('input[data-al-act="toggle"]');
      if (sw) {
        const uid = sw.dataset.uid;
        if (!uid) return;
        try {
          await window.api("/api/discord/allowlist", { action: "toggle", userId: uid, enabled: Boolean(sw.checked) });
          const p = $id("dccPolicyPanel");
          if (p) p.innerHTML = "";
          await loadDiscordConsole(false);
        } catch (err) {
          alert("切換白名單狀態失敗：" + err.message);
        }
      }
    });
    $id("dccPolicyPanel")?.addEventListener("click", async (e) => {
      const addBtn = e.target.closest("#dccAlAddBtn");
      if (addBtn) {
        const uid = ($id("dccAlUidInp")?.value || "").trim();
        const name = ($id("dccAlNameInp")?.value || "").trim();
        if (!uid) {
          alert("請輸入 Discord 使用者 ID（15～22 位數字）");
          return;
        }
        try {
          await window.api("/api/discord/allowlist", { action: "add", userId: uid, name, reason: "使用者手動加入" });
          const p = $id("dccPolicyPanel");
          if (p) p.innerHTML = "";
          await loadDiscordConsole(false);
        } catch (err) {
          alert("加入互動白名單失敗：" + err.message);
        }
        return;
      }
      const actBtn = e.target.closest("button[data-al-act]");
      if (!actBtn) return;
      const act = actBtn.dataset.alAct;
      const uid = actBtn.dataset.uid;
      if (!uid) return;
      if (act === "remove" && !confirm("確定要從互動旁聽白名單移除此使用者嗎？")) return;
      try {
        await window.api("/api/discord/allowlist", { action: act, userId: uid });
        const p = $id("dccPolicyPanel");
        if (p) p.innerHTML = "";
        await loadDiscordConsole(false);
      } catch (err) {
        alert("管理白名單失敗：" + err.message);
      }
    });
    $id("dccMuteChBtn")?.addEventListener("click", async () => {
      const cid = dcConsoleState.selectedChannelId;
      if (!cid) return;
      const selCh = (dcConsoleState.snapshot?.channels || []).find((c) => c.id === cid);
      try {
        await window.api("/api/discord/channel/mute", { channelId: cid, muted: !Boolean(selCh?.muted) });
        await loadDiscordConsole(false);
      } catch (err) {
        alert("切換靜音失敗：" + err.message);
      }
    });
    $id("dccClearChHistBtn")?.addEventListener("click", async () => {
      const cid = dcConsoleState.selectedChannelId;
      if (!cid || !confirm("確定要清空這個頻道的對話記憶嗎？")) return;
      try {
        await window.api("/api/discord/clear-history", { channelId: cid });
        await loadDiscordConsole(false);
      } catch (err) {
        alert("清空失敗：" + err.message);
      }
    });
    $id("dccDirectorBar")?.addEventListener("click", async (e) => {
      if (!e.target.closest("#dccClearNotesBtn")) return;
      const cid = dcConsoleState.selectedChannelId;
      if (!cid) return;
      try {
        await window.api("/api/discord/director-note", { channelId: cid, clear: true });
        await loadDiscordConsole(false);
      } catch (err) {
        alert("清除悄悄話失敗：" + err.message);
      }
    });
    $id("dccDraftList")?.addEventListener("input", (e) => {
      const ta = e.target.closest("textarea[data-draft-id]");
      if (!ta) return;
      const did = ta.dataset.draftId;
      if (did) dcConsoleState.dirtyDrafts[did] = ta.value;
    });
    $id("dccDraftList")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-draft-act]");
      if (!btn) return;
      const act = btn.dataset.draftAct;
      const did = btn.dataset.draftId;
      if (!did) return;
      try {
        btn.disabled = true;
        if (act === "approve") {
          const card = btn.closest(".dcc-draft-card");
          const ta = card?.querySelector("textarea[data-draft-id]");
          const content = ta ? ta.value : undefined;
          await window.api("/api/discord/draft/approve", { draftId: did, content });
          delete dcConsoleState.dirtyDrafts[did];
        } else if (act === "reject") {
          await window.api("/api/discord/draft/reject", { draftId: did });
          delete dcConsoleState.dirtyDrafts[did];
        }
        await loadDiscordConsole(true);
      } catch (err) {
        alert("處理草稿失敗：" + err.message);
      } finally {
        btn.disabled = false;
      }
    });
    $id("dccFeed")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-msg-act]");
      if (!btn) return;
      const act = btn.dataset.msgAct;
      const cid = btn.dataset.cid || "";
      const mid = btn.dataset.mid || "";
      if (!cid || !mid) return;
      if (act === "delete") {
        if (!confirm("確定要從 Discord 收回（刪除）這則機器人訊息嗎？")) return;
        try {
          btn.disabled = true;
          await window.api("/api/discord/message/delete", { channelId: cid, messageId: mid });
          await loadDiscordConsole(false);
        } catch (err) {
          alert("收回訊息失敗：" + err.message);
          btn.disabled = false;
        }
        return;
      }
      if (act === "reply") {
        dcConsoleState.replyToId = mid;
        dcConsoleState.replyToLabel = `${btn.dataset.author || "使用者"} (#${mid.slice(-6)})`;
        const sel = $id("dccTargetChannelSel");
        if (sel && cid) sel.value = cid;
        setConsoleComposerTab("speak");
        $id("dccComposerInput")?.focus();
        return;
      }
      if (act === "edit") {
        const row = btn.closest(".dcc-msg");
        const bodyEl = row?.querySelector(".dcc-msg-body");
        if (!row || !bodyEl) return;
        const origText = bodyEl.textContent || "";
        dcConsoleState.editingMsgId = mid;
        bodyEl.innerHTML = `<div class="dcc-inline-edit">`
          + `<textarea class="dcc-draft-ta" rows="3">${escapeHtmlSafe(origText)}</textarea>`
          + `<div class="dcc-inline-edit-btns">`
          + `<button type="button" class="dcc-mini-btn" data-edit-act="cancel">取消</button>`
          + `<button type="button" class="dcc-mini-btn is-ok" data-edit-act="save">💾 儲存修改</button>`
          + `</div></div>`;
        const ta = bodyEl.querySelector("textarea");
        ta?.focus();
        bodyEl.querySelector('[data-edit-act="cancel"]')?.addEventListener("click", () => {
          dcConsoleState.editingMsgId = "";
          loadDiscordConsole(false);
        });
        bodyEl.querySelector('[data-edit-act="save"]')?.addEventListener("click", async () => {
          const nextTxt = String(ta?.value || "").trim();
          if (!nextTxt) return alert("內容不可為空");
          try {
            await window.api("/api/discord/message/edit", { channelId: cid, messageId: mid, content: nextTxt });
            dcConsoleState.editingMsgId = "";
            await loadDiscordConsole(false);
          } catch (err) {
            alert("編輯訊息失敗：" + err.message);
          }
        });
      }
    });
    document.querySelectorAll(".dcc-comp-tab").forEach((tabBtn) => {
      tabBtn.addEventListener("click", () => setConsoleComposerTab(tabBtn.dataset.tab || "speak"));
    });
    $id("dccClearReplyBtn")?.addEventListener("click", () => {
      dcConsoleState.replyToId = "";
      dcConsoleState.replyToLabel = "";
      renderReplyPill();
    });
    $id("dccAttachBtn")?.addEventListener("click", () => $id("dccAttachInput")?.click());
    $id("dccAttachInput")?.addEventListener("change", (e) => {
      const f = e.target?.files?.[0];
      if (f) attachFileToComposer(f);
      e.target.value = "";
    });
    $id("dccClearAttachBtn")?.addEventListener("click", () => {
      dcConsoleState.pendingAttachment = null;
      renderAttachPill();
    });
    $id("dccComposerInput")?.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const it of items) {
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) {
            e.preventDefault();
            attachFileToComposer(f);
            break;
          }
        }
      }
    });
    const submitConsoleComposer = async () => {
      const sel = $id("dccTargetChannelSel");
      const ta = $id("dccComposerInput");
      const btn = $id("dccSendBtn");
      const cid = String(sel?.value || dcConsoleState.selectedChannelId || "").trim();
      const text = String(ta?.value || "").trim();
      const att = dcConsoleState.composerTab === "speak" ? dcConsoleState.pendingAttachment : null;
      if (!cid) return alert("請先選擇目標頻道！");
      if (!text && !att) return;
      try {
        if (btn) btn.disabled = true;
        if (dcConsoleState.composerTab === "director") {
          const persist = Boolean($id("dccPersistChk")?.checked);
          await window.api("/api/discord/director-note", { channelId: cid, note: text, persist });
          if (ta) ta.value = "";
          if (dcConsoleState.selectedChannelId !== cid) dcConsoleState.selectedChannelId = cid;
        } else {
          await window.api("/api/discord/send", {
            channelId: cid,
            content: text,
            replyToId: dcConsoleState.replyToId || "",
            attachment: att || undefined,
          });
          if (ta) ta.value = "";
          dcConsoleState.replyToId = "";
          dcConsoleState.replyToLabel = "";
          dcConsoleState.pendingAttachment = null;
          renderReplyPill();
          renderAttachPill();
        }
        await loadDiscordConsole(true);
      } catch (err) {
        alert("送出失敗：" + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    };
    $id("dccSendBtn")?.addEventListener("click", submitConsoleComposer);
    $id("dccComposerInput")?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        submitConsoleComposer();
      }
    });

  }

  async function initTopbarState() {
    try {
      const dcRes = await window.api("/api/discord/config");
      if (dcRes && dcRes.ok) {
        cachedDiscordConfig = dcRes;
        syncTopbarDcButton(dcRes);
      }
    } catch {}
  }

  function handleSse(msg) {
    if (msg && msg.type === "discord_update" && msg.payload) {
      cachedDiscordConfig = msg.payload;
      syncTopbarDcButton(msg.payload);
      if ($id("uiSettingsModal")?.classList.contains("show")) renderDiscordCard(msg.payload);
      if (dcConsoleState.open) scheduleConsoleRefresh();
      return true;
    }
    return false;
  }

  window.DiscordSettingsUI = {
    bindEvents: bindDiscordEvents,
    initTopbarState,
    loadDiscordConfig,
    openDiscordConsole,
    closeDiscordConsole,
    isConsoleOpen: () => Boolean(dcConsoleState.open),
    syncTopbarDcButton,
    handleSse,
  };
})();
