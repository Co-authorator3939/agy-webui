/* ============================================================================
 * AGY WebUI — Self-Growing Personal Emoji Tray
 * Extracted from agy_webui/index.html (L10164-L10474)
 * Preserves REQ-001 QuoteAnnotatorUI active-note Emoji routing & focus guards
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const LS_KEY = "agy_my_emojis_v1";
  const STARTER = ["😭", "❤️", "😂", "👀", "🤣", "🥺", "💜"];
  const MAX_EMOJIS = 120;
  let EMOJI_RE = null;
  try {
    EMOJI_RE = new RegExp("\\p{Extended_Pictographic}(?:\\uFE0F|\\u200D\\p{Extended_Pictographic})*", "gu");
  } catch {
    EMOJI_RE = /[\uD83C-\uDBFF][\uDC00-\uDFFF](?:\uFE0F|\u200D[\uD83C-\uDBFF][\uDC00-\uDFFF])*/g;
  }

  let editMode = false;
  let _syncTimer = null;
  let _pendingSyncSnap = null;
  let _backendHydrated = false;
  let _localDirty = false;

  function saveLocalOnly(list) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify((list || []).slice(0, MAX_EMOJIS)));
    } catch {}
  }

  async function refreshCsrfToken() {
    try {
      const r = await fetch("/", { cache: "no-store" });
      if (!r.ok) return "";
      const html = await r.text();
      const m = html.match(/<meta\s+name=["']agy-csrf["']\s+content=["']([^"']+)["']/i);
      if (m && m[1]) {
        const meta = document.querySelector('meta[name="agy-csrf"]');
        if (meta) meta.setAttribute("content", m[1]);
        return m[1];
      }
    } catch {}
    return "";
  }

  async function postEmojisToBackend(snap, opts = {}) {
    const payload = JSON.stringify({ emojis: snap });
    const doFetch = (token) =>
      fetch("/api/my-emojis", {
        method: "POST",
        keepalive: !!opts.keepalive,
        headers: {
          "Content-Type": "application/json",
          "X-AGY-Token": token || window.AgyCommon?.getCsrfToken?.() || "",
        },
        body: payload,
      });
    try {
      let r = await doFetch();
      if (r.status === 403 && !opts.keepalive) {
        const fresh = await refreshCsrfToken();
        if (fresh) r = await doFetch(fresh);
      }
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        console.warn("[emoji_tray] sync failed:", j.error || `HTTP ${r.status}`);
        return false;
      }
      _localDirty = false;
      return true;
    } catch (err) {
      console.warn("[emoji_tray] sync error:", err?.message || err);
      return false;
    }
  }

  function flushPendingSync(useKeepalive = false) {
    if (_syncTimer) {
      clearTimeout(_syncTimer);
      _syncTimer = null;
    }
    if (_pendingSyncSnap) {
      const snap = _pendingSyncSnap;
      _pendingSyncSnap = null;
      postEmojisToBackend(snap, { keepalive: useKeepalive });
    }
  }

  function scheduleBackendSync(list) {
    const snap = (list || []).slice(0, MAX_EMOJIS);
    _pendingSyncSnap = snap;
    _localDirty = true;
    if (_syncTimer) clearTimeout(_syncTimer);
    _syncTimer = setTimeout(() => {
      _syncTimer = null;
      const toSend = _pendingSyncSnap;
      _pendingSyncSnap = null;
      if (toSend) postEmojisToBackend(toSend);
    }, 180);
  }

  window.addEventListener("pagehide", () => flushPendingSync(true));

  function loadEmojis() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw !== null) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.filter((x) => typeof x === "string" && x.trim());
      }
    } catch {}
    saveLocalOnly(STARTER);
    return [...STARTER];
  }

  function saveEmojis(list, opts = {}) {
    const sliced = (list || []).slice(0, MAX_EMOJIS);
    saveLocalOnly(sliced);
    if (!opts.skipBackend) {
      scheduleBackendSync(sliced);
    }
  }

  async function hydrateFromBackend() {
    try {
      const r = await fetch("/api/my-emojis", { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      if (!data || !data.ok || !Array.isArray(data.emojis)) return;
      _backendHydrated = true;
      // If user already edited locally before initial fetch finished, let local edit win
      if (_localDirty || _pendingSyncSnap) return;
      // Backend my_emojis.json is the single source of truth — never resurrect stale localStorage emojis!
      const remote = data.emojis.filter((x) => typeof x === "string" && x.trim()).slice(0, MAX_EMOJIS);
      saveLocalOnly(remote);
      if ($("emojiPopover")?.classList.contains("show")) renderEmojiGrid();
    } catch {}
  }

  function extractEmojis(text) {
    if (!text) return [];
    const hits = String(text).match(EMOJI_RE) || [];
    // Skip raw ASCII/punctuation symbols if any slipped through
    return hits.filter((e) => e && !/^[0-9#*]+$/.test(e));
  }

  function learnEmojis(text, opts = {}) {
    const raw = String(text || "");
    if (!raw || raw.length > 8000) return 0;
    // Do not auto-learn emojis inside auto-generated reply/forward/reaction headers
    const cleaned = raw
      .replace(/\[☺ 表情反應\]\n[\s\S]*?\n\[\/☺\]\s*/g, " ")
      .replace(/\[🛡️ [^\n]+\]\n[\s\S]*?\n\[\/🛡️\]\s*/g, " ")
      .replace(/\[(↩ 回覆|↪ 轉發自|↩ 批註｜|↩ 引述｜)[^\n]+\]\n[\s\S]*?\n\[\/(?:↩|↪)\]/g, " ")
      .replace(/```[\s\S]*?```/g, " ")
      .trim();
    // 僅自動學習用戶自己打的簡短訊息；貼入的長文／Markdown 報告／AI 回覆轉貼不自動收錄
    if (!opts.manual) {
      if (!cleaned || cleaned.length > 240) return 0;
      if (/(?:^|\n)\s*(?:#{1,6}\s|---+\s*$|[-*]\s+\*\*|\|[^|\n]+\|)/m.test(cleaned)) return 0;
    }
    const found = extractEmojis(cleaned);
    if (!found.length) return 0;
    let list = loadEmojis();
    let added = 0;
    // Iterate in reverse so the first emoji in the pasted/sent text ends up at the very front
    for (let i = found.length - 1; i >= 0; i--) {
      const em = found[i];
      const idx = list.indexOf(em);
      if (idx >= 0) {
        list.splice(idx, 1);
      } else {
        added++;
      }
      list.unshift(em);
    }
    list = list.slice(0, MAX_EMOJIS);
    saveEmojis(list);
    if (!opts.skipRerender && $("emojiPopover")?.classList.contains("show")) renderEmojiGrid();
    return added;
  }

  function insertTextAtRichCursor(str) {
    if (!str) return;
    // 若當前焦點（或開啟表情庫前最後聚焦處）位於引用批註框內，優先插到該批註 textarea 游標處
    if (window.QuoteAnnotatorUI?.insertTextToActiveNote?.(str)) {
      return;
    }
    const ed = $("input");
    if (!ed) return;
    ed.focus();
    const sel = window.getSelection();
    let range = null;
    if (sel && sel.rangeCount > 0) {
      const cur = sel.getRangeAt(0);
      if (ed.contains(cur.commonAncestorContainer)) range = cur;
    }
    const lastRange = typeof window.getLastRichRange === "function" ? window.getLastRichRange() : null;
    if (!range && lastRange && ed.contains(lastRange.commonAncestorContainer)) {
      range = lastRange.cloneRange();
    }
    const tn = document.createTextNode(str);
    if (range && sel) {
      range.deleteContents();
      range.insertNode(tn);
      range.setStartAfter(tn);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      if (typeof window.setLastRichRange === "function") window.setLastRichRange(range.cloneRange());
    } else {
      ed.appendChild(tn);
      if (sel) {
        const r = document.createRange();
        r.setStartAfter(tn);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        if (typeof window.setLastRichRange === "function") window.setLastRichRange(r.cloneRange());
      }
    }
    if (typeof window.syncRichEmpty === "function") window.syncRichEmpty();
  }

  function removeEmoji(em) {
    const list = loadEmojis().filter((x) => x !== em);
    saveEmojis(list);
    renderEmojiGrid();
  }

  function renderEmojiGrid() {
    const grid = $("epGrid");
    const cnt = $("epCount");
    const editBtn = $("epEditBtn");
    if (!grid) return;
    const list = loadEmojis();
    if (cnt) cnt.textContent = String(list.length);
    if (editBtn) {
      editBtn.textContent = editMode ? "✅ 完成" : "✏️ 整理";
      editBtn.classList.toggle("active", editMode);
    }
    grid.classList.toggle("is-editing", editMode);
    if (!list.length) {
      grid.innerHTML = `<div class="ep-empty">目前還沒有收藏的表情～在上方或輸入框貼上任何 Emoji 就會自動存進來！</div>`;
      return;
    }
    grid.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const em of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ep-item";
      btn.textContent = em;
      btn.title = editMode ? `點擊移除 ${em}` : `插入 ${em}（右鍵移除）`;
      btn.onmousedown = (e) => e.preventDefault();
      btn.onclick = (e) => {
        e.stopPropagation();
        if (editMode) {
          removeEmoji(em);
          return;
        }
        insertTextAtRichCursor(em);
        // Keep picker open and grid positions stable during multi-pick; new MRU order applies on next open
        learnEmojis(em, { skipRerender: true });
        btn.classList.remove("is-picked");
        void btn.offsetWidth;
        btn.classList.add("is-picked");
      };
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeEmoji(em);
      };
      frag.appendChild(btn);
    }
    grid.appendChild(frag);
  }

  const popBtn = $("emojiPickerBtn");
  const pop = $("emojiPopover");
  const popWrap = pop?.closest(".emoji-picker-wrap");
  const addInp = $("epAddInput");
  if (popBtn && pop) {
    pop.addEventListener("mousedown", (e) => {
      if (!e.target.closest("input, textarea")) e.preventDefault();
    });
    pop.addEventListener("click", (e) => e.stopPropagation());
    popBtn.onmousedown = (e) => e.preventDefault();
    popBtn.onclick = (e) => {
      e.stopPropagation();
      const willOpen = !pop.classList.contains("show");
      pop.classList.toggle("show", willOpen);
      if (willOpen) {
        editMode = false;
        renderEmojiGrid();
        if (!_backendHydrated) hydrateFromBackend();
      }
    };
    $("epRescanBtn")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const btn = $("epRescanBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "⏳ 掃描中…";
      }
      try {
        const r = await fetch("/api/my-emojis/rescan", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-AGY-Token": window.AgyCommon?.getCsrfToken?.() || "",
          },
          body: JSON.stringify({ replace: true }),
        });
        const data = await r.json().catch(() => ({}));
        if (r.ok && data && data.ok && Array.isArray(data.emojis)) {
          _backendHydrated = true;
          saveLocalOnly(data.emojis);
          renderEmojiGrid();
          if (btn) {
            btn.textContent = `✅ 僅留用戶 (${data.emojis.length})`;
          }
        } else {
          console.warn("[emoji_tray] rescan failed:", data?.error || `HTTP ${r.status}`);
          if (btn) btn.textContent = "⚠️ 掃描失敗";
        }
      } catch {
        if (btn) btn.textContent = "⚠️ 需重啟";
      } finally {
        setTimeout(() => {
          if (btn) {
            btn.disabled = false;
            btn.textContent = "🔄 補回歷史";
          }
        }, 1600);
      }
    });
    $("epEditBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      editMode = !editMode;
      renderEmojiGrid();
    });
    $("epCloseBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      pop.classList.remove("show");
    });
    const absorbAddInput = () => {
      if (!addInp) return;
      const val = addInp.value || "";
      const found = extractEmojis(val);
      if (found.length) {
        learnEmojis(val, { manual: true });
        addInp.value = "";
        renderEmojiGrid();
      }
    };
    addInp?.addEventListener("input", absorbAddInput);
    addInp?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        absorbAddInput();
      }
    });
    document.addEventListener("click", (e) => {
      if (!pop.classList.contains("show")) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (popWrap && path.includes(popWrap)) return;
      if (e.target && e.target.closest && e.target.closest(".emoji-picker-wrap")) return;
      pop.classList.remove("show");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && pop.classList.contains("show")) {
        pop.classList.remove("show");
      }
    });
  }

  window._learnMyEmojis = learnEmojis;
  window._getMyEmojis = loadEmojis;
  window._applyBackendMyEmojis = (arr) => {
    if (!Array.isArray(arr)) return;
    _backendHydrated = true;
    saveLocalOnly(arr.filter((x) => typeof x === "string" && x.trim()));
    if ($("emojiPopover")?.classList.contains("show")) renderEmojiGrid();
  };
  hydrateFromBackend();
})();
