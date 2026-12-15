/* ============================================================================
 * AGY WebUI — AI Studio-style Sticky User Prompt Pill (V1.2 Smooth)
 * ----------------------------------------------------------------------------
 * 獨立零侵入模組：同時支援「主聊天視窗 (#chat)」與「所有浮動視窗 (chat_dock.js)」
 *
 * 行為設計（復刻 AI Studio 60fps 捲動吸頂體驗）：
 * 1. 當你正在往下讀 AI 的長回覆、該輪次的提問氣泡已經捲出視窗頂端時，
 *    對齊對話欄右緣自動浮現半透明磨砂「吸頂提問氣泡」（並智慧避開右上角助手空間按鈕）。
 * 2. 往下捲到下一輪新提問逼近頂部時，舊氣泡會隨下一則提問「物理推擠上移交棒」；
 *    往上捲回原提問時自然淡出。
 * 3. 點擊氣泡以動態追蹤 rAF 緩動絲滑捲回原提問（防 content-visibility 漂移、零頓挫）。
 * 4. 絕不更動原訊息 DOM（完全相容 timeline_minimap / long_chat_perf / chat_dock）。
 * 5. 可透過 window.AgyStickyPrompt.setEnabled(false) 隨時開關（記憶於 localStorage）。
 * ============================================================================ */
