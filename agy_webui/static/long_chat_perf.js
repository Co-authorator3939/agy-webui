/* ============================================================================
 * AGY WebUI — Long Chat Performance Engine
 * Extracted & upgraded from agy_webui/index.html (L3298-L3436)
 *   1) DocumentFragment batch mounting (1 DOM insert per batch)
 *   2) Native offscreen layout skip (content-visibility: auto, hot-tail protected)
 *   3) Smart top-edge lazy history loader (IntersectionObserver + 5 guards)
 *   4) Native lazy decoding for historical images
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const HOT_TAIL_COUNT = 6;
  const COOLDOWN_DEFAULT_MS = 1200;
  const AUTO_THROTTLE_MS = 350;
  const MO_DEBOUNCE_MS = 180;

  let _uiBound = false;
  let _chatMo = null;
  let _moTimer = null;
  let _loadMoreIo = null;
  let _isLoading = false;
  let _cooldownUntil = 0;
  let _lastAutoLoadAt = 0;
  let _autoCircuitBroken = false;
  let _lastSessionId = "";
  let _lastObservedScrollTop = 0;
  let _isScrollingUp = false;

  const _stats = {
    batchMounts: 0,
    autoLoadsTriggered: 0,
    manualLoadsTriggered: 0,
    staleResponsesDropped: 0,
    totalMsgs: 0,
    virtualizedCount: 0,
    hotCount: 0,
    lazyImgsApplied: 0,
    lastRefreshAt: 0,
  };

  const escHtml = window.AgyCommon.escHtml;

  function fmtLocalTime(iso) {
    if (typeof window.formatLocalTime === "function") return window.formatLocalTime(iso);
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return "";
    }
  }

  function renderMd(txt) {
    if (typeof window.renderMarkdown === "function") return window.renderMarkdown(txt);
    return escHtml(txt).replace(/\n/g, "<br>");
  }

  function markSessionSwitchCooldown(ms = COOLDOWN_DEFAULT_MS) {
    const dur = Math.max(0, Number(ms) || COOLDOWN_DEFAULT_MS);
    _cooldownUntil = Math.max(_cooldownUntil, performance.now() + dur);
    _autoCircuitBroken = false;
  }

  function applyLazyImages(msgEl) {
    if (!msgEl) return;
    const imgs = msgEl.querySelectorAll("img");
    for (const img of imgs) {
      let touched = false;
      if (!img.hasAttribute("loading")) {
        img.setAttribute("loading", "lazy");
        touched = true;
      }
      if (!img.hasAttribute("decoding")) {
        img.setAttribute("decoding", "async");
        touched = true;
      }
      if (touched) _stats.lazyImgsApplied += 1;
    }
  }

  function refreshOffscreenVirtualization() {
    const chatEl = $("chat");
    if (!chatEl) return;
    const msgs = [];
    for (const ch of chatEl.children) {
      if (ch.classList && ch.classList.contains("msg")) msgs.push(ch);
    }
    const activeEl = window.state?.activeAiMsg?.el || window.state?.activeAiMsg?.wrap || null;
    const hotStart = Math.max(0, msgs.length - HOT_TAIL_COUNT);
    let virtCnt = 0;
    let hotCnt = 0;

    for (let i = 0; i < msgs.length; i++) {
      const el = msgs[i];
      const isHot = i >= hotStart || (activeEl && el === activeEl);
      if (isHot) {
        if (el.classList.contains("msg-cv-auto")) el.classList.remove("msg-cv-auto");
        hotCnt += 1;
      } else {
        if (!el.classList.contains("msg-cv-auto")) el.classList.add("msg-cv-auto");
        applyLazyImages(el);
        virtCnt += 1;
      }
    }

    _stats.totalMsgs = msgs.length;
    _stats.virtualizedCount = virtCnt;
    _stats.hotCount = hotCnt;
    _stats.lastRefreshAt = Date.now();
  }

  function scheduleVirtualizationRefresh() {
    if (_moTimer) clearTimeout(_moTimer);
    _moTimer = setTimeout(() => {
      _moTimer = null;
      refreshOffscreenVirtualization();
    }, MO_DEBOUNCE_MS);
  }

  function renderHistoryItems(items, insertBeforeEl = null) {
    const chatEl = $("chat");
    if (!chatEl || !Array.isArray(items)) return;

    // Fresh session render (not prepending older history) activates switch cooldown
    if (!insertBeforeEl) {
      markSessionSwitchCooldown(COOLDOWN_DEFAULT_MS);
    }

    const sid = window.state?.sessionId || "";
    const usedStatIds = new Set();
    chatEl.querySelectorAll(".msg[data-turn-stat-id]").forEach((el) => {
      if (el.dataset.turnStatId) usedStatIds.add(el.dataset.turnStatId);
    });

    const frag = document.createDocumentFragment();
    const pendingStepsEntries = [];
    let lastUserItem = null;

    for (const item of items) {
      if (item.role === "user") lastUserItem = item;
      if (item.role === "auto_approve" && window.V07 && window.V07.buildAutoApprovePillEl) {
        const pill = window.V07.buildAutoApprovePillEl(item);
        frag.appendChild(pill);
        continue;
      }
      if (item.role === "divider") {
        if (item.compactSummary) {
          const card = document.createElement("details");
          card.className = "compact-capsule-card";
          const t = fmtLocalTime(item.createdAt);
          const headTxt = t ? `${item.text} · ${t}` : item.text;
          card.innerHTML =
            `<summary><span>${escHtml(headTxt)}</span><span class="cc-hint">展開檢視記憶膠囊 ▾</span></summary>` +
            `<div class="cc-body msg-body">${renderMd(item.compactSummary)}</div>`;
          frag.appendChild(card);
          continue;
        }
        const div = document.createElement("div");
        div.className = "history-divider";
        const t = fmtLocalTime(item.createdAt);
        div.textContent = t ? `${item.text} · ${t}` : item.text;
        frag.appendChild(div);
        continue;
      }

      if (typeof window.createMessageEl !== "function") continue;

      if (item.role === "ai" && Array.isArray(item.segments) && item.segments.length) {
        const rec = window.createMessageEl("ai", "", item.images || [], {
          modelLabel: item.model,
          timeStr: fmtLocalTime(item.createdAt),
          createdAt: item.createdAt,
          insertBeforeEl,
          mountTarget: frag,
        });
        if (Array.isArray(item.steps) && item.steps.length) {
          const msgWrap = rec.archiveSteps(item.steps, { collapsed: true });
          pendingStepsEntries.push({
            id: typeof window.makeStepsHistoryId === "function" ? window.makeStepsHistoryId(item, item.steps) : "",
            createdAt: item.createdAt || "",
            sortTs: typeof window.parseStepSortTs === "function" ? window.parseStepSortTs(item.createdAt, 0) : 0,
            model: item.model || "",
            steps: item.steps,
            isLive: false,
            msgEl: msgWrap || null,
          });
        }
        for (const seg of item.segments) {
          if (seg.kind === "thought" && seg.text) rec.appendThought(seg.text, seg);
          else if (seg.kind === "text" && seg.text) rec.appendText(seg.text, true);
          else if (seg.kind === "tool" && seg.tool) rec.upsertTool(seg.tool);
        }
        if (Array.isArray(item.sources) && item.sources.length && typeof rec.setSources === "function") {
          rec.setSources(item.sources);
        }
        if (Array.isArray(item.guardrails) && item.guardrails.length && typeof rec.setGuardrails === "function") {
          rec.setGuardrails(item.guardrails);
        }
        if (typeof window.reconcileHistoryTurnStats === "function") {
          const savedStat = window.reconcileHistoryTurnStats(
            typeof window.matchSavedTurnStats === "function" ? window.matchSavedTurnStats(sid, item, rec, usedStatIds) : null,
            typeof window.deriveHistoryTurnStats === "function" ? window.deriveHistoryTurnStats(item, lastUserItem) : null,
            item.turnStats || null
          );
          if (savedStat) {
            rec.el.dataset.turnStatId = savedStat.id;
            rec.setTurnStats(savedStat);
          }
        }
        continue;
      }

      const rec = window.createMessageEl(item.role, item.role === "ai" ? "" : (item.text || ""), item.images || [], {
        modelLabel: item.model,
        timeStr: fmtLocalTime(item.createdAt),
        createdAt: item.createdAt,
        insertBeforeEl,
        mountTarget: frag,
      });
      if (item.role === "ai" && Array.isArray(item.steps) && item.steps.length) {
        const msgWrap = rec.archiveSteps(item.steps, { collapsed: true });
        pendingStepsEntries.push({
          id: typeof window.makeStepsHistoryId === "function" ? window.makeStepsHistoryId(item, item.steps) : "",
          createdAt: item.createdAt || "",
          sortTs: typeof window.parseStepSortTs === "function" ? window.parseStepSortTs(item.createdAt, 0) : 0,
          model: item.model || "",
          steps: item.steps,
          isLive: false,
          msgEl: msgWrap || null,
        });
      }
      for (const th of item.thoughts || []) rec.appendThought(th + "\n");
      for (const tc of item.tools || []) rec.upsertTool(tc);
      if (item.role === "ai" && item.text) rec.appendText(item.text, true);
      if (item.role === "ai" && Array.isArray(item.sources) && item.sources.length && typeof rec.setSources === "function") {
        rec.setSources(item.sources);
      }
      if (item.role === "ai" && Array.isArray(item.guardrails) && item.guardrails.length && typeof rec.setGuardrails === "function") {
        rec.setGuardrails(item.guardrails);
      }
      if (item.role === "ai" && typeof window.reconcileHistoryTurnStats === "function") {
        const savedStat = window.reconcileHistoryTurnStats(
          typeof window.matchSavedTurnStats === "function" ? window.matchSavedTurnStats(sid, item, rec, usedStatIds) : null,
          typeof window.deriveHistoryTurnStats === "function" ? window.deriveHistoryTurnStats(item, lastUserItem) : null,
          item.turnStats || null
        );
        if (savedStat) {
          rec.el.dataset.turnStatId = savedStat.id;
          rec.setTurnStats(savedStat);
        }
      }
    }

    // Single batch DOM mount into #chat
    if (insertBeforeEl && insertBeforeEl.parentNode === chatEl) {
      chatEl.insertBefore(frag, insertBeforeEl);
    } else {
      chatEl.appendChild(frag);
    }
    _stats.batchMounts += 1;

    // Flush deferred steps history entries now that msgEl nodes are live in DOM
    if (pendingStepsEntries.length && typeof window.upsertSessionStepsHistory === "function") {
      for (const entry of pendingStepsEntries) {
        window.upsertSessionStepsHistory(sid, entry);
      }
    }

    if (typeof window.syncAskQuestionHistoryStates === "function") {
      window.syncAskQuestionHistoryStates();
    }
    refreshOffscreenVirtualization();
  }

  let _activeAutoLoadFn = null;

  function disconnectLoadMoreObserver() {
    _activeAutoLoadFn = null;
    if (_loadMoreIo) {
      try { _loadMoreIo.disconnect(); } catch {}
      _loadMoreIo = null;
    }
  }

  function upsertLoadMoreButton(sessionId, hasMore, nextBefore) {
    disconnectLoadMoreObserver();
    const old = document.getElementById("loadMoreWrap");
    if (old) old.remove();

    if (sessionId && sessionId !== _lastSessionId) {
      _lastSessionId = sessionId;
      markSessionSwitchCooldown(COOLDOWN_DEFAULT_MS);
    }

    if (!hasMore) return;
    const chatEl = $("chat");
    if (!chatEl) return;

    const wrap = document.createElement("div");
    wrap.id = "loadMoreWrap";
    wrap.className = "load-more-wrap";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "load-more-btn";
    btn.textContent = `加載更早（還有 ${nextBefore} 則）`;

    const triggerLoad = async (isAuto) => {
      if (_isLoading) return;
      const now = performance.now();
      if (isAuto) {
        // Guard 1: Session switch cooldown
        if (now < _cooldownUntil) return;
        // Guard 2: Failure circuit breaker
        if (_autoCircuitBroken) return;
        // Guard 3: Throttle between consecutive auto-loads
        if (now - _lastAutoLoadAt < AUTO_THROTTLE_MS) return;
        // Guard 4: Non-overflowing container or not scrolling toward top
        if (chatEl.scrollHeight <= chatEl.clientHeight + 80) return;
        if (chatEl.scrollTop > 320 && !_isScrollingUp) return;
        _lastAutoLoadAt = now;
        _stats.autoLoadsTriggered += 1;
      } else {
        // Manual click resets failure circuit breaker
        _autoCircuitBroken = false;
        _stats.manualLoadsTriggered += 1;
      }

      _isLoading = true;
      btn.disabled = true;
      btn.textContent = "載入歷史…";

      try {
        if (typeof window.api !== "function") throw new Error("window.api 尚未就緒");
        if (typeof window.setChatAutoFollow === "function") window.setChatAutoFollow(false);
        const prevHeight = chatEl.scrollHeight;
        const prevTop = chatEl.scrollTop;
        const h = await window.api(`/api/history?sessionId=${encodeURIComponent(sessionId)}&before=${nextBefore}&limit=25`);

        // Guard 5: Discard stale response if user switched session while request was in flight
        if (window.state?.sessionId && window.state.sessionId !== sessionId) {
          _stats.staleResponsesDropped += 1;
          return;
        }
        if (!wrap.isConnected) return;

        const anchor = wrap.nextSibling;
        renderHistoryItems(h.items || [], anchor);
        if (typeof window.syncAllMsgReactionsInChat === "function") window.syncAllMsgReactionsInChat();
        upsertLoadMoreButton(sessionId, h.hasMore, h.nextBefore);

        // Precision scroll anchor compensation
        const nextTop = prevTop + (chatEl.scrollHeight - prevHeight);
        if (typeof window.syncChatScrollAnchor === "function") {
          window.syncChatScrollAnchor(nextTop, 200);
        } else {
          chatEl.scrollTop = nextTop;
        }
        _lastObservedScrollTop = chatEl.scrollTop;
      } catch (e) {
        if (isAuto) _autoCircuitBroken = true;
        btn.disabled = false;
        btn.textContent = "重試加載更早";
        if (typeof window.log === "function") window.log("[history] " + (e?.message || e));
      } finally {
        _isLoading = false;
      }
    };

    btn.onclick = () => triggerLoad(false);
    _activeAutoLoadFn = () => triggerLoad(true);
    wrap.appendChild(btn);
    chatEl.insertBefore(wrap, chatEl.firstChild);

    if (typeof IntersectionObserver === "function") {
      _loadMoreIo = new IntersectionObserver(
        (entries) => {
          for (const ent of entries) {
            if (ent.isIntersecting) {
              triggerLoad(true);
              break;
            }
          }
        },
        {
          root: chatEl,
          rootMargin: "220px 0px 0px 0px",
          threshold: 0.01,
        }
      );
      _loadMoreIo.observe(wrap);
    }
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;
    const chatEl = $("chat");
    if (!chatEl) return;

    chatEl.addEventListener("scroll", () => {
      const cur = chatEl.scrollTop;
      _isScrollingUp = cur < _lastObservedScrollTop;
      _lastObservedScrollTop = cur;
      if (_isScrollingUp && cur <= 220 && _activeAutoLoadFn) {
        _activeAutoLoadFn();
      }
    }, { passive: true });

    if (typeof MutationObserver === "function" && !_chatMo) {
      _chatMo = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes && m.addedNodes.length > 0) {
            scheduleVirtualizationRefresh();
            return;
          }
        }
      });
      _chatMo.observe(chatEl, { childList: true, subtree: false });
    }
  }

  function getStats() {
    return {
      ..._stats,
      isLoading: _isLoading,
      autoCircuitBroken: _autoCircuitBroken,
      cooldownRemainingMs: Math.max(0, Math.round(_cooldownUntil - performance.now())),
      hotTailCount: HOT_TAIL_COUNT,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.renderHistoryItems = renderHistoryItems;
  window.upsertLoadMoreButton = upsertLoadMoreButton;
  window.LongChatPerfUI = {
    bindUi,
    renderHistoryItems,
    upsertLoadMoreButton,
    refreshOffscreenVirtualization,
    markSessionSwitchCooldown,
    getStats,
  };
})();
