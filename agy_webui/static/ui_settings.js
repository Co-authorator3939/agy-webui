/* AGY WebUI — Settings Gear (Module Feature Flags + UI Theme) & Compact Sidebar Dock
 * Pure vanilla JS, zero external dependencies, Win10-safe emojis only (< U+1FA70).
 */
(function () {
  "use strict";

  const $id = (id) => document.getElementById(id);
  const LS_KEYS = {
    QUOTA_EXPANDED: "agy_webui_quota_expanded",
    PROFILE_CACHE: "agy_webui_profile_ui_cache",
  };

  const ALWAYS_ON_CORE_KEYS = new Set(["quoteAnnotator", "chatRuler", "emojiPicker"]);

  const MODULE_GROUPS = [
    {
      id: "core_ext",
      title: "⚡ 零外部依賴 · 開箱即用",
      hint: "純 Python 內建，Windows 免裝任何外掛",
    },
    {
      id: "ext_deps",
      title: "🔌 需外部軟體或本地模型",
      hint: "Windows 未預附、壓縮檔未內附，依本機環境開啟",
    },
    {
      id: "community",
      title: "🐾 多 Agent 討論室與角色互動",
      hint: "多角色協作、1對1私訊與懸浮小窗",
    },
  ];

  const MODULE_META = [
    // Group 1: Zero external dependency extensions
    {
      key: "analytics",
      group: "core_ext",
      icon: "📊",
      neutralName: "額度與數據分析",
      catName: "數據星象",
      desc: "週額度帳本、每 1% 偷啃對照表、思考/輸出比例與模型選用建議",
      tag: "免裝推薦",
      tagTone: "ok",
      view: "analytics",
    },
    {
      key: "bgTasksDock",
      group: "core_ext",
      icon: "🛰️",
      neutralName: "後台任務與本機程序監視窗",
      catName: "後台任務與本機程序監視窗",
      desc: "右側懸浮衛星監視窗：追蹤活躍 ACP／子代理／MCP 任務、檢視並安全強殺本機程序、快速執行排程",
      tag: "預設開啟",
      tagTone: "ok",
      view: null,
    },
    {
      key: "handoffQueue",
      group: "core_ext",
      icon: "📬",
      neutralName: "頂部跨端委託單",
      catName: "頂部跨端委託單",
      desc: "頂部 MCP 跨端協作派工板（掃描 handoff 目錄、領單與驗收，預設關閉）",
      view: null,
    },
    {
      key: "memory",
      group: "core_ext",
      icon: "🌌",
      neutralName: "知識記憶庫",
      catName: "記憶星海",
      desc: "3D 記憶星圖、長期事實圖譜、送出時帶入記憶勾選與 AutoDream 自動整理",
      view: "memory",
    },
    {
      key: "scheduler",
      group: "core_ext",
      icon: "⏰",
      neutralName: "排程與早報",
      catName: "排程與早報",
      desc: "定時任務管理、免費 RSS 早報與 GitHub Releases 版本追蹤",
      view: "schedules",
    },
    {
      key: "ops",
      group: "core_ext",
      icon: "🖥️",
      neutralName: "系統總覽",
      catName: "系統總覽",
      desc: "0 額度節點健康探測、24h 排程衝突防撞與磁碟容量巡檢（可選偵測 Chrome CDP）",
      view: "ops",
    },
    // Group 2: External software / local model required
    {
      key: "videoPrep",
      group: "ext_deps",
      icon: "🎬",
      neutralName: "影片抽幀與語音預處理",
      catName: "影片抽幀與語音預處理",
      desc: "上傳影片自動抽幀與音訊前處理；需另外安裝 ffmpeg（選配 sherpa-onnx 離線語音模型，未裝時音軌自動走雲端）",
      depKind: "videoPrep",
      view: null,
    },
    {
      key: "localLlm",
      group: "ext_deps",
      icon: "🏠",
      neutralName: "本地 OpenAI 模型",
      catName: "本地 GPU 模型 (Strata)",
      desc: "連接本機或局網 llama.cpp / Ollama / LM Studio，提供側欄狀態卡與 0 雲端額度對話",
      depKind: "localLlm",
      view: null,
    },
    {
      key: "localExplain",
      group: "ext_deps",
      icon: "🔎",
      neutralName: "本地隨堂解惑 × 免費聯網查證",
      catName: "隨堂解惑 × 免費聯網查證",
      desc: "反白片段呼叫本地模型秒解惑，遇不確定詞彙自動免費聯網追搜查證（0 雲端額度）",
      tag: "需本地模型",
      requires: ["localLlm"],
      view: null,
    },
    // Group 3: Multi-agent social & personas
    {
      key: "personas",
      group: "community",
      icon: "🎭",
      neutralName: "角色檔案館",
      catName: "靈魂檔案館 & 每日工作筆記",
      desc: "多角色人設、專屬日誌小屋與便利貼系統",
      view: "personas",
    },
    {
      key: "chatrooms",
      group: "community",
      icon: "☕",
      neutralName: "多 Agent 討論室 & 1對1私訊",
      catName: "綜合討論室 & 1對1熱快取私訊",
      desc: "多模型群聊、角色互聊與支援短聊熱快取的 1 對 1 私訊討論室",
      view: null,
    },
    {
      key: "chatDock",
      group: "community",
      icon: "💬",
      neutralName: "懸浮聊天小窗 & 頭像氣泡",
      catName: "助手空間懸浮小窗 & 頭像氣泡",
      desc: "Messenger 式無限多窗自由拖曳縮放、標題快捷選單與右上角氣泡收納",
      tag: "需討論室或角色",
      requiresAny: ["chatrooms", "personas"],
      view: null,
    },
  ];

  const DEFAULT_MODULES = {
    analytics: true,
    bgTasksDock: true,
    handoffQueue: false,
    memory: false,
    scheduler: false,
    ops: false,
    videoPrep: false,
    localLlm: false,
    localExplain: false,
    personas: false,
    chatrooms: false,
    chatDock: false,
  };

  const MINIMAL_MODULES = {
    analytics: true,
    bgTasksDock: true,
    handoffQueue: false,
    memory: false,
    scheduler: false,
    ops: false,
    videoPrep: false,
    localLlm: false,
    localExplain: false,
    personas: false,
    chatrooms: false,
    chatDock: false,
  };

  const DEV_MODULES = {
    analytics: true,
    bgTasksDock: true,
    handoffQueue: true,
    memory: true,
    scheduler: true,
    ops: true,
    videoPrep: false,
    localLlm: false,
    localExplain: false,
    personas: false,
    chatrooms: false,
    chatDock: false,
  };

  const FULL_MODULES = {
    analytics: true,
    bgTasksDock: true,
    handoffQueue: true,
    memory: true,
    scheduler: true,
    ops: true,
    videoPrep: true,
    localLlm: true,
    localExplain: true,
    personas: true,
    chatrooms: true,
    chatDock: true,
  };

  const uiState = {
    uiTheme: "neutral",
    modules: { ...DEFAULT_MODULES },
    envDeps: null,
    hasCustomProfile: false,
    quotaExpanded: localStorage.getItem(LS_KEYS.QUOTA_EXPANDED) === "1",
    logCount: 0,
    logUnreadErr: 0,
    lastLogLine: "等待連線...",
    acpConnected: false,
    saving: false,
    eventsBound: false,
  };

  function setTabLabel(viewName, text) {
    const btn = document.querySelector(`.view-tab[data-view="${viewName}"]`);
    if (!btn) return;
    // Preserve child indicator dots (<span class="tab-dot">)
    let textNode = null;
    for (const node of btn.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        textNode = node;
        break;
      }
    }
    if (textNode) {
      textNode.textContent = text + (btn.querySelector(".tab-dot") ? " " : "");
    } else {
      btn.insertBefore(document.createTextNode(text + " "), btn.firstChild);
    }
  }

  function applyThemeCopy(theme) {
    const isCat = theme === "cat_studio";
    document.body.classList.toggle("theme-cat-studio", isCat);
    document.body.classList.toggle("theme-neutral", !isCat);
    const isClaudeWb = typeof window.getWorkbenchMode === "function" && window.getWorkbenchMode() === "claude";
    if (!isClaudeWb) {
      document.title = isCat
        ? "AGY WebUI · AI 助手指揮艦橋 × 數據星象工作台"
        : "AGY WebUI · Antigravity CLI 工作台";

      const brandTitle = $id("brandTitleText");
      if (brandTitle) brandTitle.textContent = isCat ? "AGY 指揮艦橋" : "AGY 工作台";
    }

    setTabLabel("memory", isCat ? "🌌 記憶星海" : "🌌 記憶庫");
    setTabLabel("personas", isCat ? "🎭 靈魂檔案館" : "🎭 角色檔案");
    setTabLabel("analytics", isCat ? "📊 數據星象" : "📊 數據額度");

    const anTitle = document.querySelector("#analyticsView .an-topbar h2");
    if (anTitle) {
      anTitle.textContent = isCat ? "📊 AI 助手星象數據總覽中心" : "📊 額度與用量分析中心";
    }
    const mvTitle = document.querySelector(".amv-title");
    if (mvTitle) {
      mvTitle.textContent = isCat ? "⚡ 各模型省額度對照 & 選模型指南" : "⚡ 各模型省額度對照 & 選用指南";
    }
    const dockLbl = document.querySelector("#chatDockBtn .cd-top-lbl");
    if (dockLbl) dockLbl.textContent = isCat ? "助手空間" : "訊息";
    const dockTitle = document.querySelector("#chatDockPanel .cdp-title");
    if (dockTitle) dockTitle.textContent = isCat ? "🐾 助手空間訊息中心" : "💬 頻道與訊息中心";
    const dockFullBtn = $id("cdPanelOpenFullBtn");
    if (dockFullBtn) dockFullBtn.textContent = isCat ? "↗ 切換至助手空間全頁" : "↗ 切換至討論室全頁";
  }

  function applyModules(mods, theme) {
    const raw = mods && typeof mods === "object" ? mods : {};
    const m = { ...DEFAULT_MODULES, ...raw };
    if (!("localExplain" in raw) && m.localLlm) m.localExplain = true;
    if (!("chatDock" in raw) && m.chatrooms) m.chatDock = true;
    uiState.modules = m;
    if (theme) uiState.uiTheme = theme;

    // 1. Toggle topbar view tabs
    for (const item of MODULE_META) {
      if (!item.view) continue;
      const tab = document.querySelector(`.view-tab[data-view="${item.view}"]`);
      if (tab) tab.style.display = m[item.key] ? "" : "none";
    }

    // 2. Toggle local LLM sidebar card & quick-new button
    const localField = $id("localProviderField");
    if (localField) localField.style.display = m.localLlm ? "" : "none";
    const localBtn = $id("newLocalSessBtn");
    if (localBtn) localBtn.style.display = m.localLlm ? "" : "none";

    // 3. Body classes for dynamic UI sections & feature flags
    document.body.classList.toggle("mod-off-personas", !m.personas);
    document.body.classList.toggle("mod-off-chatrooms", !m.chatrooms);
    document.body.classList.toggle("mod-off-localllm", !m.localLlm);
    document.body.classList.toggle("mod-off-localexplain", !(m.localLlm && m.localExplain));
    document.body.classList.toggle("mod-off-memory", !m.memory);
    document.body.classList.toggle("mod-off-chatdock", !(m.chatDock && (m.chatrooms || m.personas)));
    document.body.classList.toggle("mod-off-videoprep", !m.videoPrep);
    document.body.classList.toggle("mod-off-bgtasksdock", !m.bgTasksDock);
    document.body.classList.toggle("mod-off-handoffqueue", !m.handoffQueue);

    if (!m.handoffQueue && window.HandoffQueueUI?.close) {
      window.HandoffQueueUI.close();
    }
    if (!m.bgTasksDock && window.AgyBgTasksDock?.close) {
      window.AgyBgTasksDock.close();
    }

    if (!(m.chatDock && (m.chatrooms || m.personas)) && window.ChatDockUI?.closePanel) {
      window.ChatDockUI.closePanel();
    }

    // 4. If user is currently on a disabled view, smoothly switch back to Chat
    const activeTab = document.querySelector(".view-tab.active");
    if (activeTab && activeTab.style.display === "none") {
      const chatTab = document.querySelector('.view-tab[data-view="chat"]');
      if (chatTab) chatTab.click();
    }

    // 5. Update theme copy
    applyThemeCopy(uiState.uiTheme);

    // 6. Update badge on settings gear
    const enabledCount = MODULE_META.filter((it) => Boolean(m[it.key])).length;
    const gearBtn = $id("uiSettingsBtn");
    if (gearBtn) {
      gearBtn.title = `工作台設定與模組開關（已啟用 ${enabledCount}/${MODULE_META.length} 個擴充模組）`;
    }

    // 7. Cache locally for instant next-load paint
    try {
      localStorage.setItem(
        LS_KEYS.PROFILE_CACHE,
        JSON.stringify({ uiTheme: uiState.uiTheme, modules: uiState.modules })
      );
    } catch {}
  }

  function isLocalLlmOnline() {
    const lp = window.state?.localProvider;
    if (lp && lp.config?.enabled !== false && lp.online) return true;
    const card = $id("localProviderCard");
    if (card && (card.classList.contains("is-online") || card.querySelector(".local-dot.on"))) return true;
    return Boolean(uiState.localOnline);
  }

  function buildDepsSummaryBarHtml() {
    const deps = uiState.envDeps;
    if (!deps) return "";
    const localOn = isLocalLlmOnline();
    const pills = [
      {
        ok: Boolean(deps.ffmpegReady),
        opt: false,
        text: deps.ffmpegReady ? "✓ ffmpeg" : "⚠ 缺 ffmpeg",
        tip: deps.ffmpegReady
          ? "已偵測 ffmpeg / ffprobe，可直接使用影片抽幀與轉檔預處理。"
          : "Windows 未預附、壓縮檔未內附。若需影片抽幀，請執行：winget install Gyan.FFmpeg",
      },
      {
        ok: Boolean(deps.asrReady),
        opt: true,
        text: deps.asrReady
          ? `✓ 離線語音模型 (${deps.asrModelCount})`
          : deps.sherpaOnnx
          ? "○ 語音模型未下載（選配）"
          : "○ 缺 sherpa-onnx（選配）",
        tip: deps.asrReady
          ? "已就緒本機 CPU 離線語音辨識（0 雲端額度）。"
          : "選配：pip install sherpa-onnx 並下載 SenseVoice/FireRed 模型；未裝時仍可純抽幀並退回雲端音軌。",
      },
      {
        ok: Boolean(deps.rapidocr),
        opt: true,
        text: deps.rapidocr ? "✓ RapidOCR (PP-OCRv6)" : "○ 缺 rapidocr（選配）",
        tip: deps.rapidocr
          ? "已偵測 rapidocr，影片純 CPU 畫面 OCR 專有名詞校正（0 顯存）已就緒。"
          : "選配：pip install rapidocr Pillow；未裝時自動略過畫面 OCR，不影響影片總覽圖與語音聽寫。",
      },
      {
        ok: Boolean(deps.rg),
        opt: true,
        text: deps.rg ? "✓ rg (ripgrep)" : "○ 缺 rg（選配）",
        tip: deps.rg
          ? "已偵測系統 ripgrep，CLI 與 Agent 高速全文檢索已就緒。"
          : "Windows 未預附。若需加速大型專案全文搜尋，可執行：winget install BurntSushi.ripgrep.MSVC",
      },
      {
        ok: localOn,
        opt: true,
        text: localOn ? "✓ 本地模型在線" : "○ 本地模型未連線",
        tip: localOn
          ? "已連線至本地 OpenAI v1 推論伺服器（0 雲端額度）。"
          : "選配：可另裝 llama.cpp / Ollama / LM Studio 以啟用 0 雲端額度本地對話與隨堂解惑。",
      },
    ];
    return `<div class="uis-deps-bar">`
      + `<div class="uis-deps-hd"><span>🔍 本機外部依賴偵測</span><span class="uis-deps-sub">非 Windows 預附 · 壓縮檔未內附（滑過看安裝方式）</span></div>`
      + `<div class="uis-deps-pills">`
      + pills.map((p) => {
          const cls = p.ok ? "is-ok" : p.opt ? "is-opt" : "is-miss";
          return `<span class="uis-dep-pill ${cls}" title="${escapeHtmlSafe(p.tip)}">${escapeHtmlSafe(p.text)}</span>`;
        }).join("")
      + `</div></div>`;
  }

  function buildModuleTagsHtml(item, missingReq) {
    const tags = [];
    const deps = uiState.envDeps;
    if (item.depKind === "videoPrep") {
      if (deps) {
        tags.push(
          deps.ffmpegReady
            ? `<span class="uis-mod-tag is-ok" title="已偵測本機 ffmpeg / ffprobe">✓ ffmpeg</span>`
            : `<span class="uis-mod-tag is-warn" title="需另外安裝：winget install Gyan.FFmpeg">需裝 ffmpeg</span>`
        );
        tags.push(
          deps.asrReady
            ? `<span class="uis-mod-tag is-ok" title="已就緒離線語音模型">✓ 語音模型</span>`
            : `<span class="uis-mod-tag is-opt" title="選配 pip install sherpa-onnx；未裝時仍可純抽幀">選配語音模型</span>`
        );
      } else {
        tags.push(`<span class="uis-mod-tag is-warn">需裝 ffmpeg</span>`);
      }
    } else if (item.depKind === "localLlm") {
      tags.push(
        isLocalLlmOnline()
          ? `<span class="uis-mod-tag is-ok">✓ 已連線</span>`
          : `<span class="uis-mod-tag is-opt">需 llama.cpp / Ollama</span>`
      );
    } else if (item.tag) {
      const cls = missingReq ? "is-warn" : item.tagTone === "ok" ? "is-ok" : "";
      tags.push(`<span class="uis-mod-tag${cls ? " " + cls : ""}">${escapeHtmlSafe(item.tag)}</span>`);
    }
    return tags.join("");
  }

  function renderSettingsModal() {
    const isCat = uiState.uiTheme === "cat_studio";
    const themeBtns = document.querySelectorAll("#uiSettingsModal .uis-theme-opt");
    themeBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.theme === uiState.uiTheme);
    });

    const list = $id("uisModuleList");
    if (list) {
      let html = buildDepsSummaryBarHtml();
      for (const grp of MODULE_GROUPS) {
        const grpItems = MODULE_META.filter((it) => it.group === grp.id);
        if (!grpItems.length) continue;
        const onCnt = grpItems.filter((it) => Boolean(uiState.modules[it.key])).length;
        html += `<div class="uis-mod-group">`
          + `<div class="uis-mod-group-hd"><span>${escapeHtmlSafe(grp.title)}</span>`
          + `<span class="uis-mod-group-hint">${escapeHtmlSafe(grp.hint)} · ${onCnt}/${grpItems.length}</span></div>`;
        for (const item of grpItems) {
          const on = Boolean(uiState.modules[item.key]);
          const title = isCat ? item.catName : item.neutralName;
          const missingReq = (item.requires && !item.requires.every((r) => uiState.modules[r]))
            || (item.requiresAny && !item.requiresAny.some((r) => uiState.modules[r]))
            || (item.depKind === "videoPrep" && uiState.envDeps && !uiState.envDeps.ffmpegReady);
          const tagHtml = buildModuleTagsHtml(item, missingReq);
          html += `
            <label class="uis-mod-row ${on ? "is-on" : ""}${on && missingReq ? " is-dep-off" : ""}">
              <div class="uis-mod-info">
                <div class="uis-mod-name"><span>${item.icon}</span> <strong>${escapeHtmlSafe(title)}</strong>${tagHtml}</div>
                <div class="uis-mod-desc">${escapeHtmlSafe(item.desc)}</div>
              </div>
              <span class="uis-switch">
                <input type="checkbox" data-mod="${item.key}" ${on ? "checked" : ""} />
                <span class="uis-slider"></span>
              </span>
            </label>`;
        }
        html += `</div>`;
      }
      list.innerHTML = html;
    }

    const foot = $id("uisProfileFoot");
    if (foot) {
      foot.textContent = uiState.hasCustomProfile
        ? "🛡️ 已連接本機 data/profile.json：所有模組開關皆自動保存，分享或核心升級時絕不覆蓋。"
        : "🛡️ 目前使用分享版精簡預設（純零外部依賴）：調整任一開關將自動建立 data/profile.json 供本機專屬保存。";
    }
  }

  function escapeHtmlSafe(s) {
    if (typeof window.escapeHtml === "function") return window.escapeHtml(s);
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function saveUiPatch(patch) {
    if (uiState.saving) return;
    uiState.saving = true;
    const prevTheme = uiState.uiTheme;
    const prevMods = { ...uiState.modules };
    // Optimistic instant apply
    applyModules(
      patch.modules ? { ...uiState.modules, ...patch.modules } : uiState.modules,
      patch.uiTheme || uiState.uiTheme
    );
    renderSettingsModal();
    try {
      const res = await window.api("/api/profile/ui", patch);
      if (res && res.ok) {
        uiState.hasCustomProfile = Boolean(res.hasCustomProfile);
        if (res.envDeps) uiState.envDeps = res.envDeps;
        applyModules(res.modules, res.uiTheme);
        renderSettingsModal();
      }
    } catch (e) {
      applyModules(prevMods, prevTheme);
      renderSettingsModal();
      if (window.log) window.log("[settings] 儲存模組設定失敗: " + e.message);
    } finally {
      uiState.saving = false;
    }
  }

  let cachedSharedSkillsDir = "";
  let cachedGapiConfig = null;
  function safeHttpUrl(raw) {
    const s = String(raw || "").trim();
    return /^https?:\/\//i.test(s) ? s : "";
  }

  const GAPI_CAT_META = [
    { id: "38f", icon: "⚡", name: "Gemini 3.8 Flash", model: "gemini-3.8-flash", tier: "free", tierText: "免費 20次/天" },
    { id: "4h", icon: "💙", name: "Gemini 4 Hydrogen", model: "gemini-4-hydrogen", tier: "free", tierText: "免費 20次/天" },
    { id: "4a", icon: "❤️", name: "Gemini 4 Argon", model: "gemini-4-argon", tier: "paid", tierText: "需綁卡 (~1.8元/篇)" },
    { id: "4c", icon: "💎", name: "Gemini 4 Carbon", model: "gemini-4-carbon", tier: "paid", tierText: "需綁卡付費" },
    { id: "4n", icon: "💜", name: "Gemini 4 Neon", model: "gemini-4-neon", tier: "paid", tierText: "需綁卡付費" },
  ];

  function renderGeminiApiCard(cfg) {
    if (!cfg) return;
    cachedGapiConfig = cfg;
    const badge = $id("uisGapiStatus");
    const keyInp = $id("uisGapiKeyInput");
    const clearBtn = $id("uisGapiClearBtn");
    const msgEl = $id("uisGapiTestMsg");
    const listEl = $id("uisGapiCatList");

    const hasKey = Boolean(cfg.hasApiKey);
    const ready = Boolean(cfg.ready);
    if (badge) {
      badge.textContent = ready ? "✓ 已啟用" : hasKey ? "已存金鑰（停用）" : "尚未設定";
      badge.className = "uis-gapi-badge " + (ready ? "is-ok" : "is-idle");
    }
    if (keyInp && document.activeElement !== keyInp) {
      keyInp.value = "";
      keyInp.placeholder = hasKey
        ? `已儲存金鑰：${cfg.apiKeyMasked || "AIza••••••••"}（如需更換再貼新金鑰）`
        : "貼上 AIza 開頭的 Google AI Studio API Key…";
    }
    if (clearBtn) clearBtn.style.display = hasKey ? "" : "none";

    const byModel = (cfg.dailyUsage && cfg.dailyUsage.byModel) || {};
    const lt = cfg.lastTest;
    if (msgEl) {
      if (lt && lt.ok) {
        const ping = lt.ping || {};
        const pingTxt = ping.ok
          ? `實測 ${ping.model} 回覆「${ping.reply || "好"}」(${ping.elapsedSec || 0}s)`
          : ping.error
          ? `列表正常，但試發失敗：${ping.error}`
          : `已偵測 ${lt.totalModels || 0} 個可用模型`;
        msgEl.innerHTML = `<span style="color:#6ee7b7">✓ 連線成功（${escapeHtmlSafe(lt.testedAt || "")}）</span>· ${escapeHtmlSafe(pingTxt)}`;
      } else if (lt && lt.error) {
        msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ 測試失敗：${escapeHtmlSafe(lt.error)}</span>`;
      } else if (hasKey) {
        msgEl.textContent = "已儲存本機金鑰！可點「🧪 測試」確認通道暢通，再勾選下方要改走 AI Studio 的AI 助手。";
      } else {
        msgEl.textContent = "貼上免費 API Key 後，⚡ Gemini 3.8 Flash與 💙 Gemini 4 Hydrogen每天各有 20 次免費額度，寫日記與助手空間聊天完全不扣 Antigravity 週額度。";
      }
    }

    if (listEl) {
      const routes = cfg.catRoutes || {};
      const mMap = cfg.modelMap || {};
      listEl.innerHTML = GAPI_CAT_META.map((c) => {
        const on = Boolean(routes[c.id]);
        const mid = mMap[c.id] || c.model;
        const used = Number((byModel[mid] && byModel[mid].requests) || 0);
        const usageStr = c.tier === "free" ? `今日 ${used}/20` : (used > 0 ? `今日 ${used} 次` : "");
        return `
          <label class="uis-gapi-row ${on && ready ? "is-active" : ""}">
            <div class="uis-gapi-row-left">
              <span class="uis-gapi-cat">${c.icon} <strong>${escapeHtmlSafe(c.name)}</strong></span>
              <code class="uis-gapi-mid">${escapeHtmlSafe(mid)}</code>
              <span class="uis-gapi-tier ${c.tier === "free" ? "is-free" : "is-paid"}">${escapeHtmlSafe(c.tierText)}</span>
              ${usageStr ? `<span class="uis-gapi-usage">${escapeHtmlSafe(usageStr)}</span>` : ""}
            </div>
            <span class="uis-switch">
              <input type="checkbox" data-gapi-cat="${c.id}" ${on ? "checked" : ""} />
              <span class="uis-slider"></span>
            </span>
          </label>`;
      }).join("");
    }
  }

  async function loadGeminiApiConfig() {
    try {
      const res = await window.api("/api/gemini-api/config");
      if (res && res.ok) renderGeminiApiCard(res);
    } catch {}
  }

  async function loadCliEnhancements() {
    const presetSel = $id("uisCompactPreset");
    const customInp = $id("uisCompactCustom");
    const hintEl = $id("uisCompactHint");
    const pathEl = $id("uisSkillsPath");
    const listEl = $id("uisSkillsList");
    try {
      const [setRes, skRes] = await Promise.all([
        window.api("/api/settings").catch(() => null),
        window.api("/api/skills/list").catch(() => null),
      ]);
      const ov = String(setRes?.settings?.autoCompactOverride || "").trim().toUpperCase();
      if (hintEl) hintEl.textContent = ov ? `目前設定：${ov}` : "跟隨模型預設";
      const sbChk = $id("uisAcpSandboxChk");
      const dirsEl = $id("uisAcpExtraDirs");
      const rtHint = $id("uisAcpRuntimeHint");
      const sbOn = Boolean(setRes?.settings?.acpSandbox);
      const extraDirs = Array.isArray(setRes?.settings?.acpExtraDirs) ? setRes.settings.acpExtraDirs : [];
      if (sbChk) sbChk.checked = sbOn;
      if (dirsEl) dirsEl.value = extraDirs.join("\n");
      if (rtHint) {
        const parts = [];
        if (sbOn) parts.push("沙盒開啟");
        if (extraDirs.length) parts.push(`+${extraDirs.length} 資料夾`);
        rtHint.textContent = parts.length ? parts.join(" · ") : "標準模式";
      }
      if (presetSel) {
        const known = ["", "70%", "80%", "85%", "300K", "400K"];
        if (known.includes(ov)) {
          presetSel.value = ov;
          if (customInp) customInp.style.display = "none";
        } else {
          presetSel.value = "__custom";
          if (customInp) {
            customInp.value = ov;
            customInp.style.display = "";
          }
        }
      }
      if (skRes && skRes.ok) {
        cachedSharedSkillsDir = skRes.sharedDir || "~/.agents/skills";
        if (pathEl) {
          pathEl.textContent = `📁 ${cachedSharedSkillsDir}${skRes.sharedDirExists ? "（已就緒）" : "（尚未建立）"}`;
        }
        if (listEl) {
          const items = Array.isArray(skRes.skills) ? skRes.skills : [];
          if (!items.length) {
            listEl.innerHTML = `<div class="uis-skills-empty">尚未偵測到自訂技能。將含 <code>SKILL.md</code> 的資料夾放入上方共用目錄，AGY CLI、Codex、DSH 皆可自動共用！</div>`;
          } else {
            listEl.innerHTML = items
              .map((s) => `<div class="uis-skill-pill" title="${escapeHtmlSafe(s.description || s.path)}">`
                + `<span class="uis-sk-scope">${escapeHtmlSafe(s.scope === "shared" ? "共用" : s.scope === "personal" ? "個人" : "專案")}</span>`
                + `<strong>${escapeHtmlSafe(s.name)}</strong>`
                + `</div>`)
              .join("");
          }
        }
      }
    } catch {}
  }

  function openSettingsModal() {
    renderSettingsModal();
    $id("uiSettingsModal")?.classList.add("show");
    loadGeminiApiConfig();
    window.DiscordSettingsUI?.loadDiscordConfig?.();
    loadCliEnhancements();
    // Refresh live external dependency detection & cached local LLM status when settings open
    Promise.all([
      window.api("/api/profile/ui").catch(() => null),
      window.api("/api/local/status?probe=0").catch(() => null),
    ]).then(([profRes, locRes]) => {
      let dirty = false;
      if (profRes && profRes.ok && profRes.envDeps) {
        uiState.envDeps = profRes.envDeps;
        dirty = true;
      }
      if (locRes && typeof locRes === "object") {
        const on = Boolean(locRes.online && locRes.config?.enabled !== false);
        if (window.state) window.state.localProvider = locRes;
        if (uiState.localOnline !== on) {
          uiState.localOnline = on;
          dirty = true;
        }
      }
      if (dirty && $id("uiSettingsModal")?.classList.contains("show")) renderSettingsModal();
    }).catch(() => {});
  }

  function closeSettingsModal() {
    $id("uiSettingsModal")?.classList.remove("show");
  }

  /* ==================== Compact Quota Dock ==================== */
  function fmtPctShort(v) {
    if (typeof v !== "number" || Number.isNaN(v)) return "--";
    return v >= 99.95 ? "100%" : v.toFixed(0) + "%";
  }

  function pctClass(v) {
    if (typeof v !== "number") return "";
    return v < 20 ? "low" : v < 50 ? "mid" : "";
  }

  function renderCompactQuota(data) {
    const mini = $id("quotaMiniBar");
    const dock = $id("quotaDock");
    if (!mini || !dock) return;
    dock.classList.toggle("expanded", uiState.quotaExpanded);
    const chevron = $id("quotaExpandBtn");
    if (chevron) chevron.textContent = uiState.quotaExpanded ? "▴" : "▾";

    const groups = data && Array.isArray(data.groups) ? data.groups : [];
    if (!groups.length) {
      mini.innerHTML = `<span class="qm-empty">讀取額度中…</span>`;
      return;
    }

    const pills = [];
    for (const g of groups) {
      const name = String(g.name || "");
      let tag = "Pool";
      let tone = "gem";
      if (/gemini/i.test(name) && !/argon/i.test(name)) {
        tag = "Gemini";
        tone = "gem";
      } else if (/claude/i.test(name)) {
        tag = "Claude";
        tone = "cla";
      } else if (/argon/i.test(name)) {
        tag = "Argon";
        tone = "arg";
      } else {
        tag = name.slice(0, 7);
      }

      const buckets = Array.isArray(g.buckets) ? g.buckets : [];
      const wk = buckets.find((b) => b.window === "weekly") || buckets[0];
      const h5 = buckets.find((b) => b.window === "5h") || buckets[1];
      const wkPct = typeof wk?.remainingPct === "number" ? wk.remainingPct : null;
      const h5Pct = typeof h5?.remainingPct === "number" ? h5.remainingPct : null;
      const minPct = Math.min(wkPct ?? 100, h5Pct ?? 100);
      const alertCls = minPct < 20 ? "is-low" : minPct < 45 ? "is-mid" : "";

      const wkW = Math.max(0, Math.min(100, wkPct ?? 0));
      const h5W = Math.max(0, Math.min(100, h5Pct ?? 0));

      pills.push(`
        <div class="qm-chip tone-${tone} ${alertCls}" title="${escapeHtmlSafe(name)}：週 ${wkPct !== null ? wkPct.toFixed(1) + "%" : "--"} / 5h ${h5Pct !== null ? h5Pct.toFixed(1) + "%" : "--"}（點擊展開詳細倒數）">
          <div class="qm-top">
            <span class="qm-tag">${escapeHtmlSafe(tag)}</span>
            <span class="qm-vals"><b>${fmtPctShort(wkPct)}</b><span class="qm-sep">/</span><span>${fmtPctShort(h5Pct)}</span></span>
          </div>
          <div class="qm-bars">
            <div class="qm-bar"><div class="bar-fill ${pctClass(wkPct)}" style="width:${wkW}%"></div></div>
            <div class="qm-bar"><div class="bar-fill ${pctClass(h5Pct)}" style="width:${h5W}%"></div></div>
          </div>
        </div>`);
    }

    mini.innerHTML = pills.join("");
  }

  function toggleQuotaExpanded(forceVal) {
    uiState.quotaExpanded = typeof forceVal === "boolean" ? forceVal : !uiState.quotaExpanded;
    localStorage.setItem(LS_KEYS.QUOTA_EXPANDED, uiState.quotaExpanded ? "1" : "0");
    renderCompactQuota(window.state?.quotaData || null);
  }

  /* ==================== Bottom ACP Status Bar & Log Drawer ==================== */
  function updateAcpBar() {
    const dot = $id("acpBarDot");
    const txt = $id("acpBarText");
    const badge = $id("acpLogBadge");
    const bar = $id("sbAcpBar");
    if (!dot || !txt) return;

    const line = uiState.lastLogLine || "";
    const isErr = /錯誤|失敗|error|exited|disconnected|exception/i.test(line);
    const isConn = uiState.acpConnected || /已連線|已重啟/.test(line);

    dot.className = "sb-acp-dot " + (isErr ? "err" : isConn ? "ok" : "warn");
    txt.textContent = isErr ? "ACP 異常" : isConn ? "ACP 已連線" : "連線中…";
    if (bar) bar.title = line || "系統 / ACP 即時狀態";

    if (badge) {
      if (uiState.logUnreadErr > 0) {
        badge.textContent = String(uiState.logUnreadErr);
        badge.className = "sb-log-badge err show";
      } else if (uiState.logCount > 0) {
        badge.textContent = String(uiState.logCount > 99 ? "99+" : uiState.logCount);
        badge.className = "sb-log-badge show";
      } else {
        badge.className = "sb-log-badge";
      }
    }
  }

  function onLogLine(msg) {
    const s = String(msg || "").trim();
    if (!s) return;
    uiState.logCount += 1;
    uiState.lastLogLine = s;
    if (/已連線|connected|已重啟/i.test(s)) uiState.acpConnected = true;
    if (/exited|斷線|disconnected/i.test(s)) uiState.acpConnected = false;
    const modalOpen = $id("acpLogModal")?.classList.contains("show");
    if (!modalOpen && /錯誤|失敗|error|exited|exception/i.test(s)) {
      uiState.logUnreadErr += 1;
    }
    updateAcpBar();
  }

  function openAcpLogModal() {
    uiState.logUnreadErr = 0;
    updateAcpBar();
    const modal = $id("acpLogModal");
    if (modal) {
      modal.classList.add("show");
      const box = $id("logBox");
      if (box) box.scrollTop = box.scrollHeight;
    }
  }

  function closeAcpLogModal() {
    $id("acpLogModal")?.classList.remove("show");
  }

  /* ==================== Wire Events & Boot ==================== */
  function bindEvents() {
    if (uiState.eventsBound) return;
    uiState.eventsBound = true;
    $id("uiSettingsBtn")?.addEventListener("click", openSettingsModal);
    $id("uisCloseBtn")?.addEventListener("click", closeSettingsModal);
    $id("uiSettingsModal")?.addEventListener("click", (e) => {
      if (e.target === $id("uiSettingsModal")) closeSettingsModal();
    });

    document.querySelectorAll("#uiSettingsModal .uis-theme-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        const theme = btn.dataset.theme;
        if (theme && theme !== uiState.uiTheme) saveUiPatch({ uiTheme: theme });
      });
    });

    $id("uisModuleList")?.addEventListener("change", (e) => {
      const cb = e.target.closest('input[type="checkbox"][data-mod]');
      if (!cb) return;
      const key = cb.dataset.mod;
      const modPatch = { [key]: cb.checked };
      // Auto-enable prerequisite when user turns on a dependent module
      if (cb.checked) {
        const meta = MODULE_META.find((it) => it.key === key);
        if (meta?.requires) {
          for (const req of meta.requires) {
            if (!uiState.modules[req]) modPatch[req] = true;
          }
        }
        if (meta?.requiresAny && !meta.requiresAny.some((r) => uiState.modules[r])) {
          modPatch[meta.requiresAny[0]] = true;
        }
      }
      saveUiPatch({ modules: modPatch });
    });

    $id("uisPresetMinimalBtn")?.addEventListener("click", () => {
      saveUiPatch({ uiTheme: "neutral", modules: { ...MINIMAL_MODULES } });
    });
    $id("uisPresetDevBtn")?.addEventListener("click", () => {
      const devMods = { ...DEV_MODULES, videoPrep: Boolean(uiState.envDeps?.ffmpegReady) };
      saveUiPatch({ uiTheme: "neutral", modules: devMods });
    });
    $id("uisPresetFullBtn")?.addEventListener("click", () => {
      saveUiPatch({ modules: { ...FULL_MODULES } });
    });

    // Compact Quota toggle
    $id("quotaMiniBar")?.addEventListener("click", () => toggleQuotaExpanded());
    $id("quotaExpandBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleQuotaExpanded();
    });
    $id("quotaJumpAnalyticsBtn")?.addEventListener("click", () => {
      if (!uiState.modules.analytics) {
        saveUiPatch({ modules: { analytics: true } });
      }
      document.querySelector('.view-tab[data-view="analytics"]')?.click();
    });

    // Bottom ACP status bar & log drawer
    $id("openAcpLogBtn")?.addEventListener("click", openAcpLogModal);
    $id("acpBarStatusHit")?.addEventListener("click", openAcpLogModal);
    $id("acpLogCloseBtn")?.addEventListener("click", closeAcpLogModal);
    $id("acpLogModal")?.addEventListener("click", (e) => {
      if (e.target === $id("acpLogModal")) closeAcpLogModal();
    });
    $id("acpLogCopyBtn")?.addEventListener("click", async () => {
      const txt = $id("logBox")?.textContent || "";
      try {
        await navigator.clipboard.writeText(txt);
        const btn = $id("acpLogCopyBtn");
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已複製";
          setTimeout(() => { btn.textContent = orig; }, 1200);
        }
      } catch {}
    });
    $id("acpLogClearBtn")?.addEventListener("click", () => {
      const box = $id("logBox");
      if (box) box.textContent = "";
      uiState.logCount = 0;
      uiState.logUnreadErr = 0;
      updateAcpBar();
    });
    $id("acpLogRestartBtn")?.addEventListener("click", () => {
      $id("restartBtn")?.click();
    });

    // Google AI Studio direct channel events
    $id("uisGapiRevealBtn")?.addEventListener("click", () => {
      const inp = $id("uisGapiKeyInput");
      if (!inp) return;
      inp.type = inp.type === "password" ? "text" : "password";
    });
    $id("uisGapiSaveBtn")?.addEventListener("click", async () => {
      const inp = $id("uisGapiKeyInput");
      const btn = $id("uisGapiSaveBtn");
      const rawKey = String(inp?.value || "").trim();
      if (!rawKey && !cachedGapiConfig?.hasApiKey) {
        alert("請先貼上 Google AI Studio API Key（以 AIza 開頭）");
        inp?.focus();
        return;
      }
      const patch = { enabled: true };
      if (rawKey) patch.apiKey = rawKey;
      try {
        if (btn) btn.disabled = true;
        const res = await window.api("/api/gemini-api/config", patch);
        if (inp) inp.value = "";
        renderGeminiApiCard(res);
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已儲存";
          setTimeout(() => { btn.textContent = orig; }, 1300);
        }
      } catch (err) {
        alert("儲存 AI Studio 金鑰失敗：" + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $id("uisGapiTestBtn")?.addEventListener("click", async () => {
      const inp = $id("uisGapiKeyInput");
      const btn = $id("uisGapiTestBtn");
      const msgEl = $id("uisGapiTestMsg");
      const rawKey = String(inp?.value || "").trim();
      try {
        if (btn) {
          btn.disabled = true;
          btn.textContent = "測試中…";
        }
        if (msgEl) msgEl.textContent = "正在連線 Google AI Studio 驗證金鑰並試發一則微型請求…";
        if (rawKey) {
          const saved = await window.api("/api/gemini-api/config", { enabled: true, apiKey: rawKey });
          if (inp) inp.value = "";
          renderGeminiApiCard(saved);
        }
        const res = await window.api("/api/gemini-api/test", { ping: true });
        if (res && res.config) {
          renderGeminiApiCard(res.config);
        } else {
          await loadGeminiApiConfig();
        }
      } catch (err) {
        if (msgEl) msgEl.innerHTML = `<span style="color:#fca5a5">⚠️ 測試錯誤：${escapeHtmlSafe(err.message)}</span>`;
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "🧪 測試";
        }
      }
    });
    $id("uisGapiClearBtn")?.addEventListener("click", async () => {
      if (!confirm("確定要清除本機儲存的 Google AI Studio API Key 嗎？")) return;
      try {
        const res = await window.api("/api/gemini-api/config", { clearApiKey: true });
        renderGeminiApiCard(res);
      } catch (err) {
        alert("清除失敗：" + err.message);
      }
    });
    $id("uisGapiCatList")?.addEventListener("change", async (e) => {
      const cb = e.target.closest('input[type="checkbox"][data-gapi-cat]');
      if (!cb) return;
      const cid = cb.dataset.gapiCat;
      try {
        const res = await window.api("/api/gemini-api/config", { catRoutes: { [cid]: cb.checked } });
        renderGeminiApiCard(res);
      } catch (err) {
        cb.checked = !cb.checked;
        alert("切換路由失敗：" + err.message);
      }
    });

    window.DiscordSettingsUI?.bindEvents?.();

    $id("uisCompactPreset")?.addEventListener("change", (e) => {
      const inp = $id("uisCompactCustom");
      if (!inp) return;
      const isCustom = e.target.value === "__custom";
      inp.style.display = isCustom ? "" : "none";
      if (isCustom) inp.focus();
    });
    $id("uisCompactSaveBtn")?.addEventListener("click", async () => {
      const sel = $id("uisCompactPreset");
      const inp = $id("uisCompactCustom");
      const hintEl = $id("uisCompactHint");
      const btn = $id("uisCompactSaveBtn");
      const rawVal = sel?.value === "__custom" ? String(inp?.value || "").trim().toUpperCase() : String(sel?.value || "");
      if (rawVal && !/^(?:[3-9]\d%|\d+(?:\.\d+)?[KM]|\d{5,7})$/.test(rawVal)) {
        alert("格式不正確：請輸入百分比（例如 75%、80%）或 Token 數（例如 350K、0.5M）");
        return;
      }
      try {
        const res = await window.api("/api/settings", { autoCompactOverride: rawVal });
        const saved = String(res?.settings?.autoCompactOverride || "");
        if (hintEl) hintEl.textContent = saved ? `目前設定：${saved}（重啟 ACP 後套用）` : "跟隨模型預設";
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已儲存";
          setTimeout(() => { btn.textContent = orig; }, 1300);
        }
      } catch (err) {
        alert("儲存失敗：" + err.message);
      }
    });
    $id("uisAcpRuntimeSaveBtn")?.addEventListener("click", async () => {
      const sbChk = $id("uisAcpSandboxChk");
      const dirsEl = $id("uisAcpExtraDirs");
      const rtHint = $id("uisAcpRuntimeHint");
      const btn = $id("uisAcpRuntimeSaveBtn");
      const acpSandbox = Boolean(sbChk?.checked);
      const acpExtraDirs = String(dirsEl?.value || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const res = await window.api("/api/settings", { acpSandbox, acpExtraDirs });
        const savedSb = Boolean(res?.settings?.acpSandbox);
        const savedDirs = Array.isArray(res?.settings?.acpExtraDirs) ? res.settings.acpExtraDirs : [];
        if (dirsEl) dirsEl.value = savedDirs.join("\n");
        if (rtHint) {
          const parts = [];
          if (savedSb) parts.push("沙盒開啟");
          if (savedDirs.length) parts.push(`+${savedDirs.length} 資料夾`);
          rtHint.textContent = parts.length ? `${parts.join(" · ")}（重啟 ACP 後套用）` : "標準模式";
        }
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已儲存";
          setTimeout(() => { btn.textContent = orig; }, 1300);
        }
      } catch (err) {
        alert("儲存失敗：" + err.message);
      }
    });
    $id("uisCopySkillsDirBtn")?.addEventListener("click", async () => {
      if (!cachedSharedSkillsDir) return;
      try {
        await navigator.clipboard.writeText(cachedSharedSkillsDir);
        const btn = $id("uisCopySkillsDirBtn");
        if (btn) {
          const orig = btn.textContent;
          btn.textContent = "✓ 已複製";
          setTimeout(() => { btn.textContent = orig; }, 1200);
        }
      } catch {}
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (window.DiscordSettingsUI?.isConsoleOpen?.()) {
          window.DiscordSettingsUI.closeDiscordConsole();
          return;
        }
        closeSettingsModal();
        closeAcpLogModal();
      }
    });
  }

  async function init() {
    // 1. Instant paint from local cache to avoid FOUC
    try {
      const cached = JSON.parse(localStorage.getItem(LS_KEYS.PROFILE_CACHE) || "null");
      if (cached && typeof cached === "object") {
        applyModules(cached.modules, cached.uiTheme);
      }
    } catch {}

    bindEvents();
    renderCompactQuota(window.state?.quotaData || null);
    updateAcpBar();

    // 2. Fetch authoritative backend profile
    try {
      const res = await window.api("/api/profile/ui");
      if (res && res.ok) {
        uiState.hasCustomProfile = Boolean(res.hasCustomProfile);
        if (res.envDeps) uiState.envDeps = res.envDeps;
        applyModules(res.modules, res.uiTheme);
      }
    } catch {
      // Fallback safely to cached/default without blocking UI
    }

    // 3. Check Discord bridge state so topbar shortcut appears immediately when enabled
    await window.DiscordSettingsUI?.initTopbarState?.();
  }

  function handleSse(msg) {
    if (msg && msg.type === "profile_ui_update" && msg.payload) {
      uiState.hasCustomProfile = Boolean(msg.payload.hasCustomProfile);
      if (msg.payload.envDeps) uiState.envDeps = msg.payload.envDeps;
      applyModules(msg.payload.modules, msg.payload.uiTheme);
      if ($id("uiSettingsModal")?.classList.contains("show")) renderSettingsModal();
      return true;
    }
    if (msg && msg.type === "gemini_api_update" && msg.payload) {
      cachedGapiConfig = msg.payload;
      if ($id("uiSettingsModal")?.classList.contains("show")) renderGeminiApiCard(msg.payload);
      return true;
    }
    if (window.DiscordSettingsUI?.handleSse?.(msg)) return true;
    if (msg && msg.type === "local_provider_update" && msg.payload) {
      uiState.localOnline = Boolean(msg.payload.online && msg.payload.config?.enabled !== false);
      if (window.state) window.state.localProvider = msg.payload;
      if ($id("uiSettingsModal")?.classList.contains("show")) renderSettingsModal();
      return false; // Let analytics.js also render sidebar localProviderCard
    }
    return false;
  }

  function setConnected(ok) {
    uiState.acpConnected = Boolean(ok);
    updateAcpBar();
  }

  function isModuleEnabled(key) {
    if (!key || ALWAYS_ON_CORE_KEYS.has(key)) return true;
    return Boolean(uiState.modules[key]);
  }

  window.UiSettings = {
    init,
    handleSse,
    openSettingsModal,
    openAcpLogModal,
    openDiscordConsole: () => window.DiscordSettingsUI?.openDiscordConsole?.(),
    onLogLine,
    setConnected,
    isModuleEnabled,
    onQuotaRendered: renderCompactQuota,
    getState: () => ({ ...uiState, modules: { ...uiState.modules } }),
  };
})();