(() => {
  "use strict";

  const LS_KEY = "agy_sticky_prompt_enabled_v1";
  let enabled = localStorage.getItem(LS_KEY) !== "0";

  // ── 1. 注入獨立樣式 ────────────────────────────────────────────────────────
  const STYLE_ID = "agy-sticky-prompt-style";
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = `
      .agy-sp-pill {
        position: fixed;
        z-index: 48;
        max-width: min(460px, 68vw);
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 7px 11px 7px 12px;
        border-radius: 14px;
        background: rgba(24, 34, 56, 0.86);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(99, 149, 255, 0.34);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        color: #e2e8f0;
        font-size: 13px;
        line-height: 1.45;
        cursor: pointer;
        user-select: none;
        opacity: 0;
        transform: translate3d(0, -8px, 0);
        pointer-events: none;
        will-change: transform, opacity;
        transition: opacity 0.14s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.16s ease, background 0.16s ease;
      }
      .agy-sp-pill.is-dock {
        z-index: 1205;
        max-width: 280px;
        padding: 5px 9px 5px 10px;
        font-size: 12px;
        border-radius: 11px;
      }
      .agy-sp-pill.is-visible {
        opacity: 1;
        transform: translate3d(0, 0, 0);
        pointer-events: auto;
      }
      .agy-sp-pill:hover {
        background: rgba(30, 44, 72, 0.94);
        border-color: rgba(129, 174, 255, 0.58);
      }
      .agy-sp-pill.is-minimized {
        padding: 5px 8px;
        gap: 0;
        border-radius: 999px;
        opacity: 0.72;
        background: rgba(24, 34, 56, 0.72);
      }
      .agy-sp-pill.is-minimized:hover {
        opacity: 1;
        background: rgba(30, 44, 72, 0.94);
      }
      .agy-sp-pill.is-minimized .agy-sp-text,
      .agy-sp-pill.is-minimized .agy-sp-actions {
        display: none !important;
      }
      .agy-sp-pill.is-minimized .agy-sp-badge {
        margin-top: 0;
        background: transparent;
        border-color: transparent;
        padding: 0 2px;
        font-size: 13px;
      }
      .agy-sp-badge {
        flex: 0 0 auto;
        font-size: 11px;
        line-height: 1.4;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(59, 130, 246, 0.22);
        color: #93c5fd;
        border: 1px solid rgba(96, 165, 250, 0.28);
        margin-top: 1px;
      }
      .agy-sp-text {
        flex: 1 1 auto;
        min-width: 0;
        white-space: pre-wrap;
        word-break: break-word;
        overflow: hidden;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }
      .agy-sp-pill.is-expanded .agy-sp-text {
        display: block;
        -webkit-line-clamp: unset;
        max-height: 36vh;
        overflow-y: auto;
      }
      .agy-sp-actions {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        gap: 3px;
        margin-left: 2px;
      }
      .agy-sp-btn {
        border: 0;
        background: transparent;
        color: #94a3b8;
        font-size: 12px;
        line-height: 1;
        padding: 3px 5px;
        border-radius: 6px;
        cursor: pointer;
        transition: background 0.14s, color 0.14s;
      }
      .agy-sp-btn:hover {
        background: rgba(148, 163, 184, 0.18);
        color: #f8fafc;
      }
      .agy-sp-flash {
        outline: 2px solid rgba(96, 165, 250, 0.85) !important;
        outline-offset: 3px;
        transition: outline-color 0.6s ease;
      }
    `;
    document.head.appendChild(st);
  }

  // ── 2. 抽取提問純文字 ──────────────────────────────────────────────────────
  function formatPromptPreview(raw, hasMedia) {
    let text = String(raw || "")
      .replace(/\r\n/g, "\n")
      .replace(/\n[ \t]*\n+/g, "\n")
      .trim();
    const imgMatches = text.match(/\[圖片#\d+\]/g) || [];
    const vidMatches = text.match(/\[影片#\d+\]/g) || [];
    if (imgMatches.length || vidMatches.length) {
      text = text
        .replace(/\[(?:圖片|影片)#\d+\]/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\n[ \t]*\n+/g, "\n")
        .trim();
      const badges = [];
      if (imgMatches.length) badges.push(imgMatches.length > 1 ? `🖼️×${imgMatches.length}` : "🖼️");
      if (vidMatches.length) badges.push(vidMatches.length > 1 ? `🎬×${vidMatches.length}` : "🎬");
      const prefix = badges.join(" ");
      return text ? `${prefix} ${text}` : `${prefix} 圖片 / 影片`;
    }
    if (text) return text;
    if (hasMedia) return "🖼️ 圖片 / 附件";
    return "";
  }

  function extractMainUserText(el) {
    if (!el) return "";
    const raw =
      (el._record && el._record.rawText) ||
      (el.querySelector(".msg-body") ? el.querySelector(".msg-body").innerText : "") ||
      el.innerText ||
      "";
    const hasMedia = Boolean(el.querySelector("img, video, .att-card, .attachment"));
    return formatPromptPreview(raw, hasMedia);
  }

  function extractDockUserText(el) {
    if (!el) return "";
    const txtEl = el.querySelector(".cd-msg-text") || el.querySelector(".cd-bubble");
    const raw = txtEl ? txtEl.innerText : "";
    const hasMedia = Boolean(el.querySelector(".cd-att-img, .cd-att-vid, .cd-att-file"));
    return formatPromptPreview(raw, hasMedia);
  }

  // ── 3. 通用吸頂控制器（主視窗 & 浮動視窗共用） ────────────────────────────
  const controllers = new Map(); // scrollEl -> controller

  function attachStickyController(scrollEl, opts) {
    if (!scrollEl || controllers.has(scrollEl)) return;

    const pill = document.createElement("div");
    pill.className = "agy-sp-pill" + (opts.isDock ? " is-dock" : "");
    pill.title = "點擊平滑捲回這則提問";
    pill.innerHTML = `
      <span class="agy-sp-badge">📌</span>
      <div class="agy-sp-text"></div>
      <div class="agy-sp-actions">
        <button type="button" class="agy-sp-btn agy-sp-expand" title="展開 / 收合全文" style="display:none;">▾</button>
        <button type="button" class="agy-sp-btn agy-sp-close" title="收成迷你圖釘（隨時可點回）">✕</button>
      </div>
    `;
    document.body.appendChild(pill);

    const textEl = pill.querySelector(".agy-sp-text");
    const expandBtn = pill.querySelector(".agy-sp-expand");
    const closeBtn = pill.querySelector(".agy-sp-close");

    let activeUserEl = null;
    let dismissedForEl = null;
    let rafId = 0;
    let jumpRafId = 0;
    let cachedUsers = [];
    let usersDirty = true;
    let lastCandidateIdx = -1;
    let lastTop = -1;
    let lastRight = -1;
    let lastMaxW = -1;
    let lastZ = "";
    let lastPushY = 0;
    let lastClipTop = 0;
    let cachedPillH = 44;

    function getUserNodes() {
      if (usersDirty) {
        cachedUsers = Array.from(scrollEl.querySelectorAll(opts.userSelector));
        usersDirty = false;
        if (lastCandidateIdx >= cachedUsers.length) lastCandidateIdx = cachedUsers.length - 1;
      }
      return cachedUsers;
    }

    const moScroll = new MutationObserver(() => {
      usersDirty = true;
      schedule();
    });
    moScroll.observe(scrollEl, { childList: true });

    function cancelPendingJump() {
      if (jumpRafId) {
        cancelAnimationFrame(jumpRafId);
        jumpRafId = 0;
      }
    }

    scrollEl.addEventListener("wheel", cancelPendingJump, { passive: true });
    scrollEl.addEventListener("touchstart", cancelPendingJump, { passive: true });
    scrollEl.addEventListener("pointerdown", cancelPendingJump, { passive: true });

    // 60fps 動態追蹤平滑捲動：每幀重算目標真實位置，徹底消除 content-visibility 漂移與中途頓挫
    function jumpToTarget(targetEl) {
      if (!targetEl || !document.contains(targetEl)) return;
      cancelPendingJump();
      if (!opts.isDock && typeof window.setChatAutoFollow === "function") {
        window.setChatAutoFollow(false);
      }

      const startAt = performance.now();
      const maxDuration = 420;
      let prevTime = startAt;

      const step = (now) => {
        if (!document.contains(targetEl) || !document.contains(scrollEl)) {
          jumpRafId = 0;
          return;
        }
        const dt = Math.min(40, Math.max(8, now - prevTime));
        prevTime = now;

        const cRect = scrollEl.getBoundingClientRect();
        const tRect = targetEl.getBoundingClientRect();
        const delta = tRect.top - cRect.top - 16;

        if (Math.abs(delta) <= 1.5 || now - startAt >= maxDuration) {
          if (Math.abs(delta) > 1.5) {
            scrollEl.scrollTop = Math.max(0, Math.round(scrollEl.scrollTop + delta));
          }
          jumpRafId = 0;
          return;
        }

        // 指數衰減追蹤：遠距離快速滑動、近距離絲滑減速，且即時吸收中途高度變化
        const factor = 1 - Math.exp(-dt / 72);
        let move = delta * factor;
        if (Math.abs(move) < 1.2) move = Math.sign(delta) * 1.2;
        const prevScroll = scrollEl.scrollTop;
        scrollEl.scrollTop = Math.max(0, prevScroll + move);

        // 若已碰到捲軸頂端或底端無法再動就結束
        if (Math.abs(scrollEl.scrollTop - prevScroll) < 0.5 && Math.abs(move) >= 1) {
          jumpRafId = 0;
          return;
        }
        jumpRafId = requestAnimationFrame(step);
      };

      jumpRafId = requestAnimationFrame(step);
      targetEl.classList.add("agy-sp-flash");
      setTimeout(() => targetEl && targetEl.classList.remove("agy-sp-flash"), 950);
    }

    pill.addEventListener("click", (e) => {
      if (e.target.closest(".agy-sp-btn")) return;
      if (pill.classList.contains("is-minimized")) {
        dismissedForEl = null;
        pill.classList.remove("is-minimized");
        pill.title = "點擊平滑捲回這則提問";
        schedule();
        return;
      }
      if (!activeUserEl || !document.contains(activeUserEl)) return;
      jumpToTarget(activeUserEl);
    });

    let lastAvoidTop = 8;
    function syncAvoidTop(px) {
      if (opts.isDock) return;
      const v = Math.max(8, Math.round(px));
      if (v !== lastAvoidTop) {
        lastAvoidTop = v;
        scrollEl.style.setProperty("--sp-avoid-top", `${v}px`);
      }
    }

    expandBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const exp = pill.classList.toggle("is-expanded");
      expandBtn.textContent = exp ? "▴" : "▾";
      requestAnimationFrame(schedule);
    });

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissedForEl = activeUserEl;
      pill.classList.remove("is-expanded");
      pill.classList.add("is-minimized");
      pill.title = "點擊恢復顯示吸頂提問";
      schedule();
    });

    function hide() {
      activeUserEl = null;
      if (lastPushY !== 0) {
        lastPushY = 0;
        pill.style.transform = "";
      }
      if (lastClipTop !== 0) {
        lastClipTop = 0;
        pill.style.clipPath = "";
      }
      pill.classList.remove("is-visible", "is-expanded", "is-minimized");
      pill.title = "點擊平滑捲回這則提問";
      syncAvoidTop(8);
    }

    function updateNow() {
      rafId = 0;
      if (!enabled || !document.contains(scrollEl)) {
        hide();
        return;
      }
      const cRect = scrollEl.getBoundingClientRect();
      if (cRect.width < 80 || cRect.height < 80) {
        hide();
        return;
      }

      const userNodes = getUserNodes();
      if (!userNodes.length) {
        hide();
        return;
      }

      // 均攤 O(1) 查找最後一則「已完全捲出視窗頂端」的提問氣泡（從上次索引雙向微調，跳過 height=0 折疊節點）
      const topThreshold = cRect.top + 8;
      let candidateIdx = -1;
      const n = userNodes.length;
      if (lastCandidateIdx >= 0 && lastCandidateIdx < n) {
        let idx = lastCandidateIdx;
        // 若上次索引的節點已不滿足（往上捲），往左退
        while (idx >= 0) {
          const r = userNodes[idx].getBoundingClientRect();
          if (r.height > 0 && r.bottom < topThreshold) break;
          idx--;
        }
        candidateIdx = idx;
        // 往右推進到最後一個滿足 r.bottom < topThreshold 的可見節點
        for (let i = idx + 1; i < n; i++) {
          const r = userNodes[i].getBoundingClientRect();
          if (r.height === 0) continue;
          if (r.bottom < topThreshold) {
            candidateIdx = i;
          } else {
            break;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const r = userNodes[i].getBoundingClientRect();
          if (r.height === 0) continue;
          if (r.bottom < topThreshold) {
            candidateIdx = i;
          } else {
            break;
          }
        }
      }
      lastCandidateIdx = candidateIdx;

      if (candidateIdx < 0) {
        dismissedForEl = null;
        hide();
        return;
      }

      const targetUser = userNodes[candidateIdx];
      const isDismissed = Boolean(dismissedForEl && dismissedForEl === targetUser);
      if (dismissedForEl && dismissedForEl !== targetUser) {
        dismissedForEl = null;
      }
      pill.classList.toggle("is-minimized", isDismissed);
      pill.title = isDismissed ? "點擊恢復顯示吸頂提問" : "點擊平滑捲回這則提問";

      const topPad = opts.isDock ? 8 : 10;
      let pillTop = Math.round(cRect.top + topPad);

      // 物理交棒推擠：當下一則提問往上靠近吸頂氣泡底部時，順著將舊氣泡平滑頂出畫面
      let pushY = 0;
      if (candidateIdx + 1 < userNodes.length) {
        const nextRect = userNodes[candidateIdx + 1].getBoundingClientRect();
        const pillBottom = pillTop + cachedPillH + 10;
        if (nextRect.top < cRect.top + 8) {
          hide();
          return;
        }
        if (nextRect.top < pillBottom && !isDismissed) {
          pushY = Math.round(nextRect.top - pillBottom);
        }
      }

      if (activeUserEl !== targetUser) {
        const txt = opts.extractText(targetUser);
        if (!txt) {
          hide();
          return;
        }
        activeUserEl = targetUser;
        pill.classList.remove("is-expanded");
        expandBtn.textContent = "▾";
        textEl.textContent = txt;
        const needExpand = txt.length > 52 || txt.includes("\n");
        expandBtn.style.display = needExpand ? "" : "none";
        // 更新快取高度供物理推擠使用
        cachedPillH = Math.max(34, pill.offsetHeight || 44);
      }

      // 計算定位：僅在座標真正改變時寫入 style，減少重排
      let nextMaxW, nextRight;
      if (opts.isDock) {
        const rightPad = 14;
        nextMaxW = Math.max(140, Math.min(280, Math.round(cRect.width - rightPad - 16)));
        nextRight = Math.max(8, Math.round(window.innerWidth - cRect.right + rightPad));
      } else {
        let anchorRight = cRect.right - 34;
        const uRect = targetUser.getBoundingClientRect();
        if (uRect.width > 0 && uRect.right > cRect.left + 80) {
          anchorRight = uRect.right;
        } else {
          for (let i = userNodes.length - 1; i >= 0; i--) {
            const rr = userNodes[i].getBoundingClientRect();
            if (rr.width > 0 && rr.right > cRect.left + 80) {
              anchorRight = rr.right;
              break;
            }
          }
        }

        const dockBtn = document.getElementById("chatDockBtn");
        if (isDismissed) {
          // 迷你圖釘模式：停靠在最右側留白處（助手空間按鈕正下方），完全不壓訊息文字或 😊↩⋮ 操作列
          anchorRight = cRect.right - 28;
          if (dockBtn) {
            const dRect = dockBtn.getBoundingClientRect();
            if (dRect.width > 0 && dRect.height > 0) {
              anchorRight = Math.min(cRect.right - 20, Math.round(dRect.right));
              pillTop = Math.max(pillTop, Math.round(dRect.bottom + 8));
            }
          }
        } else if (dockBtn) {
          const dRect = dockBtn.getBoundingClientRect();
          if (
            dRect.width > 0 &&
            dRect.height > 0 &&
            dRect.top < pillTop + 52 &&
            dRect.bottom > pillTop - 6
          ) {
            anchorRight = Math.min(anchorRight, dRect.left - 14);
          }
        }

        if (!isDismissed) {
          anchorRight = Math.min(anchorRight, cRect.right - 34);
        }
        anchorRight = Math.max(anchorRight, cRect.left + 200);
        nextMaxW = Math.max(180, Math.min(460, Math.round(anchorRight - cRect.left - 24)));
        nextRight = Math.max(8, Math.round(window.innerWidth - anchorRight));
      }

      if (nextMaxW !== lastMaxW) {
        lastMaxW = nextMaxW;
        pill.style.maxWidth = `${nextMaxW}px`;
      }
      if (pillTop !== lastTop) {
        lastTop = pillTop;
        pill.style.top = `${pillTop}px`;
      }
      if (nextRight !== lastRight) {
        lastRight = nextRight;
        pill.style.right = `${nextRight}px`;
      }

      if (opts.isDock) {
        const winEl = scrollEl.closest(".cd-win");
        if (winEl) {
          const wz = parseInt(winEl.style.zIndex || "1200", 10);
          const nextZ = String((Number.isNaN(wz) ? 1200 : wz) + 2);
          if (nextZ !== lastZ) {
            lastZ = nextZ;
            pill.style.zIndex = nextZ;
          }
        }
      }

      if (pushY !== lastPushY) {
        lastPushY = pushY;
        pill.style.transform = pushY ? `translate3d(0, ${pushY}px, 0)` : "";
      }

      // 物理推擠交棒時，把超出對話區頂部邊界 (cRect.top) 的上半截俐落裁切，絕不爬上頂部工具列或 /compact 按鈕
      const clipTop = Math.max(0, Math.round(cRect.top - (pillTop + pushY)));
      if (clipTop !== lastClipTop) {
        lastClipTop = clipTop;
        pill.style.clipPath = clipTop > 0 ? `inset(${clipTop}px 0 0 0)` : "";
      }

      pill.classList.add("is-visible");
      if (!opts.isDock) {
        if (isDismissed) {
          syncAvoidTop(8);
        } else {
          const realH = Math.max(34, pill.offsetHeight || cachedPillH || 44);
          syncAvoidTop((pillTop + pushY + realH) - cRect.top + 8);
        }
      }
    }

    function schedule() {
      if (!rafId) rafId = requestAnimationFrame(updateNow);
    }

    scrollEl.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) ro.observe(scrollEl);

    // 浮動視窗拖曳移動時也同步位置
    const winEl = opts.isDock ? scrollEl.closest(".cd-win") : null;
    const moWin = winEl
      ? new MutationObserver(schedule)
      : null;
    if (moWin && winEl) moWin.observe(winEl, { attributes: true, attributeFilter: ["style", "class"] });

    const ctrl = {
      scrollEl,
      pill,
      schedule,
      hide,
      destroy() {
        cancelPendingJump();
        scrollEl.removeEventListener("scroll", schedule);
        scrollEl.removeEventListener("wheel", cancelPendingJump);
        scrollEl.removeEventListener("touchstart", cancelPendingJump);
        scrollEl.removeEventListener("pointerdown", cancelPendingJump);
        window.removeEventListener("resize", schedule);
        if (ro) ro.disconnect();
        if (moWin) moWin.disconnect();
        moScroll.disconnect();
        pill.remove();
        controllers.delete(scrollEl);
      },
    };
    controllers.set(scrollEl, ctrl);
    schedule();
  }

  // ── 4. 自動掛載主聊天視窗 + 動態偵測新開的浮動 chat_dock ──────────────────
  function scanAndAttach() {
    const mainChat = document.getElementById("chat");
    if (mainChat) {
      attachStickyController(mainChat, {
        isDock: false,
        userSelector: ":scope > .msg.user",
        extractText: extractMainUserText,
      });
    }

    document.querySelectorAll(".cd-messages").forEach((feed) => {
      attachStickyController(feed, {
        isDock: true,
        userSelector: ".cd-msg.is-right",
        extractText: extractDockUserText,
      });
    });

    // 清理已被關閉移除的浮動視窗控制器
    for (const [el, ctrl] of Array.from(controllers.entries())) {
      if (!document.contains(el)) ctrl.destroy();
    }
  }

  let scanTimer = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scanAndAttach();
    }, 150);
  }

  const bodyObserver = new MutationObserver((mutations) => {
    for (let i = 0; i < mutations.length; i++) {
      if (mutations[i].addedNodes.length || mutations[i].removedNodes.length) {
        scheduleScan();
        return;
      }
    }
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanAndAttach);
  } else {
    scanAndAttach();
  }

  // ── 5. 暴露外部控制 API（方便日後綁進 ui_settings.js） ────────────────────
  window.AgyStickyPrompt = {
    isEnabled: () => enabled,
    setEnabled(val) {
      enabled = Boolean(val);
      localStorage.setItem(LS_KEY, enabled ? "1" : "0");
      controllers.forEach((c) => (enabled ? c.schedule() : c.hide()));
      return enabled;
    },
    refreshAll() {
      scanAndAttach();
      controllers.forEach((c) => c.schedule());
    },
  };
})();
