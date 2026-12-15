/* ============================================================================
 * AGY WebUI — Right-Edge Chat Timeline Minimap Ruler (Fixed Jump Drift)
 * Fixes:
 *   1) Anti-drift jump: temporarily unlocks `.msg-cv-auto` (content-visibility)
 *      before computing target scrollTop + multi-stage settle against lazy images
 *   2) Bottom-edge active lock: highlights the last tick when scrolled to bottom
 *   3) Auto-resync on async image load & chat container resize
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const escHtml = window.AgyCommon.escHtml;

  const chatEl = $("chat");
  const rulerEl = $("chatRuler");
  const ticksEl = $("chatRulerTicks");
  const popEl = $("chatRulerPop");
  if (!chatEl || !rulerEl || !ticksEl || !popEl) return;

  let entries = []; // { el, title, snippet, time, isDivider, tickEl }
  let rebuildTimer = null;
  let hidePopTimer = null;
  let activeIdx = -1;
  let jumpToken = 0;

  function cleanOneLine(s, maxLen = 46) {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    if (!t) return "";
    return t.length > maxLen ? t.slice(0, maxLen) + "…" : t;
  }

  function extractAiSnippet(aiEl) {
    if (!aiEl) return "";
    if (aiEl._record && aiEl._record.rawText) {
      return cleanOneLine(aiEl._record.rawText.replace(/[#*`>]+/g, " "), 135);
    }
    const bodies = aiEl.querySelectorAll(".msg-body");
    const parts = [];
    for (const b of bodies) {
      const txt = (b.textContent || "").trim();
      if (txt) parts.push(txt);
    }
    return cleanOneLine(parts.join(" "), 135);
  }

  function extractTime(el) {
    const tag = el.querySelector(".role-tag");
    if (!tag) return "";
    const m = (tag.textContent || "").match(/\b(\d{2}:\d{2})\b/);
    return m ? m[1] : "";
  }

  function showPreview(ent, idx, tickBtn) {
    if (hidePopTimer) { clearTimeout(hidePopTimer); hidePopTimer = null; }
    const timeHtml = ent.time ? `<span class="crp-time">${escHtml(ent.time)}</span>` : "";
    const numHtml = `<span class="crp-num">#${idx + 1}</span>`;
    popEl.innerHTML =
      `<div class="crp-head"><span class="crp-title">${escHtml(ent.title)}</span><span class="crp-meta">${numHtml}${timeHtml}</span></div>` +
      (ent.snippet ? `<div class="crp-body">${escHtml(ent.snippet)}</div>` : "");
    popEl.classList.add("show");
    // Align vertically to the hovered tick while clamping inside ruler bounds
    const rRect = rulerEl.getBoundingClientRect();
    const tRect = tickBtn.getBoundingClientRect();
    const popH = popEl.offsetHeight || 84;
    let topPx = (tRect.top - rRect.top) + (tRect.height / 2) - (popH / 2);
    const minTop = -rRect.top + 68;
    const maxTop = (window.innerHeight - rRect.top) - popH - 90;
    topPx = Math.max(minTop, Math.min(maxTop, topPx));
    popEl.style.top = `${Math.round(topPx)}px`;
  }

  function scheduleHidePreview() {
    if (hidePopTimer) clearTimeout(hidePopTimer);
    hidePopTimer = setTimeout(() => {
      popEl.classList.remove("show");
    }, 110);
  }

  function setActiveIndex(idx) {
    if (idx === activeIdx) return;
    if (activeIdx >= 0 && entries[activeIdx]?.tickEl) {
      entries[activeIdx].tickEl.classList.remove("active");
    }
    activeIdx = idx;
    if (entries[activeIdx]?.tickEl) {
      entries[activeIdx].tickEl.classList.add("active");
    }
  }

  function syncActive() {
    if (!entries.length) return;
    const maxScroll = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
    if (maxScroll > 0 && (maxScroll - chatEl.scrollTop) <= 10) {
      setActiveIndex(entries.length - 1);
      return;
    }
    const cRect = chatEl.getBoundingClientRect();
    const anchorY = cRect.top + cRect.height * 0.34;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < entries.length; i++) {
      const r = entries[i].el.getBoundingClientRect();
      // Prefer last message whose top is above anchorY, or closest overall
      if (r.top <= anchorY) {
        best = i;
        bestDist = 0;
      } else if (bestDist > 0) {
        const d = Math.abs(r.top - anchorY);
        if (d < bestDist) { bestDist = d; best = i; }
      }
    }
    setActiveIndex(best);
  }

  function jumpToEntry(ent, idx) {
    if (!ent || !ent.el || !ent.el.isConnected) return;
    const myToken = ++jumpToken;
    if (typeof window.setChatAutoFollow === "function") window.setChatAutoFollow(false);

    // 1) Temporarily unlock content-visibility (.msg-cv-auto) so browser measures exact heights
    const cvNodes = Array.from(chatEl.querySelectorAll(".msg-cv-auto"));
    for (const node of cvNodes) node.classList.remove("msg-cv-auto");

    const alignNow = () => {
      if (myToken !== jumpToken || !ent.el.isConnected) return;
      const cRect = chatEl.getBoundingClientRect();
      const eRect = ent.el.getBoundingClientRect();
      const targetTop = Math.max(0, chatEl.scrollTop + (eRect.top - cRect.top) - 18);
      chatEl.scrollTop = targetTop;
      setActiveIndex(idx);
    };

    // Force layout after unlocking .msg-cv-auto, then snap accurately
    void chatEl.offsetHeight;
    alignNow();

    // Cancel settle corrections if user starts manually scrolling/dragging
    let userInterrupted = false;
    const onUserInterrupt = () => { userInterrupted = true; };
    chatEl.addEventListener("wheel", onUserInterrupt, { passive: true, once: true });
    chatEl.addEventListener("touchstart", onUserInterrupt, { passive: true, once: true });
    chatEl.addEventListener("pointerdown", onUserInterrupt, { passive: true, once: true });

    // 2) Multi-stage settle to absorb lazy image decoding & late layout expansion
    const settle = () => {
      if (userInterrupted || myToken !== jumpToken) return;
      alignNow();
    };
    requestAnimationFrame(() => {
      settle();
      requestAnimationFrame(settle);
    });
    setTimeout(settle, 120);
    setTimeout(() => {
      chatEl.removeEventListener("wheel", onUserInterrupt);
      chatEl.removeEventListener("touchstart", onUserInterrupt);
      chatEl.removeEventListener("pointerdown", onUserInterrupt);
      // 3) Restore offscreen virtualization, THEN immediately re-align scrollTop
      //    so collapsing offscreen .msg-cv-auto nodes above target never pushes viewport down!
      if (myToken === jumpToken) {
        const keepUnlocked = new Set([ent.el]);
        if (ent.el.previousElementSibling) keepUnlocked.add(ent.el.previousElementSibling);
        if (ent.el.nextElementSibling) keepUnlocked.add(ent.el.nextElementSibling);
        if (window.LongChatPerf && typeof window.LongChatPerf.refresh === "function") {
          window.LongChatPerf.refresh();
          for (const k of keepUnlocked) k.classList.remove("msg-cv-auto");
        } else {
          for (const node of cvNodes) {
            if (node.isConnected && !keepUnlocked.has(node)) node.classList.add("msg-cv-auto");
          }
        }
        void chatEl.offsetHeight;
        if (!userInterrupted) {
          alignNow();
          requestAnimationFrame(() => {
            if (!userInterrupted && myToken === jumpToken) {
              alignNow();
              syncActive();
            }
          });
        } else {
          syncActive();
        }
      }
    }, 320);

    // Highlight flash on target element
    ent.el.classList.remove("msg-jump-flash");
    void ent.el.offsetWidth;
    ent.el.classList.add("msg-jump-flash");
    setTimeout(() => ent.el.classList.remove("msg-jump-flash"), 1150);
  }

  function rebuild() {
    const children = Array.from(chatEl.children);
    const list = [];
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (ch.classList.contains("msg") && ch.classList.contains("user")) {
        const rawU = (ch._record && ch._record.rawText) || (ch.querySelector(".msg-body")?.textContent || "");
        const summarized =
          typeof window.summarizeUserTitleWithQuotes === "function"
            ? window.summarizeUserTitleWithQuotes(rawU)
            : rawU;
        const title = cleanOneLine(summarized, 42) || "[圖片 / 附件]";
        // Pair with the immediately following AI message if present
        let aiEl = null;
        for (let j = i + 1; j < children.length; j++) {
          if (children[j].classList.contains("msg") && children[j].classList.contains("user")) break;
          if (children[j].classList.contains("msg") && children[j].classList.contains("ai")) {
            aiEl = children[j];
            break;
          }
        }
        list.push({
          el: ch,
          title,
          snippet: extractAiSnippet(aiEl) || "(等待或無文字回覆)",
          time: extractTime(ch) || (aiEl ? extractTime(aiEl) : ""),
          isDivider: false,
          tickEl: null,
        });
      } else if (ch.classList.contains("compact-capsule-card") || ch.classList.contains("history-divider")) {
        const sumTxt = ch.querySelector("summary")?.textContent || ch.textContent || "上下文壓縮";
        const bodyTxt = ch.querySelector(".cc-body")?.textContent || "";
        list.push({
          el: ch,
          title: cleanOneLine(sumTxt, 44),
          snippet: cleanOneLine(bodyTxt, 125),
          time: "",
          isDivider: true,
          tickEl: null,
        });
      }
    }

    entries = list;
    activeIdx = -1;
    ticksEl.innerHTML = "";
    if (entries.length < 2) {
      rulerEl.classList.remove("show");
      popEl.classList.remove("show");
      return;
    }
    rulerEl.classList.add("show");
    const frag = document.createDocumentFragment();
    entries.forEach((ent, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cr-tick" + (ent.isDivider ? " is-divider" : "");
      btn.innerHTML = `<span class="cr-bar"></span>`;
      btn.addEventListener("mouseenter", () => showPreview(ent, idx, btn));
      btn.addEventListener("mouseleave", scheduleHidePreview);
      btn.addEventListener("click", () => jumpToEntry(ent, idx));
      ent.tickEl = btn;
      frag.appendChild(btn);
    });
    ticksEl.appendChild(frag);
    syncActive();
  }

  popEl.addEventListener("mouseenter", () => {
    if (hidePopTimer) { clearTimeout(hidePopTimer); hidePopTimer = null; }
  });
  popEl.addEventListener("mouseleave", scheduleHidePreview);

  function scheduleRebuild() {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuild, 120);
  }

  // Re-sync active indicator when lazy images finish loading or chat resizes
  chatEl.addEventListener("load", () => {
    requestAnimationFrame(syncActive);
  }, true);
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => requestAnimationFrame(syncActive));
    ro.observe(chatEl);
  }

  const mo = new MutationObserver(scheduleRebuild);
  mo.observe(chatEl, { childList: true, subtree: false });
  window._syncChatRulerActive = syncActive;
  window._rebuildChatRuler = scheduleRebuild;
  if (chatEl.children.length > 0) scheduleRebuild();
})();
