/* ============================================================================
 * AGY WebUI — Topbar Popovers, Quota, Context, Compact & Cache TTL Engine
 * Extracted from agy_webui/index.html (L5159-L6015)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const escHtml = window.AgyCommon.escHtml;

  function isLocalSess(sid) {
    return Boolean(typeof window.isLocalSession === "function" && window.isLocalSession(sid));
  }

  let _cacheTtlAll = null;
  let _cacheTtlTicker = null;
  let _cacheTtlRetiredOpen = false;
  let _uiBound = false;

  function getCacheTtlAll() {
    return _cacheTtlAll;
  }

  function setCacheTtlAll(v) {
    _cacheTtlAll = v;
  }

  function isEpochPlaceholder(iso) {
    if (!iso) return false;
    const ts = Date.parse(iso);
    return !Number.isNaN(ts) && ts <= 86400000;
  }

  function formatCountdown(iso, pct) {
    if (!iso) return "";
    if (isEpochPlaceholder(iso)) {
      return typeof pct === "number" && pct >= 99.9 ? "滿血待命" : "尚未計時";
    }
    const ms = Date.parse(iso) - Date.now();
    if (Number.isNaN(ms) || ms <= 0) return "即將重置";
    const mins = Math.floor(ms / 60000);
    const days = Math.floor(mins / 1440);
    const hrs = Math.floor((mins % 1440) / 60);
    const rem = mins % 60;
    if (days > 0) return `${days}d ${hrs}h`;
    if (hrs > 0) return `${hrs}h ${rem}m`;
    return `${rem}m`;
  }

  let _lastPlanTier = "unknown";
  let _lastPlanTierInfo = { tier: "unknown", reason: "", has5h: false, hasMultiPools: false, hasWeekly: false, modelVals: [] };

  function detectPlanTier(qData) {
    const groups = Array.isArray(qData?.groups) ? qData.groups : [];
    const has5h = groups.some((g) =>
      (g.buckets || []).some((b) => String(b.window || "").toLowerCase() === "5h")
    );
    const hasMultiPools = groups.length >= 2 || groups.some((g) => /claude|gpt/i.test(String(g.name || "")));
    const hasWeekly = groups.some((g) =>
      (g.buckets || []).some((b) => String(b.window || "").toLowerCase() === "weekly")
    );
    const opts = Array.isArray(window.state?.configOptions) ? window.state.configOptions : [];
    const modelOpt = opts.find((o) => o && (o.id === "model" || /model/i.test(String(o.name || ""))));
    const modelVals = (modelOpt?.options || []).map((x) => String(x.value || x.name || "").toLowerCase());
    const hasProModel = modelVals.some((v) => /neon|carbon|claude|orchestrator|argon/.test(v));
    const hasOnly4h = modelVals.length > 0 && modelVals.every((v) => v.includes("hydrogen"));

    let tier = "unknown";
    let reason = "";
    if (has5h || hasMultiPools || hasProModel) {
      tier = "pro";
      reason = has5h ? "雙視窗 (5h + 週額度)" : hasMultiPools ? "多模型額度池" : "偵測到 Pro 模型";
    } else if ((groups.length === 1 && hasWeekly && !has5h) || hasOnly4h) {
      tier = "free";
      reason = "單條 Gemini 週額度（僅 4H 可用）";
    }
    return { tier, reason, has5h, hasMultiPools, hasWeekly, modelVals };
  }

  function syncPlanTierBadge(qData) {
    const info = detectPlanTier(qData);
    _lastPlanTierInfo = info;
    if (window.state) window.state.planTier = info.tier;
    document.body.dataset.planTier = info.tier;
    const typeEl = $("acctType");
    if (typeEl && typeEl.parentElement) {
      let badge = $("acctTierBadge");
      if (!badge) {
        badge = document.createElement("span");
        badge.id = "acctTierBadge";
        badge.className = "acct-pill";
        badge.style.display = "none";
        typeEl.insertAdjacentElement("afterend", badge);
      }
      if (info.tier === "free") {
        badge.textContent = "Free";
        badge.title = `免費帳號（${info.reason}）`;
        badge.style.display = "";
        badge.style.background = "rgba(56,189,248,0.14)";
        badge.style.borderColor = "rgba(56,189,248,0.40)";
        badge.style.color = "#7dd3fc";
      } else if (info.tier === "pro") {
        badge.textContent = "Pro";
        badge.title = `Pro 帳號（${info.reason}）`;
        badge.style.display = "";
        badge.style.background = "rgba(168,85,247,0.16)";
        badge.style.borderColor = "rgba(168,85,247,0.42)";
        badge.style.color = "#d8b4fe";
      } else {
        badge.style.display = "none";
      }
    }
    if (info.tier !== _lastPlanTier) {
      _lastPlanTier = info.tier;
      try {
        window.dispatchEvent(new CustomEvent("agy:tier-change", { detail: info }));
      } catch {}
    }
    return info;
  }

  window.AgyTier = {
    get: () => _lastPlanTierInfo,
    refresh: () => syncPlanTierBadge(window.state?.quotaData),
  };

  function renderQuota(data) {
    const appState = window.state || {};
    if (data && window.state) window.state.quotaData = data;
    const qData = data || appState.quotaData;
    syncPlanTierBadge(qData);
    const box = $("quotaCard");
    if (!box) return;
    if (!qData || !qData.groups?.length) {
      box.innerHTML = `<span style="font-size:11.5px; color:var(--muted)">暫無額度資料</span>`;
      return;
    }
    const shortGroupName = (n) => {
      if (/gemini models/i.test(n)) return "Gemini Models";
      if (/claude/i.test(n)) return "Claude & GPT";
      if (/argon/i.test(n)) return "Gemini 4 Argon";
      return n;
    };
    const shortWin = (w) => (w === "5h" ? "5h" : w === "weekly" ? "週" : w || "");

    let html = "";
    for (const g of qData.groups) {
      html += `<div class="quota-group" title="${escHtml(g.description || "")}">`;
      html += `<div class="quota-gname">${escHtml(shortGroupName(g.name))}</div>`;
      for (const b of g.buckets || []) {
        const pct = typeof b.remainingPct === "number" ? b.remainingPct : 0;
        const cls = pct < 20 ? "low" : pct < 50 ? "mid" : "";
        const cd = formatCountdown(b.resetTime, pct);
        const resetTip = isEpochPlaceholder(b.resetTime)
          ? "全新未啟用（首次使用後開始倒數）"
          : (b.resetTime ? "重置: " + b.resetTime : "");
        const tip = [b.description || "", resetTip].filter(Boolean).join(" | ");
        html += `
          <div class="quota-row" title="${escHtml(tip)}">
            <div class="quota-meta"><span>${escHtml(shortWin(b.window))}</span><span><strong>${pct.toFixed(1)}%</strong> · ${escHtml(cd)}</span></div>
            <div class="bar-track"><div class="bar-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%"></div></div>
          </div>`;
      }
      html += `</div>`;
    }
    box.innerHTML = html;
    if (window.UiSettings && window.UiSettings.onQuotaRendered) {
      window.UiSettings.onQuotaRendered(qData);
    }
  }

  function fmtTok(n) {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1) + "M";
    if (n >= 1000) return Math.round(n / 1000) + "K";
    return String(n);
  }

  function fmtTokFine(n) {
    const v = Math.max(0, Number(n || 0));
    if (v >= 1_000_000) return `~${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `~${(v / 1000).toFixed(1)}K`;
    if (v >= 1000) return `~${(v / 1000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function renderContextPopover(ctx) {
    const pop = $("ctxPopover");
    if (!pop) return;
    if (!ctx || (!ctx.available && !ctx.compactedPending && !ctx.breakdown?.segments?.length)) {
      pop.innerHTML = `<div class="ctx-pop-head"><span class="ctx-pop-title">上下文分層</span><span class="ctx-pop-total">尚未有對話用量</span></div><div class="ctx-pop-foot">送出第一則訊息後將即時顯示各層佔比（0 額度）</div>`;
      return;
    }
    const maxW = Math.max(1, Number(ctx.maxWindow || (ctx.isLocal ? 262144 : 512000)));
    const totalTok = ctx.compactedPending && ctx.isLocal
      ? Number(ctx.postCompactEstTokens || ctx.totalContextTokens || 0)
      : Number(ctx.totalContextTokens || 0);
    const pct = Math.min(100, Math.max(0, Number(ctx.usedPct || (totalTok / maxW) * 100 || 0)));
    const bd = ctx.breakdown || {};
    const segs = Array.isArray(bd.segments) ? bd.segments.filter((s) => Number(s.tokens || 0) > 0) : [];

    let barHtml = "";
    for (const s of segs) {
      const wPct = Math.max(0.6, Math.min(100, (Number(s.tokens || 0) / maxW) * 100));
      barHtml += `<div class="ctx-seg-piece" style="width:${wPct.toFixed(2)}%; background:${escHtml(s.color || '#38bdf8')}" title="${escHtml(s.label)}: ${fmtTokFine(s.tokens)}"></div>`;
    }
    if (!barHtml && pct > 0) {
      barHtml = `<div class="ctx-seg-piece" style="width:${Math.max(1, pct).toFixed(2)}%; background:#38bdf8"></div>`;
    }

    let rowsHtml = "";
    for (const s of segs) {
      rowsHtml += `<div class="ctx-pop-row ctx-pop-row-click" data-seg-key="${escHtml(s.key || '')}" title="點擊開啟即時透視鏡檢視此層內容（0 額度）"><span class="ctx-pop-lbl"><span class="ctx-pop-dot" style="background:${escHtml(s.color || '#38bdf8')}"></span>${escHtml(s.label)}</span><span class="ctx-pop-val">${fmtTokFine(s.tokens)}</span></div>`;
    }
    if (!rowsHtml) {
      rowsHtml = `<div class="ctx-pop-row"><span class="ctx-pop-lbl"><span class="ctx-pop-dot" style="background:#38bdf8"></span>已用上下文</span><span class="ctx-pop-val">${fmtTokFine(totalTok)}</span></div>`;
    }

    const footParts = [];
    const badges = [];
    if (Number(ctx.cacheHitPct || 0) > 0) badges.push(`⚡ 快取命中 ${ctx.cacheHitPct}%`);
    if (ctx.isLocal && Number(ctx.localTps || 0) > 0) badges.push(`${ctx.localTps} t/s`);
    if (badges.length) {
      footParts.push(`<div class="ctx-pop-badge-row"><span>${escHtml(badges.join(" · "))}</span><span>${ctx.isLocal ? "🏠 0額度" : escHtml(ctx.model || "")}</span></div>`);
    }
    if (ctx.isLocal) {
      const winInfo = bd.totalMsgs ? `視窗內 ${bd.windowMsgs || 0} / 共 ${bd.totalMsgs} 則` : "";
      const saveInfo = Number(bd.savedByWindow || 0) >= 200 ? `✨ 歷史累計省下 ${fmtTokFine(bd.savedByWindow)}` : "";
      const line2 = [winInfo, saveInfo].filter(Boolean).join(" · ");
      if (line2) footParts.push(`<div>${escHtml(line2)}</div>`);
      const droppedN = Number(bd.droppedUncompacted || 0);
      if (droppedN > 0) {
        footParts.push(`<div style="color:#fcd34d;margin-top:3px;line-height:1.45">⚠️ 有 ${droppedN} 則較早對話超出視窗未壓縮，建議點上方 /compact 收進記憶膠囊（0額度）</div>`);
      }
    }
    if (bd.note) footParts.push(`<div>${escHtml(bd.note)}</div>`);
    if (ctx.compactedPending) footParts.push(`<div style="color:#5eead4">🗜️ 已完成壓縮，將於下輪回覆更新實測數值</div>`);

    pop.innerHTML =
      `<div class="ctx-pop-head"><span class="ctx-pop-title">上下文已用 <strong>${pct.toFixed(1)}%</strong></span><span class="ctx-pop-total">${fmtTokFine(totalTok)} / ${fmtTok(maxW)}</span></div>` +
      `<div class="ctx-seg-track">${barHtml}</div>` +
      `<div class="ctx-pop-rows">${rowsHtml}</div>` +
      `<button type="button" class="ctx-xray-launch-btn" data-open-ctx-xray="heavy">🔍 展開即時上下文透視鏡 (0額度)</button>` +
      (footParts.length ? `<div class="ctx-pop-foot">${footParts.join("")}</div>` : "");
  }

  function getActiveModelProfile(ctxOverride) {
    const ctx = ctxOverride || window.state?.lastContext || null;
    const isLocal = Boolean((ctx && ctx.isLocal) || isLocalSess(window.state?.sessionId));
    const localCfg = window.state?.localStatus || window.state?.localConfig || {};
    const model = String(
      ctx?.model
      || (isLocal ? (window.state?.localModel || localCfg.model || "") : (window.state?.currentModel || ""))
    ).trim();
    const maxWindow = Number(
      ctx?.maxWindow
      || (isLocal ? (localCfg.maxContext || 262144) : 512000)
    );
    const ml = model.toLowerCase();
    const is1M = isLocal && (maxWindow >= 500000 || ml.includes("qwen4"));
    return {
      isLocal,
      model,
      maxWindow,
      is1M,
      pdfBatchPages: isLocal ? (is1M ? 20 : 8) : 0,
      compactLowK: isLocal ? (is1M ? 250 : 60) : 80,
      compactHighK: isLocal ? (is1M ? 500 : 120) : 120,
      preferTextOverImage: isLocal,
    };
  }
  window.getActiveModelProfile = getActiveModelProfile;

  function renderCompactPopover(ctx) {
    const pop = $("compactPopover");
    const btn = $("compactBtn");
    if (!pop || !btn) return;
    const prof = getActiveModelProfile(ctx);
    const localMode = prof.isLocal;
    btn.classList.remove("state-sweet", "state-warn", "state-urgent");

    const rawTok = ctx
      ? (ctx.compactedPending && ctx.isLocal
          ? Number(ctx.postCompactEstTokens || ctx.totalContextTokens || 0)
          : Number(ctx.totalContextTokens || 0))
      : 0;
    const curK = rawTok / 1000;
    const curKLabel = rawTok > 0 ? `${curK >= 100 ? Math.round(curK) : curK.toFixed(1)}K` : "尚未計算";

    if (localMode) {
      const tLow = prof.compactLowK;
      const tHigh = prof.compactHighK;
      let badgeText = "🏠 0 雲端額度";
      let verdictHtml = `目前本地上下文 <strong>${curKLabel}</strong>。本地 GPU 壓縮完全不花雲端額度，只在回覆變慢或換新任務時再按即可。`;
      let r1 = "", r2 = "", r3 = "";
      const droppedN = Number(ctx?.breakdown?.droppedUncompacted || 0);
      if (ctx?.compactedPending) {
        badgeText = "✅ 剛壓縮完成";
        verdictHtml = `已完成本地 <strong>/compact</strong>，下輪回覆起將套用精簡記憶膠囊並恢復滿速 KV 快取。`;
      } else if (droppedN > 0) {
        btn.classList.add("state-warn");
        badgeText = `⚠️ ${droppedN}則待收錄`;
        verdictHtml = `有 <strong>${droppedN} 則</strong>較早對話已滑出穩態視窗尚未收進記憶膠囊；按 <strong>/compact</strong> 可免費全部濃縮保存並維持滿速 KV 快取。`;
        r2 = "cp-row-active";
      } else if (curK >= tHigh) {
        btn.classList.add("state-warn");
        badgeText = "建議壓縮提速";
        verdictHtml = `目前 <strong>${curKLabel}</strong>，本地 GPU 的 KV 快取較長、首字延遲會拉高；現在按 <strong>/compact</strong> 可立刻瘦身提速。`;
        r3 = "cp-row-active";
      } else if (curK >= tLow) {
        badgeText = "可視速度壓縮";
        verdictHtml = `目前 <strong>${curKLabel}</strong>，若覺得生成變慢或要切換話題，可隨時免費按 <strong>/compact</strong>。`;
        r2 = "cp-row-leave";
      } else if (rawTok > 0) {
        r1 = "cp-row-active";
      }
      pop.innerHTML =
        `<div class="cp-head"><span class="cp-title">🗜️ /compact 本地瘦身</span><span class="cp-status-pill local">${badgeText}</span></div>` +
        `<div class="cp-verdict">${verdictHtml}</div>` +
        `<table class="cp-table"><thead><tr><th>目前長度</th><th>建議</th><th>說明</th></tr></thead><tbody>` +
        `<tr class="${r1}"><td>&lt; ${tLow}K</td><td class="cp-col-thr">不必壓</td><td>KV 快取仍輕快</td></tr>` +
        `<tr class="${r2}"><td>${tLow}K – ${tHigh}K</td><td class="cp-col-thr">換題可壓</td><td>維持對話聚焦與速度</td></tr>` +
        `<tr class="${r3}"><td>&gt; ${tHigh}K</td><td class="cp-col-thr">建議壓縮</td><td>大幅縮短首字等待</td></tr>` +
        `</tbody></table>` +
        `<div class="cp-foot"><div>保留：7 欄記憶膠囊＋近幾輪原文，完全不扣雲端額度</div></div>`;
      return;
    }

    // Cloud mode (Gemini / Claude) — backed by local transcript empirical model:
    // Post-compact baseline ~23K; warm compact fee ≈ 44.3K + 0.1*C; per-step saving ≈ 0.1*(C - 23K)
    const C0 = 23.0;
    const hasCtx = Boolean(ctx && ctx.available && rawTok > 0);
    const compacted = Boolean(ctx && ctx.compactedPending);
    const cacheHit = Number(ctx?.cacheHitPct || 0);
    const isCold = hasCtx && !compacted && curK >= 40 && cacheHit < 20;
    const modelName = String(ctx?.model || "").toLowerCase();
    const isGeminiPool = !modelName || modelName.includes("gemini");

    let pillCls = "ok";
    let pillText = "暫不需壓";
    let verdictHtml = `送出訊息後會依目前上下文長度即時建議最佳 <strong>/compact</strong> 時機。`;
    let rowChatCls = "";
    let rowLeaveCls = "";
    let rowRestartCls = curK >= 80 ? "cp-row-leave" : "";

    const feeK = 44.3 + 0.1 * curK;
    const savePerStepK = Math.max(0, 0.1 * (curK - C0));
    const beSteps = savePerStepK > 0.1 ? feeK / savePerStepK : Infinity;
    const beText = !hasCtx ? "--" : (curK < 35 ? "過早" : `約 ${Math.max(1, Math.round(beSteps))} 步`);
    const feePctText = isGeminiPool ? `~${(feeK / 450).toFixed(2)}% 週額度` : `~${Math.round(feeK)}K 計費量`;
    const saveText = !hasCtx ? "--" : (savePerStepK < 0.5 ? "幾乎沒省" : `~${savePerStepK.toFixed(1)}K / 步`);

    if (compacted) {
      pillCls = "local";
      pillText = "✅ 剛壓縮完成";
      verdictHtml = `這間房剛完成 <strong>/compact</strong>，下輪回覆後會回落至約 <strong>23K</strong> 輕裝起跑，不需再壓。`;
    } else if (hasCtx) {
      if (curK < 55) {
        pillCls = "ok";
        pillText = "暫不需壓";
        verdictHtml = `目前 <strong>${curKLabel}</strong>，仍在輕量區。無論繼續熱聊或直接離開，<strong>不壓都比較省</strong>。`;
      } else if (curK < 80) {
        pillCls = "leave";
        pillText = "離開可先壓";
        rowLeaveCls = "cp-row-leave";
        verdictHtml = `目前 <strong>${curKLabel}</strong>：還要<strong>繼續熱聊</strong>可再等等；若<strong>準備暫離且還會回來</strong>，趁熱先壓最省！`;
      } else if (curK < 140) {
        pillCls = "sweet";
        pillText = "黃金壓縮區";
        rowChatCls = "cp-row-active";
        rowLeaveCls = "cp-row-leave";
        btn.classList.add("state-sweet");
        verdictHtml = `目前 <strong>${curKLabel}</strong>，正好在<strong>最省額度黃金區</strong>！做完這段落就壓，後續再跑 <strong>${beText}</strong> 即回本。`;
      } else if (curK < 200) {
        pillCls = "warn";
        pillText = "建議儘早壓";
        rowChatCls = "cp-row-active";
        btn.classList.add("state-warn");
        verdictHtml = `目前 <strong>${curKLabel}</strong>，每步光讀快取就約 <strong>${(curK * 0.1).toFixed(1)}K</strong>；只要還要跑 <strong>${beText}</strong> 以上，現在壓立刻開始省。`;
      } else {
        pillCls = "urgent";
        pillText = "強烈建議壓";
        rowChatCls = "cp-row-active";
        btn.classList.add("state-urgent");
        verdictHtml = `目前 <strong>${curKLabel}</strong>，快取負擔偏高！只要再跑 <strong>${beText}</strong> 就回本，非常建議現在先壓。`;
      }
      if (isCold) {
        verdictHtml += `<div class="cp-cold-warn">⚠️ 目前快取偏冷（命中 ${cacheHit}%），按壓縮會先冷讀舊文；若不需保留細節，開新對話更省。</div>`;
      }
    }

    const pinPct = hasCtx && !compacted ? Math.min(99, Math.max(1, (curK / 250) * 100)) : 2;
    const gaugeHtml =
      `<div class="cp-gauge-wrap">` +
        `<div class="cp-gauge-track">${hasCtx && !compacted ? `<div class="cp-gauge-pin" style="left:${pinPct.toFixed(1)}%"></div>` : ""}</div>` +
        `<div class="cp-gauge-ticks">` +
          `<span style="left:0%">0K</span>` +
          `<span style="left:22%; transform:translateX(-50%)">55K</span>` +
          `<span class="tick-sweet" style="left:41%; transform:translateX(-50%)">80–120K</span>` +
          `<span style="left:80%; transform:translateX(-50%)">200K</span>` +
          `<span style="right:0%">250K+</span>` +
        `</div>` +
      `</div>`;

    const metricsHtml = hasCtx && !compacted
      ? `<div class="cp-metrics">` +
          `<div class="cp-metric"><span class="cp-metric-k">壓一次花費</span><span class="cp-metric-v">${feePctText}</span></div>` +
          `<div class="cp-metric"><span class="cp-metric-k">壓後每步省</span><span class="cp-metric-v ${savePerStepK >= 5.5 ? "good" : ""}">${saveText}</span></div>` +
          `<div class="cp-metric"><span class="cp-metric-k">繼續聊回本</span><span class="cp-metric-v ${beSteps <= 10 ? "good" : (beSteps > 15 ? "warn" : "")}">${beText}</span></div>` +
        `</div>`
      : "";

    pop.innerHTML =
      `<div class="cp-head"><span class="cp-title">🗜️ /compact 時機建議</span><span class="cp-status-pill ${pillCls}">${pillText}</span></div>` +
      gaugeHtml +
      `<div class="cp-verdict">${verdictHtml}</div>` +
      metricsHtml +
      `<table class="cp-table"><thead><tr><th>接下來打算</th><th>建議時機</th><th>為什麼最省</th></tr></thead><tbody>` +
        `<tr class="${rowChatCls}"><td>繼續熱聊</td><td class="cp-col-thr">80K – 120K</td><td>長跑最省（省 20–30%）</td></tr>` +
        `<tr class="${rowLeaveCls}"><td>暫離會回來</td><td class="cp-col-thr">&ge; 55K 趁熱壓</td><td>免隔天冷啟動整包重讀</td></tr>` +
        `<tr class="${rowRestartCls}"><td>重啟 server.py</td><td class="cp-col-thr">&ge; 80K 先壓再重啟</td><td>防重連換節點整包冷啟動</td></tr>` +
        `<tr><td>做完不再來</td><td class="cp-col-thr">直接關別壓</td><td>省掉壓縮費（花 0 額度）</td></tr>` +
      `</tbody></table>` +
      `<div class="cp-foot">` +
        `<div>保留：近 10 則原話、近期圖與重點摘要（原檔仍存硬碟）</div>` +
        `<div>依本機實測快取模型推算 · 壓後起點約回落至 23K</div>` +
      `</div>`;
  }

  function _getTopbarPopoverSlots() {
    return [
      {
        id: "poolWrap",
        wrap: $("poolWrap"),
        trigger: $("poolPillBtn"),
        pop: $("poolPopover"),
        fallbackW: 348,
        isOpen: () => Boolean($("poolWrap")?.classList.contains("pinned")),
      },
      {
        id: "ctxWrap",
        wrap: $("ctxWrap"),
        trigger: $("ctxPill"),
        pop: $("ctxPopover"),
        fallbackW: 296,
        isOpen: () => Boolean($("ctxWrap")?.classList.contains("pinned") || $("ctxWrap")?.matches(":hover")),
      },
      {
        id: "cacheTtlWrap",
        wrap: $("cacheTtlWrap"),
        trigger: $("cacheTtlPill"),
        pop: $("cacheTtlPopover"),
        fallbackW: 360,
        isOpen: () => Boolean($("cacheTtlWrap")?.classList.contains("pinned")),
      },
      {
        id: "compactWrap",
        wrap: $("compactWrap"),
        trigger: $("compactBtn"),
        pop: $("compactPopover"),
        fallbackW: 364,
        isOpen: () => Boolean($("compactWrap")?.matches(":hover") || $("compactWrap")?.matches(":focus-within")),
      },
      {
        id: "stepsHistWrap",
        wrap: $("stepsHistWrap"),
        trigger: $("stepsHistBtn"),
        pop: $("stepsHistPopover"),
        fallbackW: 456,
        isOpen: () => Boolean($("stepsHistWrap")?.classList.contains("open")),
      },
    ];
  }

  function layoutTopbarPopovers() {
    const slots = _getTopbarPopoverSlots();
    const active = [];
    for (const s of slots) {
      if (!s.pop || !s.wrap) continue;
      if (s.isOpen()) {
        active.push(s);
      } else {
        s.pop.classList.remove("topbar-pop-tiled");
        s.pop.style.left = "";
        s.pop.style.top = "";
        s.pop.style.right = "";
        s.pop.style.transform = "";
        s.pop.style.maxHeight = "";
      }
    }
    if (!active.length) return;

    const pad = 12;
    const gap = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let maxRight = vw - pad;
    const dockPanel = $("chatDockPanel");
    if (dockPanel && dockPanel.classList.contains("show")) {
      const dr = dockPanel.getBoundingClientRect();
      if (dr.width > 0 && dr.left > 380) {
        maxRight = Math.min(maxRight, Math.floor(dr.left - gap));
      }
    }
    const minLeft = pad;
    const availW = Math.max(260, maxRight - minLeft);

    const topbarRect = document.querySelector("header.topbar")?.getBoundingClientRect();
    const deckTop = Math.round((topbarRect ? topbarRect.bottom : 84) + 8);

    // Measure every active popover cleanly in fixed mode first
    for (const s of active) {
      s.pop.classList.add("topbar-pop-tiled");
      s.pop.style.right = "auto";
      s.pop.style.transform = "none";
    }
    const measured = active.map((s) => {
      const tr = (s.trigger || s.wrap).getBoundingClientRect();
      const w = Math.min(Math.round(s.pop.offsetWidth || s.fallbackW), availW);
      const h = Math.round(s.pop.offsetHeight || 260);
      return { ...s, tr, w, h };
    });

    if (measured.length === 1) {
      const item = measured[0];
      const topPx = Math.max(pad, Math.round(item.tr.bottom + 8));
      let leftPx = Math.round(item.tr.right - item.w);
      if (leftPx < minLeft) leftPx = Math.round(item.tr.left);
      leftPx = Math.max(minLeft, Math.min(maxRight - item.w, leftPx));
      item.pop.style.left = `${leftPx}px`;
      item.pop.style.top = `${topPx}px`;
      const singleMaxH = item.id === "stepsHistWrap"
        ? Math.min(600, Math.floor(vh - topPx - 14))
        : Math.floor(vh - topPx - 14);
      item.pop.style.maxHeight = `${Math.max(180, singleMaxH)}px`;
      return;
    }

    // Multi-open side-by-side auto-tiling (pack rows with zero overlap)
    const rows = [];
    let curRow = { items: [], totalW: 0, maxH: 0 };
    for (const item of measured) {
      const addW = curRow.items.length ? gap + item.w : item.w;
      if (curRow.items.length > 0 && curRow.totalW + addW > availW) {
        rows.push(curRow);
        curRow = { items: [item], totalW: item.w, maxH: item.h };
      } else {
        curRow.items.push(item);
        curRow.totalW += addW;
        curRow.maxH = Math.max(curRow.maxH, item.h);
      }
    }
    if (curRow.items.length) rows.push(curRow);

    const sidebarEl = document.querySelector(".sidebar");
    const sidebarRight = sidebarEl && sidebarEl.offsetParent !== null
      ? Math.round(sidebarEl.getBoundingClientRect().right)
      : 0;

    let cursorY = deckTop;
    for (const row of rows) {
      const avgCenter = row.items.reduce((acc, it) => acc + (it.tr.left + it.tr.right) / 2, 0) / row.items.length;
      const preferredMinLeft = (sidebarRight > 0 && (maxRight - (sidebarRight + pad)) >= row.totalW)
        ? (sidebarRight + pad)
        : minLeft;
      let x = Math.round(avgCenter - row.totalW / 2);
      x = Math.max(preferredMinLeft, Math.min(maxRight - row.totalW, x));
      const rowMaxAllowedH = Math.max(180, Math.floor(vh - cursorY - 14));
      for (const item of row.items) {
        item.pop.style.left = `${Math.round(x)}px`;
        item.pop.style.top = `${Math.round(cursorY)}px`;
        const itemMaxH = item.id === "stepsHistWrap"
          ? Math.min(600, rowMaxAllowedH)
          : rowMaxAllowedH;
        item.pop.style.maxHeight = `${Math.max(180, itemMaxH)}px`;
        x += item.w + gap;
      }
      cursorY += Math.min(row.maxH, rowMaxAllowedH) + gap;
    }
  }

  function syncTopbarPopoverState() {
    const anyPinned = Boolean(
      $("stepsHistWrap")?.classList.contains("open") ||
      $("poolWrap")?.classList.contains("pinned") ||
      $("ctxWrap")?.classList.contains("pinned") ||
      $("cacheTtlWrap")?.classList.contains("pinned")
    );
    document.body.classList.toggle("topbar-popover-pinned", anyPinned);
    layoutTopbarPopovers();
  }

  function closeTopbarPopovers(exceptWrapId = null, opts = {}) {
    if (exceptWrapId !== "stepsHistWrap") {
      $("stepsHistWrap")?.classList.remove("open");
    }
    if (exceptWrapId !== "poolWrap") {
      if ($("poolWrap")?.classList.contains("pinned")) {
        if (typeof window.setPoolPopoverOpen === "function") {
          window.setPoolPopoverOpen(false);
        } else {
          $("poolWrap").classList.remove("pinned");
        }
      }
    }
    if (exceptWrapId !== "ctxWrap") {
      $("ctxWrap")?.classList.remove("pinned");
    }
    if (exceptWrapId !== "cacheTtlWrap") {
      $("cacheTtlWrap")?.classList.remove("pinned");
    }
    if (exceptWrapId !== "compactWrap" && document.activeElement === $("compactBtn")) {
      try { $("compactBtn").blur(); } catch {}
    }
    if (!opts.keepCatDock && window.ChatDockUI?.closePanel) {
      try { window.ChatDockUI.closePanel(); } catch {}
    }
    syncTopbarPopoverState();
  }

  function clampPopoverToViewport(pop) {
    if (!pop) return;
    requestAnimationFrame(() => layoutTopbarPopovers());
  }

  function fmtTtlSec(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "--";
    const s = Math.max(0, Math.round(Number(sec)));
    if (s >= 3600) {
      const h = Math.floor(s / 3600);
      const mm = Math.floor((s % 3600) / 60);
      return `${h}h${String(mm).padStart(2, "0")}m`;
    }
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m === 0) return `${r}s`;
    return `${m}m${String(r).padStart(2, "0")}s`;
  }

  function fmtObsAge(m) {
    if (!m || m.ageHours == null) return "";
    const h = Number(m.ageHours);
    if (h < 1) return "剛剛";
    if (h < 24) return `${Math.round(h)}小時前`;
    return `${Math.floor(h / 24)}天前`;
  }

  function updateCacheTtlCountdown() {
    const wrap = $("cacheTtlWrap");
    const pill = $("cacheTtlPill");
    const txt = $("cacheTtlText");
    if (!wrap || !pill || !txt) return;
    const appState = window.state || {};
    const ctx = appState.lastContext;
    if (!ctx || ctx.isLocal || ctx.isClaude || !ctx.available) {
      wrap.style.display = "none";
      return;
    }
    const ttlInfo = ctx.cacheTtl || null;
    const estSec = Number(ttlInfo?.estTtlSec || 300);
    const lastEnd = Number(ctx.lastTurnEndTs || 0);
    wrap.style.display = "inline-flex";

    const isDriftShort = ttlInfo?.drift === "shortened";
    if (appState.busy) {
      txt.textContent = `${isDriftShort ? "⚠️ " : "⚡ "}續命中`;
      pill.className = "cache-ttl-pill" + (isDriftShort ? " is-drift" : " is-live");
      return;
    }
    if (ctx.compactedPending) {
      txt.textContent = "🔄 剛壓縮·待暖機";
      pill.className = "cache-ttl-pill is-cold";
      return;
    }
    if (!lastEnd || lastEnd <= 0) {
      txt.textContent = `${isDriftShort ? "⚠️ " : "🔥 "}快取 ~${fmtTtlSec(estSec)}`;
      pill.className = "cache-ttl-pill" + (isDriftShort ? " is-drift" : " is-warm");
      return;
    }
    const elapsed = Math.max(0, Date.now() / 1000 - lastEnd);
    const rem = Math.max(0, Math.round(estSec - elapsed));
    if (rem > 60) {
      txt.textContent = `${isDriftShort ? "⚠️ " : "🔥 "}快取 ~${fmtTtlSec(rem)}`;
      pill.className = "cache-ttl-pill" + (isDriftShort ? " is-drift" : " is-warm");
    } else if (rem > 0) {
      txt.textContent = `${isDriftShort ? "⚠️ " : "⏳ "}快取 ~${fmtTtlSec(rem)}`;
      pill.className = "cache-ttl-pill" + (isDriftShort ? " is-drift" : " is-warn");
    } else {
      txt.textContent = `${isDriftShort ? "⚠️ " : "❄️ "}估已失溫`;
      pill.className = "cache-ttl-pill" + (isDriftShort ? " is-drift" : " is-cold");
    }
  }

  function renderCacheTtlPopover() {
    const pop = $("cacheTtlPopover");
    if (!pop) return;
    const appState = window.state || {};
    const curCtx = appState.lastContext || {};
    const allModels = Array.isArray(_cacheTtlAll?.models)
      ? _cacheTtlAll.models
      : (curCtx.cacheTtl ? [curCtx.cacheTtl] : []);
    let curInfo = curCtx.cacheTtl || null;
    if (!curInfo && allModels.length) {
      const selModel = String((appState.configOptions || []).find((o) => o.id === "model")?.currentValue || curCtx.model || "").toLowerCase();
      if (selModel) {
        curInfo = allModels.find((m) => m.family && selModel.includes(String(m.family).toLowerCase())) || null;
      }
    }
    const activeModels = allModels.filter((m) => !m.retired);
    const retiredModels = allModels.filter((m) => Boolean(m.retired));

    const confLabel = (c) =>
      c === "locked" ? "🎯 已鎖定" : c === "narrow" ? "📏 接近準確" : c === "bracketed" ? "📐 區間收斂中" : c === "lower_only" ? "⬆️ 還在摸上限" : c === "upper_only" ? "⬇️ 還在摸下限" : "⏳ 待實測";

    let curHtml = "";
    if (curInfo) {
      const lowStr = curInfo.lowAliveSec != null ? fmtTtlSec(curInfo.lowAliveSec) : "未知";
      const highStr = curInfo.highExpiredSec != null ? fmtTtlSec(curInfo.highExpiredSec) : "未測出";
      const estStr = fmtTtlSec(curInfo.estTtlSec);
      const isBusyNow = Boolean(appState.busy);
      const isCompacted = Boolean(curCtx.compactedPending);
      const elapsed = (!isBusyNow && !isCompacted && curCtx.lastTurnEndTs)
        ? Math.max(0, Math.round(Date.now() / 1000 - Number(curCtx.lastTurnEndTs)))
        : 0;
      const rem = Math.max(0, Math.round(Number(curInfo.estTtlSec || 300) - elapsed));
      const idleLabel = isBusyNow ? "運行中" : isCompacted ? "剛壓縮" : fmtTtlSec(elapsed);
      const remLabel = isBusyNow ? "續命中" : isCompacted ? "待暖機" : (rem > 0 ? fmtTtlSec(rem) : "估已冷");
      const driftHtml = curInfo.drift === "shortened"
        ? `<div class="cttl-drift is-short">⚠️ 偵測到疑似縮短：${escHtml(curInfo.driftNote || "")} <button type="button" class="cttl-mini-btn" data-cttl-clear-drift="${escHtml(curInfo.family)}">知道了</button></div>`
        : curInfo.drift === "extended"
        ? `<div class="cttl-drift is-ext">✨ 偵測到疑似延長：${escHtml(curInfo.driftNote || "")} <button type="button" class="cttl-mini-btn" data-cttl-clear-drift="${escHtml(curInfo.family)}">知道了</button></div>`
        : "";
      curHtml =
        `<div class="cttl-cur">` +
        `  <div class="cttl-cur-top"><strong>${escHtml(curInfo.displayName || curInfo.family)}</strong><span class="cttl-conf">${confLabel(curInfo.confidence)}</span></div>` +
        `  <div class="cttl-metrics">` +
        `    <div><span>靜止後經過</span><b>${idleLabel}</b></div>` +
        `    <div><span>預估剩餘</span><b>${remLabel}</b></div>` +
        `    <div><span>預估總時長</span><b>~${estStr}</b></div>` +
        `  </div>` +
        `  <div class="cttl-bracket">實測範圍：至少保活 <b>${lowStr}</b> ～ 失效上限 <b>${highStr}</b></div>` +
        `  <div class="cttl-bracket-sub">${Number(curInfo.hits || 0)} 次命中 / ${Number(curInfo.misses || 0)} 次失效 · 任務完全靜止結束才起算</div>` +
        driftHtml +
        `</div>`;
    }

    const renderRow = (m) => {
      const isCur = curInfo && m.family === curInfo.family;
      const lowS = m.lowAliveSec != null ? fmtTtlSec(m.lowAliveSec) : "—";
      const highS = m.highExpiredSec != null ? fmtTtlSec(m.highExpiredSec) : "—";
      const ageStr = fmtObsAge(m);
      const dBadge = m.retired
        ? `<span class="cttl-tag is-stale">📦 已退役</span>`
        : m.drift === "shortened"
        ? `<span class="cttl-tag is-short" title="${escHtml(m.driftNote || "")}">⚠️ 疑縮短</span>`
        : m.drift === "extended"
        ? `<span class="cttl-tag is-ext" title="${escHtml(m.driftNote || "")}">✨ 疑延長</span>`
        : m.isStale
        ? `<span class="cttl-tag is-stale" title="超過 3 天未有新實測，下次使用自動刷新">⌛ 舊樣本(${escHtml(ageStr)})</span>`
        : `<span class="cttl-tag">${confLabel(m.confidence)}</span>`;
      return `<div class="cttl-row${isCur ? " is-cur" : ""}${m.isStale || m.retired ? " is-stale" : ""}">` +
        `<div class="cttl-row-main"><span class="cttl-name">${escHtml(m.displayName || m.family)}</span>${dBadge}</div>` +
        `<div class="cttl-row-sub">區間 <b>${lowS}</b> ～ <b>${highS}</b> · 估 ~${fmtTtlSec(m.estTtlSec)} · ${Number(m.sampleCount || 0)}筆${ageStr ? ` · ${escHtml(ageStr)}` : ""}` +
        `  <button type="button" class="cttl-reset-one" data-cttl-reset="${escHtml(m.family)}" title="重置此模型區間">↺</button>` +
        `</div>` +
        `</div>`;
    };

    const rowsHtml = activeModels.length
      ? activeModels.map(renderRow).join("")
      : `<div class="cttl-empty">尚無近 7 天現役模型實測 — 每次正常送出對話自動被動更新（0 額外探針）</div>`;

    const retiredHtml = retiredModels.length
      ? `<details class="cttl-retired"${_cacheTtlRetiredOpen ? " open" : ""}>` +
        `  <summary>📦 已退役／下架模型紀錄（${retiredModels.length}）</summary>` +
        `  <div class="cttl-retired-list">${retiredModels.map(renderRow).join("")}</div>` +
        `</details>`
      : "";

    pop.innerHTML =
      `<div class="cttl-head">` +
      `  <span>⏱️ 模型快取存活時間</span>` +
      `  <span class="cttl-zero">免額度自動統計</span>` +
      `</div>` +
      curHtml +
      `<div class="cttl-list-hd">現役模型實測總表</div>` +
      `<div class="cttl-list">${rowsHtml}${retiredHtml}</div>` +
      `<div class="cttl-foot">` +
      `  <button type="button" class="cttl-mini-btn" data-cttl-rescan="1" title="重掃近 7 天本機對話重建實測區間（0 額外額度）">🔄 重掃近 7 天</button>` +
      `  <button type="button" class="cttl-mini-btn" data-cttl-reset-all="1" title="清空所有模型區間重新逼近">🗑️ 重測全部</button>` +
      `</div>`;

    const retEl = pop.querySelector(".cttl-retired");
    if (retEl) {
      retEl.addEventListener("toggle", () => {
        _cacheTtlRetiredOpen = Boolean(retEl.open);
      });
    }
  }

  async function fetchCacheTtlAll() {
    try {
      const r = await fetch("/api/cache-ttl");
      if (r.ok) {
        const data = await r.json();
        if (data && data.ok) {
          _cacheTtlAll = data;
          // Also sync current model's cacheTtl into state.lastContext if present
          const lastCtx = window.state?.lastContext;
          if (lastCtx?.cacheTtl?.family) {
            const hit = (data.models || []).find((m) => m.family === lastCtx.cacheTtl.family);
            if (hit) lastCtx.cacheTtl = hit;
          }
          updateCacheTtlCountdown();
          if ($("cacheTtlWrap")?.classList.contains("pinned")) renderCacheTtlPopover();
        }
      }
    } catch {}
  }

  function renderContext(ctx) {
    if (window.state) window.state.lastContext = ctx || null;
    renderContextPopover(ctx);
    renderCompactPopover(ctx);
    updateCacheTtlCountdown();
    if ($("cacheTtlWrap")?.classList.contains("pinned")) {
      renderCacheTtlPopover();
    }
    if (!_cacheTtlTicker) {
      _cacheTtlTicker = setInterval(() => {
        updateCacheTtlCountdown();
        if ($("cacheTtlWrap")?.classList.contains("pinned")) renderCacheTtlPopover();
      }, 1000);
    }
    const pill = $("ctxPill");
    const txt = $("ctxText");
    const fill = $("ctxBarFill");
    if (!pill || !txt || !fill) return;
    if (ctx && ctx.isLocal) {
      const maxW = ctx.maxWindow || 262144;
      if (ctx.compactedPending) {
        txt.textContent = `Ctx 已壓縮（約 ${fmtTok(ctx.postCompactEstTokens || ctx.totalContextTokens)} / ${fmtTok(maxW)}）· 🏠 0額度`;
        fill.style.width = `${Math.min(100, Math.max(2, ((ctx.postCompactEstTokens || ctx.totalContextTokens || 0) / maxW) * 100))}%`;
        fill.className = "bar-fill";
        pill.className = "ctx-pill local-ctx";
        pill.removeAttribute("title");
        return;
      }
      if (!ctx.available) {
        txt.textContent = `Ctx 0 / ${fmtTok(maxW)} · 🏠 0額度`;
        fill.style.width = "0%";
        fill.className = "bar-fill";
        pill.className = "ctx-pill local-ctx";
        pill.removeAttribute("title");
        return;
      }
      const pct = Math.min(100, Math.max(0, ctx.usedPct || 0));
      const cacheTag = ctx.cacheHitPct > 0 ? ` · 快取 ${ctx.cacheHitPct}%` : "";
      const tpsTag = ctx.localTps ? ` · ⚡ ${ctx.localTps} t/s` : "";
      txt.textContent = `Ctx ${fmtTok(ctx.totalContextTokens)} / ${fmtTok(maxW)} (${pct.toFixed(1)}%)${cacheTag}${tpsTag}`;
      fill.style.width = `${pct}%`;
      fill.className = "bar-fill " + (pct >= 85 ? "low" : pct >= 70 ? "mid" : "");
      pill.className = "ctx-pill local-ctx" + (pct >= 85 ? " danger" : pct >= 70 ? " warn" : "");
      pill.removeAttribute("title");
      return;
    }
    if (!ctx || !ctx.available) {
      txt.textContent = ctx?.compactedPending ? "Ctx 已壓縮" : "Ctx 0";
      fill.style.width = "0%";
      fill.className = "bar-fill";
      pill.className = "ctx-pill";
      return;
    }
    if (ctx.compactedPending) {
      txt.textContent = `Ctx 已壓縮（原 ${fmtTok(ctx.totalContextTokens)}，下輪對話更新）`;
      fill.style.width = "3%";
      fill.className = "bar-fill";
      pill.className = "ctx-pill";
      pill.removeAttribute("title");
      return;
    }
    const pct = Math.min(100, Math.max(0, ctx.usedPct || 0));
    txt.textContent = `Ctx ${fmtTok(ctx.totalContextTokens)} / ${fmtTok(ctx.maxWindow)} (${pct.toFixed(1)}%) · 快取 ${ctx.cacheHitPct}%`;
    fill.style.width = `${pct}%`;
    fill.className = "bar-fill " + (pct >= 85 ? "low" : pct >= 70 ? "mid" : "");
    pill.className = "ctx-pill" + (pct >= 85 ? " danger" : pct >= 70 ? " warn" : "");
    pill.removeAttribute("title");
  }

  async function refreshQuota(force = false) {
    try {
      if (typeof window.api !== "function") return;
      const q = await window.api(`/api/quota?force=${force ? 1 : 0}`);
      renderQuota(q);
    } catch (e) {
      if (typeof window.log === "function") window.log("[quota] " + e.message);
    }
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    // 1) Compact Popover hover/focus alignment
    const compactWrap = $("compactWrap");
    const compactPop = $("compactPopover");
    if (compactWrap && compactPop) {
      const syncAlign = () => {
        const r = compactWrap.getBoundingClientRect();
        compactPop.classList.toggle("align-left", r.right < 380);
        layoutTopbarPopovers();
      };
      compactWrap.addEventListener("mouseenter", syncAlign);
      compactWrap.addEventListener("mouseleave", () => {
        requestAnimationFrame(() => layoutTopbarPopovers());
      });
      compactWrap.addEventListener("focusin", syncAlign);
      compactWrap.addEventListener("focusout", () => {
        requestAnimationFrame(() => layoutTopbarPopovers());
      });
    }

    // 2) Steps History toggle + global outside-click & Escape close for all Topbar Popovers
    const stepsWrap = $("stepsHistWrap");
    const stepsBtn = $("stepsHistBtn");
    const stepsPop = $("stepsHistPopover");
    if (stepsWrap && stepsBtn && stepsPop) {
      stepsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = !stepsWrap.classList.contains("open");
        stepsWrap.classList.toggle("open", willOpen);
        if (willOpen && typeof window.renderStepsHistoryUI === "function") {
          window.renderStepsHistoryUI(window.state?.sessionId);
        }
        syncTopbarPopoverState();
        if (willOpen) requestAnimationFrame(() => layoutTopbarPopovers());
      });
      document.addEventListener("click", (e) => {
        const insideAny = [
          $("stepsHistWrap"),
          $("poolWrap"),
          $("ctxWrap"),
          $("cacheTtlWrap"),
          $("compactWrap"),
        ].some((el) => el && el.contains(e.target));
        if (!insideAny && document.body.classList.contains("topbar-popover-pinned")) {
          closeTopbarPopovers(null, { keepCatDock: true });
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeTopbarPopovers();
      });
    }

    // 3) Context Popover pin/hover
    const ctxWrap = $("ctxWrap");
    const ctxPill = $("ctxPill");
    if (ctxWrap && ctxPill) {
      ctxPill.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = !ctxWrap.classList.contains("pinned");
        ctxWrap.classList.toggle("pinned", willOpen);
        syncTopbarPopoverState();
        if (willOpen) requestAnimationFrame(() => layoutTopbarPopovers());
      });
      ctxWrap.addEventListener("mouseenter", () => {
        layoutTopbarPopovers();
      });
      ctxWrap.addEventListener("mouseleave", () => {
        requestAnimationFrame(() => layoutTopbarPopovers());
      });
    }

    // Initial empty-state renders (safe before window.state is attached)
    renderCompactPopover(null);
    if (typeof window.renderStepsHistoryUI === "function") {
      window.renderStepsHistoryUI(null);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.renderQuota = renderQuota;
  window.renderCompactPopover = renderCompactPopover;
  window.layoutTopbarPopovers = layoutTopbarPopovers;
  window.syncTopbarPopoverState = syncTopbarPopoverState;
  window.closeTopbarPopovers = closeTopbarPopovers;
  window.clampPopoverToViewport = clampPopoverToViewport;
  window.updateCacheTtlCountdown = updateCacheTtlCountdown;
  window.renderCacheTtlPopover = renderCacheTtlPopover;
  window.fetchCacheTtlAll = fetchCacheTtlAll;
  window.getCacheTtlAll = getCacheTtlAll;
  window.setCacheTtlAll = setCacheTtlAll;
  window.renderContext = renderContext;
  window.refreshQuota = refreshQuota;
  window.TopbarPopoversUI = {
    bindUi,
    renderQuota,
    renderContextPopover,
    renderCompactPopover,
    layoutTopbarPopovers,
    syncTopbarPopoverState,
    closeTopbarPopovers,
    updateCacheTtlCountdown,
    renderCacheTtlPopover,
    fetchCacheTtlAll,
    getCacheTtlAll,
    setCacheTtlAll,
    renderContext,
    refreshQuota,
  };
})();
