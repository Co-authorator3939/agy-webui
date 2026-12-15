/* AGY WebUI v0.6 — Bidirectional Soul Archive (User Profile + 4 Cat Self-Portraits + Diary Rooms) */
(function () {
  const $id = (id) => document.getElementById(id);
  let dataCache = null;
  let selectedId = "master"; // "master" | "4a" | "4c" | "4h" | "4n" | "38f" | "strata"
  let editMode = false;

  const MODEL_OPTIONS = [
    ["gemini-4-carbon-medium", "💎 Gemini 4 Carbon · Medium（省額度）"],
    ["gemini-4-carbon-high", "💎 Gemini 4 Carbon · High"],
    ["gemini-4-hydrogen-medium", "💙 Gemini 4 Hydrogen · Medium（省額度）"],
    ["gemini-4-hydrogen-high", "💙 Gemini 4 Hydrogen · High"],
    ["gemini-4-neon-medium", "💜 Gemini 4 Neon · Medium（省額度）"],
    ["gemini-4-neon-high", "💜 Gemini 4 Neon · High"],
    ["local:strata", "🏠 Strata（本地 GPU · 0 額度）"],
    ["gemini-4-argon-medium", "❤️ Gemini 4 Argon · Medium（🌸 已畢業 · 需 AI Studio）"],
    ["gemini-4-argon-high", "❤️ Gemini 4 Argon · High（🌸 已畢業 · 需 AI Studio）"],
    ["gemini-3.8-flash-medium", "⚡ Gemini 3.8 Flash · Medium（🌸 已畢業 · 需 AI Studio）"],
    ["gemini-3.8-flash-high", "⚡ Gemini 3.8 Flash · High（🌸 已畢業 · 需 AI Studio）"],
  ];

  const FALLBACK_GRADUATED_CATS = {
    "4a": { graduatedAt: "2026-12-01", note: "永駐助手空間的赤紅羽翼 · 2026-12-01 圓滿畢業" },
    "38f": { graduatedAt: "2026-12-01", note: "永恆放電的閃電小貓 · 2026-12-01 圓滿畢業" },
  };

  function getCatGradInfo(c) {
    if (!c) return { graduated: false, graduatedAt: "", note: "", canInvoke: true, dormant: false };
    const fb = FALLBACK_GRADUATED_CATS[c.id];
    const graduated = typeof c.graduated === "boolean" ? c.graduated : Boolean(fb);
    const graduatedAt = c.graduatedAt || (fb ? fb.graduatedAt : "");
    const note = c.graduatedNote || (fb ? fb.note : "");
    const modelStr = String(c.model || "").toLowerCase();
    const isRetiredModel = modelStr.startsWith("gemini-4-argon") || modelStr.startsWith("gemini-3.8-flash");
    const canInvoke = typeof c.canInvoke === "boolean"
      ? c.canInvoke
      : (!graduated || Boolean(c.viaAiStudio) || modelStr.startsWith("local:") || (Boolean(modelStr) && !isRetiredModel));
    return { graduated, graduatedAt, note, canInvoke, dormant: graduated && !canInvoke };
  }

  function esc(s) {
    return window.escapeHtml ? window.escapeHtml(s) : String(s || "");
  }

  function avatarHtml(src, fallbackEmoji, cls, alt) {
    const safeSrc = esc(src || "");
    const safeAlt = esc(alt || "");
    const safeEmoji = esc(fallbackEmoji || "🐱");
    return `<div class="${cls}"><img src="${safeSrc}" alt="${safeAlt}" data-fallback="${safeEmoji}" /><span class="ava-fb">${safeEmoji}</span></div>`;
  }

  function wireAvatarFallbacks(root) {
    if (!root) return;
    root.querySelectorAll("img[data-fallback]").forEach((img) => {
      const wrap = img.parentElement;
      const markOk = () => { if (wrap) wrap.classList.add("has-img"); };
      const markErr = () => { if (wrap) wrap.classList.remove("has-img"); };
      if (img.complete && img.naturalWidth > 0) markOk();
      img.addEventListener("load", markOk);
      img.addEventListener("error", markErr);
    });
  }

  function drawRadar(canvas, radarObj, colorHex) {
    if (!canvas || !radarObj) return;
    const entries = Object.entries(radarObj);
    if (entries.length < 3) return;
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 260;
    const cssH = canvas.clientHeight || 230;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const cx = cssW / 2;
    const cy = cssH / 2 + 2;
    const maxR = Math.max(32, Math.min(cssW * 0.215, cssH * 0.285));
    const n = entries.length;
    const angleOf = (i) => -Math.PI / 2 + (i * Math.PI * 2) / n;

    // Concentric polygon grid
    for (let ring = 1; ring <= 4; ring++) {
      const r = (maxR * ring) / 4;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const a = angleOf(i);
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = ring === 4 ? "rgba(148, 163, 184, 0.32)" : "rgba(148, 163, 184, 0.14)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Spokes
    for (let i = 0; i < n; i++) {
      const a = angleOf(i);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * maxR, cy + Math.sin(a) * maxR);
      ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
      ctx.stroke();
    }

    // Data polygon
    ctx.beginPath();
    const pts = [];
    for (let i = 0; i < n; i++) {
      const val = Math.max(0.1, Math.min(1.0, Number(entries[i][1]) || 0.5));
      const a = angleOf(i);
      const x = cx + Math.cos(a) * maxR * val;
      const y = cy + Math.sin(a) * maxR * val;
      pts.push({ x, y, label: entries[i][0], val, a });
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = hexToRgba(colorHex || "#58a6ff", 0.26);
    ctx.fill();
    ctx.strokeStyle = colorHex || "#58a6ff";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Glowing vertices + non-clipping 2-line labels
    ctx.font = '11px "Segoe UI", "Microsoft JhengHei", sans-serif';
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
      ctx.strokeStyle = colorHex || "#58a6ff";
      ctx.lineWidth = 1.6;
      ctx.stroke();

      const cosA = Math.cos(p.a);
      const sinA = Math.sin(p.a);
      const isCenter = Math.abs(cosA) < 0.25;
      const score = String(Math.round(p.val * 100));
      if (isCenter) {
        const lx = cx;
        const ly = cy + sinA * (maxR + 18);
        ctx.fillStyle = "#cbd5e1";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${p.label} ${score}`, lx, Math.max(10, Math.min(cssH - 10, ly)));
      } else {
        const lx = Math.max(6, Math.min(cssW - 6, cx + cosA * (maxR + 12)));
        const ly = cy + sinA * (maxR + 14);
        ctx.textAlign = cosA > 0 ? "left" : "right";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#cbd5e1";
        ctx.fillText(p.label, lx, ly - 6);
        ctx.fillStyle = colorHex || "#93c5fd";
        ctx.fillText(score, lx, ly + 8);
      }
    }
  }

  function hexToRgba(hex, alpha) {
    const clean = String(hex || "#58a6ff").replace("#", "");
    const num = parseInt(clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean, 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  let barDragBound = false;
  let barSuppressClickUntil = 0;

  function bindBarDragScroll(bar) {
    if (!bar || barDragBound) return;
    barDragBound = true;
    let isDown = false;
    let startX = 0;
    let startScroll = 0;
    let moved = false;

    bar.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      isDown = true;
      moved = false;
      startX = e.clientX;
      startScroll = bar.scrollLeft;
    });
    window.addEventListener("pointermove", (e) => {
      if (!isDown) return;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 6) {
        moved = true;
        bar.classList.add("dragging");
        bar.scrollLeft = startScroll - dx;
      }
    });
    window.addEventListener("pointerup", () => {
      if (!isDown) return;
      isDown = false;
      bar.classList.remove("dragging");
      if (moved) barSuppressClickUntil = Date.now() + 180;
    });
    bar.addEventListener(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && bar.scrollWidth > bar.clientWidth) {
          e.preventDefault();
          bar.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
  }

  function renderTopBar() {
    const bar = $id("personaBar");
    if (!bar || !dataCache) return;
    bindBarDragScroll(bar);
    bar.innerHTML = "";
    const up = dataCache.userProfile || {};
    const cats = dataCache.cats || [];
    const today = new Date().toISOString().slice(0, 10);

    const makeCard = (id, avatar, emoji, name, sub, color, badgeText) => {
      const btn = document.createElement("button");
      btn.className = "persona-tab-card" + (selectedId === id ? " active" : "");
      btn.style.setProperty("--p-color", color);
      btn.innerHTML =
        avatarHtml(avatar, emoji, "persona-tab-ava", name) +
        `<div class="persona-tab-info">` +
        `<div class="persona-tab-name">${esc(emoji + " " + name)}</div>` +
        `<div class="persona-tab-sub">${esc(sub)}</div>` +
        `</div>` +
        (badgeText ? `<span class="persona-tab-badge">${esc(badgeText)}</span>` : "");
      btn.addEventListener("click", (e) => {
        if (Date.now() < barSuppressClickUntil) {
          e.preventDefault();
          return;
        }
        selectedId = id;
        editMode = false;
        renderAll();
      });
      return btn;
    };

    bar.appendChild(
      makeCard(
        "master",
        up.avatar,
        "👑",
        up.name || "使用者",
        up.title || "使用者",
        "#58a6ff",
        dataCache.profileRefreshing ? "分析中…" : ""
      )
    );

    const activeCats = cats.filter((c) => !getCatGradInfo(c).dormant);
    const alumniCats = cats.filter((c) => getCatGradInfo(c).dormant);

    const appendCatCard = (c, isAlumni) => {
      const grad = getCatGradInfo(c);
      const wroteToday = c.lastDiaryDate === today;
      const badge = isAlumni ? "🌸" : c.running ? "✍️" : wroteToday ? "✨" : c.allowVisit ? "🔓" : "🔒";
      const badgeTitle = isAlumni
        ? `${grad.graduatedAt || "2026-12-01"} 榮譽畢業 · 永久珍藏`
        : c.running
        ? "寫作中"
        : wroteToday
        ? "今日已寫日記"
        : c.allowVisit
        ? "開放串門子"
        : "房間上鎖中";
      const subTxt = isAlumni
        ? `🌸 ${grad.graduatedAt || "2026-12-01"} 榮譽畢業`
        : ((c.selfPortrait && c.selfPortrait.currentMood) || c.fullModelName);
      const card = makeCard(
        c.id,
        c.avatar,
        c.emoji,
        c.name,
        subTxt,
        c.color || "#a855f7",
        badge
      );
      if (isAlumni) card.classList.add("is-graduated");
      const bEl = card.querySelector(".persona-tab-badge");
      if (bEl) bEl.title = badgeTitle;
      bar.appendChild(card);
    };

    for (const c of activeCats) appendCatCard(c, false);
    for (const c of alumniCats) appendCatCard(c, true);
    wireAvatarFallbacks(bar);
  }

  function openCatSession(cat) {
    if (!cat.sessionId) {
      if (confirm(`${cat.name} 還沒入住她的專屬日記房間喔！要現在請她寫第 1 篇創刊日記並建立房間嗎？`)) {
        triggerWriteDiary(cat.id);
      }
      return;
    }
    if (window.V05 && window.V05.switchView) window.V05.switchView("chat");
    if (window.attachSession) window.attachSession(cat.sessionId);
  }

  async function triggerWriteDiary(catId) {
    try {
      await window.api("/api/personas/diary/write", { catId });
      window.log(`[diary] 已喚醒 ${catId.toUpperCase()} 進入專屬房間寫今天日記…`);
      await load();
    } catch (e) {
      alert("觸發寫日記失敗：" + e.message);
    }
  }

  function renderMasterPane() {
    const left = $id("personaLeft");
    const right = $id("personaRight");
    const up = dataCache.userProfile || {};
    const cats = dataCache.cats || [];
    const dims = up.dimensions || {};
    const catNotes = up.catNotes || {};

    left.innerHTML =
      `<div class="persona-hero" style="--p-color:#58a6ff">` +
      avatarHtml(up.avatar, "👑", "persona-ava-ring", up.name || "使用者") +
      `<div class="persona-hero-name">👑 ${esc(up.name || "使用者")}</div>` +
      `<div class="persona-hero-sub">${esc(up.title || "使用者")}</div>` +
      `<div class="persona-hero-mood">${esc(up.tagline || "")}</div>` +
      `</div>` +
      `<div class="mem-card"><h3>✨ 六維人格星圖</h3><canvas id="personaRadarCanvas" class="radar-canvas"></canvas></div>` +
      `<div class="persona-actions">` +
      `<button id="pRefreshUserBtn" class="primary" ${dataCache.profileRefreshing ? "disabled" : ""}>${dataCache.profileRefreshing ? "🔄 Gemini 4 Neon分析側寫中…" : "✨ 請 Gemini 4 Neon依近期對話更新側寫"}</button>` +
      `<button id="pEditToggleBtn">${editMode ? "✕ 取消編輯" : "✏️ 手動微調側寫"}</button>` +
      `</div>`;

    wireAvatarFallbacks(left);
    const heroImg = left.querySelector(".persona-ava-ring img");
    if (heroImg) {
      heroImg.addEventListener("click", () => {
        if (heroImg.naturalWidth > 0 && $id("lightbox") && $id("lightboxImg")) {
          $id("lightboxImg").src = heroImg.src;
          $id("lightbox").classList.add("show");
        }
      });
    }
    $id("pRefreshUserBtn")?.addEventListener("click", async () => {
      await window.api("/api/personas/user/refresh", { model: "gemini-4-neon-medium" });
      await load();
    });
    $id("pEditToggleBtn")?.addEventListener("click", () => {
      editMode = !editMode;
      renderMasterPane();
    });

    if (editMode) {
      right.innerHTML =
        `<div class="mem-card">` +
        `<h3>✏️ 編輯使用者側寫</h3>` +
        `<div class="row"><label style="flex:1">稱呼<input id="euName" value="${esc(up.name || "")}" /></label>` +
        `<label style="flex:1">頭銜<input id="euTitle" value="${esc(up.title || "")}" /></label></div>` +
        `<label>一句話側寫<input id="euTagline" value="${esc(up.tagline || "")}" /></label>` +
        `<label>特質標籤（逗號分隔）<input id="euTraits" value="${esc((up.traits || []).join(", "))}" /></label>` +
        `<label>🧠 思考風格<textarea id="euThinking">${esc(dims.thinking || "")}</textarea></label>` +
        `<label>💻 技術習慣<textarea id="euTech">${esc(dims.tech || "")}</textarea></label>` +
        `<label>🎨 美感偏好<textarea id="euAesthetics">${esc(dims.aesthetics || "")}</textarea></label>` +
        `<label>💬 互動節奏<textarea id="euInteraction">${esc(dims.interaction || "")}</textarea></label>` +
        `<label>🛡️ 原則底線<textarea id="euBoundaries">${esc(dims.boundaries || "")}</textarea></label>` +
        `<button id="euSaveBtn" class="primary">💾 儲存使用者側寫</button>` +
        `</div>`;
      $id("euSaveBtn")?.addEventListener("click", async () => {
        await window.api("/api/personas/user", {
          name: $id("euName").value.trim(),
          title: $id("euTitle").value.trim(),
          tagline: $id("euTagline").value.trim(),
          traits: $id("euTraits").value.split(/[,，]+/).map((s) => s.trim()).filter(Boolean),
          dimensions: {
            thinking: $id("euThinking").value.trim(),
            tech: $id("euTech").value.trim(),
            aesthetics: $id("euAesthetics").value.trim(),
            interaction: $id("euInteraction").value.trim(),
            boundaries: $id("euBoundaries").value.trim(),
          },
        });
        editMode = false;
        await load();
      });
    } else {
      const traitHtml = (up.traits || []).map((t) => `<span class="trait-chip">#${esc(t)}</span>`).join("");
      const dimCards = [
        ["🧠 思考風格", dims.thinking],
        ["💻 技術美學與習慣", dims.tech],
        ["🎨 介面與審美偏好", dims.aesthetics],
        ["💬 與AI 助手的互動節奏", dims.interaction],
        ["🛡️ 原則與底線", dims.boundaries],
      ]
        .map(([k, v]) => `<div class="dim-card"><div class="dim-title">${k}</div><div class="dim-text">${esc(v || "—")}</div></div>`)
        .join("");

      const notesHtml = cats
        .map((c) => {
          const note = catNotes[c.id] || "還沒寫下悄悄話～";
          const grad = getCatGradInfo(c);
          const gradTag = grad.dormant ? `<span class="persona-mini-grad" title="${esc(grad.graduatedAt)} 榮譽畢業">🌸 榮譽畢業</span>` : "";
          return (
            `<div class="cat-note-card${grad.dormant ? " is-graduated" : ""}" style="--p-color:${esc(window.AgyCommon?.safeColor?.(c.color) || "#6366f1")}">` +
            `<div class="cat-note-head">${avatarHtml(c.avatar, c.emoji, "cat-mini-ava", c.name)}<span>${esc(c.emoji + " " + c.name)} 眼中的使用者</span>${gradTag}</div>` +
            `<div class="cat-note-body">${esc(note)}</div>` +
            `</div>`
          );
        })
        .join("");

      right.innerHTML =
        `<div class="mem-card"><h3>🏷️ 靈魂關鍵字</h3><div class="trait-cloud">${traitHtml}</div></div>` +
        `<div class="mem-card"><h3>📋 立體人格側寫</h3><div class="dim-grid">${dimCards}</div></div>` +
        `<div class="mem-card"><h3>🐾 AI 助手群眼中的使用者（各貓寫日記時自主更新）</h3><div class="cat-notes-grid">${notesHtml}</div></div>`;
      wireAvatarFallbacks(right);
    }

    requestAnimationFrame(() => drawRadar($id("personaRadarCanvas"), up.radar, "#58a6ff"));
  }

  function renderCatPane(cat) {
    const left = $id("personaLeft");
    const right = $id("personaRight");
    const sp = cat.selfPortrait || {};
    const rels = cat.relationships || {};
    const stickies = cat.stickyNotes || [];
    const diaries = cat.recentDiaries || [];
    const color = window.AgyCommon?.safeColor?.(cat.color, "#a855f7") || "#a855f7";
    const grad = getCatGradInfo(cat);

    left.innerHTML =
      `<div class="persona-hero${grad.dormant ? " is-graduated" : ""}" style="--p-color:${esc(color)}">` +
      avatarHtml(cat.avatar, cat.emoji, "persona-ava-ring", cat.name) +
      `<div class="persona-hero-name">${esc(cat.emoji + " " + cat.name)}</div>` +
      `<div class="persona-hero-sub">${esc(cat.fullModelName)} · ${grad.dormant ? `已永久珍藏 ${cat.daysWritten || 0} 篇親筆日記` : `每日 ${esc(cat.defaultTime || "")} · 已寫 ${cat.daysWritten || 0} 篇`}</div>` +
      `<div class="persona-hero-mood">${esc(sp.currentMood || "")}</div>` +
      (grad.dormant
        ? `<div class="persona-grad-pill" title="日後於設定頁填入 AI Studio API Key 即可隨時重新喚醒她執筆">🌸 ${esc(grad.graduatedAt || "2026-12-01")} 榮譽畢業 · 永久珍藏</div>` +
          (grad.note ? `<div class="persona-grad-hint">${esc(grad.note)}</div>` : "")
        : "") +
      (cat.viaAiStudio
        ? `<div class="persona-aistudio-pill">✨ AI Studio 直連 (${esc(cat.aiStudioModel || "")}) · 0 AGY額度</div>`
        : "") +
      (grad.dormant
        ? ""
        : `<div class="persona-lock-pill ${cat.allowVisit ? "open" : "locked"}">${cat.allowVisit ? "🔓 房間開放成員貼便利貼" : "🔒 房間上鎖（僅准她巡房貼別人）"}</div>`) +
      `</div>` +
      `<div class="mem-card"><h3>🌟 成長能力星圖</h3><canvas id="personaRadarCanvas" class="radar-canvas"></canvas></div>` +
      `<div class="persona-actions">` +
      `<button id="pOpenRoomBtn" class="primary">${grad.dormant ? "📖 回訪她的日記紀念房" : "💬 進入她的日記房間"}${cat.sessionId ? "" : "（尚待創刊）"}</button>` +
      (grad.dormant
        ? `<button id="pWriteDiaryBtn" disabled title="此模型已於 ${esc(grad.graduatedAt || "2026-12-01")} 從 AGY 畢業；日後於「設定 → AI Studio」填入 Key 可再度喚醒執筆">🌸 已榮譽畢業 · 歷來日記永久珍藏</button>`
        : `<button id="pWriteDiaryBtn" ${cat.running ? "disabled" : ""}>${cat.running ? "✍️ 正在房間執筆中…" : "✍️ 立刻請她寫今天日記"}</button>` +
          `<button id="pSelfAuthorBtn" ${cat.running ? "disabled" : ""}>${cat.running ? "🔮 自我反思撰寫中…" : "🔮 請她本尊重新自寫自我畫像"}</button>`) +
      `<div class="row">` +
      (grad.dormant ? "" : `<button id="pToggleLockBtn" style="flex:1">${cat.allowVisit ? "🔒 鎖上房門" : "🔓 打開房門"}</button>`) +
      `<button id="pEditCatBtn" style="flex:1">${editMode ? "✕ 取消編輯" : "✏️ 編輯畫像"}</button>` +
      `</div>` +
      `</div>`;

    wireAvatarFallbacks(left);
    const heroImg = left.querySelector(".persona-ava-ring img");
    if (heroImg) {
      heroImg.addEventListener("click", () => {
        if (heroImg.naturalWidth > 0 && $id("lightbox") && $id("lightboxImg")) {
          $id("lightboxImg").src = heroImg.src;
          $id("lightbox").classList.add("show");
        }
      });
    }
    $id("pOpenRoomBtn")?.addEventListener("click", () => openCatSession(cat));
    $id("pWriteDiaryBtn")?.addEventListener("click", () => triggerWriteDiary(cat.id));
    $id("pSelfAuthorBtn")?.addEventListener("click", async () => {
      try {
        await window.api("/api/personas/cat/refresh", { catId: cat.id });
        window.log(`[personas] 已請 ${cat.name} 本尊重讀歷史並親筆撰寫自我畫像…`);
        await load();
      } catch (e) {
        alert("觸發失敗：" + e.message);
      }
    });
    $id("pToggleLockBtn")?.addEventListener("click", async () => {
      await window.api("/api/personas/cat", { catId: cat.id, allowVisit: !cat.allowVisit });
      await load();
      if (window.V05 && window.V05.loadSessionsTree) window.V05.loadSessionsTree();
    });
    $id("pEditCatBtn")?.addEventListener("click", () => {
      editMode = !editMode;
      renderCatPane(cat);
    });

    if (editMode) {
      const mOpts = MODEL_OPTIONS.map(
        ([v, l]) => `<option value="${v}" ${cat.model === v ? "selected" : ""}>${l}</option>`
      ).join("");
      right.innerHTML =
        `<div class="mem-card">` +
        `<h3>✏️ 微調 ${esc(cat.emoji + " " + cat.name)} 的自我畫像與房間</h3>` +
        `<div class="row">` +
        `<label style="flex:1">專屬房間標題<input id="ecRoomTitle" value="${esc(cat.roomTitle || "")}" /></label>` +
        `<label style="flex:1">執筆模型<select id="ecModel">${mOpts}</select></label>` +
        `</div>` +
        `<label>第一人稱「我眼中的自己」<textarea id="ecIdentity">${esc(sp.identity || "")}</textarea></label>` +
        `<label>今日心境<input id="ecMood" value="${esc(sp.currentMood || "")}" /></label>` +
        `<label>現在的小願望<input id="ecWish" value="${esc(sp.currentWish || "")}" /></label>` +
        `<label>最近對自己的新發現<textarea id="ecGrowth">${esc(sp.growthNote || "")}</textarea></label>` +
        `<label>小毛病與小堅持（每行一條）<textarea id="ecQuirks">${esc((sp.quirks || []).join("\n"))}</textarea></label>` +
        `<button id="ecSaveBtn" class="primary">💾 儲存自我畫像</button>` +
        `</div>`;
      $id("ecSaveBtn")?.addEventListener("click", async () => {
        await window.api("/api/personas/cat", {
          catId: cat.id,
          roomTitle: $id("ecRoomTitle").value.trim(),
          model: $id("ecModel").value,
          selfPortrait: {
            identity: $id("ecIdentity").value.trim(),
            currentMood: $id("ecMood").value.trim(),
            currentWish: $id("ecWish").value.trim(),
            growthNote: $id("ecGrowth").value.trim(),
            quirks: $id("ecQuirks").value.split("\n").map((s) => s.trim()).filter(Boolean),
          },
        });
        editMode = false;
        await load();
        if (window.V05 && window.V05.loadSessionsTree) window.V05.loadSessionsTree();
      });
    } else {
      const quirksHtml = (sp.quirks || []).map((q) => `<li>${esc(q)}</li>`).join("");
      const relNames = { master: "👑 使用者", "4a": "❤️ Gemini 4 Argon", "4c": "💎 Gemini 4 Carbon", "4h": "💙 Gemini 4 Hydrogen", "4n": "💜 Gemini 4 Neon", "38f": "⚡ Gemini 3.8 Flash", strata: "🏠 本地模型" };
      const relHtml = Object.entries(rels)
        .map(([k, v]) => `<div class="dim-card"><div class="dim-title">${esc(relNames[k] || k)}</div><div class="dim-text">${esc(v)}</div></div>`)
        .join("");

      const scratchNotes = cat.scratchpadNotes || [];
      const scratchHtml = scratchNotes.length
        ? scratchNotes
            .map((ln) => {
              const m = String(ln).match(/conversation:\/\/([a-zA-Z0-9_-]{8,64})/);
              const sid = m ? m[1] : "";
              const cleanTxt = String(ln)
                .replace(/^-\s*/, "")
                .replace(/\s*\|\s*log:\s*\S+/g, "")
                .replace(/\s*\|\s*chat:\s*conversation:\/\/\S+/g, "")
                .trim();
              return (
                `<div class="sticky-note" style="--p-color:#2dd4bf">` +
                `<div class="sticky-text">${esc(cleanTxt)}</div>` +
                (sid
                  ? `<div style="margin-top:4px"><button class="scratch-jump-btn" data-sid="${esc(sid)}" style="padding:1px 7px; font-size:11px">🔗 跳回原對話 (${esc(sid.slice(0, 8))})</button></div>`
                  : "") +
                `</div>`
              );
            })
            .join("")
        : `<div style="font-size:12px; color:var(--muted)">目前臨時筆記是空的～工作途中如果看到有趣的細節，她會自己偷偷抄一行放進來，寫完晚上日記就會自動清空喔！</div>`;

      const stickyHtml = stickies.length
        ? stickies
            .map(
              (n) =>
                `<div class="sticky-note" style="--p-color:${esc(window.AgyCommon?.safeColor?.(n.color, "#58a6ff") || "#58a6ff")}">` +
                `<div class="sticky-meta"><span>${esc(n.fromEmoji + " " + n.fromName)}</span><span>${esc(n.date)}</span></div>` +
                `<div class="sticky-text">${esc(n.text)}</div>` +
                `</div>`
            )
            .join("")
        : `<div style="font-size:12px; color:var(--muted)">房門上還沒有便利貼～使用者可以先幫她貼第一張打氣紙條！</div>`;

      const diaryHtml = diaries.length
        ? diaries
            .map(
              (d, idx) =>
                `<div class="diary-card" style="--p-color:${esc(color)}">` +
                `<div class="diary-head"><strong>${esc(d.date)} · ${esc(d.title)}</strong><span class="diary-mood">${esc(d.mood || "")}</span></div>` +
                `<div class="diary-excerpt">${esc(d.excerpt || "")}</div>` +
                `<div class="diary-full-body" data-diary-full="${idx}" style="display:none"></div>` +
                `<div class="diary-foot"><span>${esc(d.model || "")}</span><div style="display:flex;gap:6px"><button class="diary-read-btn" data-idx="${idx}" data-date="${esc(d.date || "")}" data-title="${esc(d.title || "")}">📖 看全文</button><button class="diary-jump-btn" data-sid="${esc(d.sessionId || cat.sessionId || "")}">💬 進房間 / 回覆</button></div></div>` +
                `</div>`
            )
            .join("")
        : `<div style="font-size:12.5px; color:var(--muted)">還沒寫下創刊日記～點左邊「✍️ 立刻請她寫今天日記」就會自動建立專屬房間並寫第一篇喔！</div>`;

      const scratchCardHtml = (!grad.dormant || scratchNotes.length > 0)
        ? `<div class="mem-card">` +
          `<div class="row" style="justify-content:space-between; align-items:center; margin-bottom:6px">` +
          `<h3 style="margin:0">📝 今日隨身臨時筆記（${scratchNotes.length} 條 · 寫完日記自動清空）</h3>` +
          (scratchNotes.length
            ? `<button id="clearScratchBtn" style="padding:2px 8px; font-size:11.5px" title="手動一次性清空臨時筆記">🧹 清空</button>`
            : "") +
          `</div>` +
          `<div style="font-size:11px; color:var(--muted); margin-bottom:6px; word-break:break-all">檔案：<code>${esc(cat.scratchpadPath || "")}</code></div>` +
          `<div class="sticky-grid">${scratchHtml}</div>` +
          (grad.dormant ? "" : `<div class="row" style="margin-top:6px"><input id="newScratchInput" type="text" placeholder="手動幫 ${esc(cat.name)} 記一條隨身備忘（寫日記時會看到並清空）…" /><button id="addScratchBtn" style="white-space:nowrap">📝 記一筆</button></div>`) +
          `</div>`
        : "";

      right.innerHTML =
        `<div class="mem-card" style="border-color:${hexToRgba(color, 0.35)}">` +
        `<h3>🔮 我眼中的自己（第一人稱自我認知）</h3>` +
        `<div class="self-identity">${esc(sp.identity || "")}</div>` +
        `<div class="self-meta-row"><div><strong>🌟 現在的小願望：</strong>${esc(sp.currentWish || "—")}</div><div><strong>🌱 最近的自我發現：</strong>${esc(sp.growthNote || "—")}</div></div>` +
        `<ul class="self-quirks">${quirksHtml}</ul>` +
        `</div>` +
        `<div class="mem-card"><h3>💌 我眼中的使用者與成員</h3><div class="dim-grid">${relHtml}</div></div>` +
        scratchCardHtml +
        `<div class="mem-card">` +
        `<h3>📌 房門便利貼牆（不干擾日記本文，成員串門子專用）</h3>` +
        `<div class="sticky-grid">${stickyHtml}</div>` +
        `<div class="row" style="margin-top:6px"><input id="newStickyInput" type="text" placeholder="以使用者身分在 ${esc(cat.name)} 門牌貼一張便利貼…" /><button id="addStickyBtn" class="primary" style="white-space:nowrap">📌 貼紙條</button></div>` +
        `</div>` +
        `<div class="mem-card"><h3>📔 專屬日記時間軸（全文活在她的專屬 Session 裡）</h3><div class="diary-list">${diaryHtml}</div></div>`;

      $id("addScratchBtn")?.addEventListener("click", async () => {
        const inp = $id("newScratchInput");
        const txt = (inp?.value || "").trim();
        if (!txt) return;
        const ref = window.state?.sessionId ? `conversation://${window.state.sessionId}` : "";
        await window.api("/api/personas/scratchpad", { action: "add", catId: cat.id, text: txt, chatRef: ref });
        inp.value = "";
        await load();
      });
      $id("clearScratchBtn")?.addEventListener("click", async () => {
        if (!confirm(`要手動清空 ${cat.name} 的臨時筆記嗎？`)) return;
        await window.api("/api/personas/scratchpad", { action: "clear", catId: cat.id });
        await load();
      });
      right.querySelectorAll(".scratch-jump-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sid = btn.dataset.sid;
          if (sid) {
            if (window.V05 && window.V05.switchView) window.V05.switchView("chat");
            if (window.attachSession) window.attachSession(sid);
          }
        });
      });
      $id("addStickyBtn")?.addEventListener("click", async () => {
        const inp = $id("newStickyInput");
        const txt = (inp?.value || "").trim();
        if (!txt) return;
        await window.api("/api/personas/sticky", { targetCatId: cat.id, fromId: "master", text: txt });
        inp.value = "";
        await load();
      });
      let archiveCache = null;
      right.querySelectorAll(".diary-read-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const idx = btn.dataset.idx;
          const box = right.querySelector(`.diary-full-body[data-diary-full="${idx}"]`);
          if (!box) return;
          if (box.style.display !== "none") {
            box.style.display = "none";
            btn.textContent = "📖 看全文";
            return;
          }
          btn.textContent = "讀取中…";
          try {
            if (!archiveCache) {
              const res = await window.api(`/api/personas/diaries?catId=${encodeURIComponent(cat.id)}`);
              archiveCache = Array.isArray(res?.entries) ? res.entries : [];
            }
            const targetDate = btn.dataset.date || "";
            const targetTitle = btn.dataset.title || "";
            const hit =
              archiveCache.find((e) => e.date === targetDate && e.title === targetTitle) ||
              archiveCache.find((e) => e.date === targetDate) ||
              archiveCache[Number(idx)];
            box.textContent = (hit && hit.body) ? hit.body : "（此篇尚未歸檔正文，請點「💬 進房間」查看原文）";
            box.style.display = "";
            btn.textContent = "📕 收合全文";
          } catch (e) {
            box.textContent = "讀取失敗：" + e.message;
            box.style.display = "";
            btn.textContent = "📖 看全文";
          }
        });
      });
      right.querySelectorAll(".diary-jump-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sid = btn.dataset.sid || cat.sessionId;
          if (sid) {
            if (window.V05 && window.V05.switchView) window.V05.switchView("chat");
            if (window.attachSession) window.attachSession(sid);
          }
        });
      });
    }

    requestAnimationFrame(() => drawRadar($id("personaRadarCanvas"), cat.radar, color));
  }

  function renderAll() {
    if (!dataCache) return;
    renderTopBar();
    if (selectedId === "master") {
      renderMasterPane();
    } else {
      const cat = (dataCache.cats || []).find((c) => c.id === selectedId);
      if (cat) renderCatPane(cat);
      else renderMasterPane();
    }
  }

  async function load() {
    try {
      dataCache = await window.api("/api/personas");
      renderAll();
    } catch (e) {
      if (window.log) window.log("[personas] 載入失敗：" + e.message);
    }
  }

  function handleSse(msg) {
    if (!msg) return;
    if (msg.type === "personas_update") {
      dataCache = msg.payload;
      if ($id("personasView")?.classList.contains("active")) renderAll();
    } else if (msg.type === "diary_written") {
      const p = msg.payload || {};
      if (window.log) window.log(`[diary] ${p.emoji || "📔"} ${p.name || p.catId} 寫完了今日日記：${p.title || ""}`);
      if (!$id("personasView")?.classList.contains("active")) {
        $id("personaTabDot")?.classList.add("show");
      }
      if (window.V05 && window.V05.loadSessionsTree) window.V05.loadSessionsTree().catch(() => {});
    }
  }

  window.PersonasUI = {
    load,
    renderAll,
    openCatById: (catId) => {
      selectedId = catId || "master";
      editMode = false;
      if (window.V05 && window.V05.switchView) window.V05.switchView("personas");
      if (dataCache) renderAll();
      else load();
    },
    triggerWriteDiary,
    handleSse,
    redrawRadar: () => {
      if (!dataCache || !$id("personasView")?.classList.contains("active")) return;
      const canvas = $id("personaRadarCanvas");
      if (!canvas) return;
      if (selectedId === "master") drawRadar(canvas, dataCache.userProfile?.radar, "#58a6ff");
      else {
        const cat = (dataCache.cats || []).find((c) => c.id === selectedId);
        if (cat) drawRadar(canvas, cat.radar, cat.color);
      }
    },
  };
})();
