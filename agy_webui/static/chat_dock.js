/* ============================================================================
 * AGY WebUI — FB Messenger-Style Floating Cat-House Chat Docks
 *           + Top-Right Quick Panel + Top-Right Vertical Chat Heads
 * ============================================================================ */
(() => {
  "use strict";

  const escHtml = window.AgyCommon.escHtml;
  const LS_KEY = "agy_chat_dock_v1";
  const EMOJI_LS_KEY = "agy_my_emojis_v1";
  const QUICK_EMOJIS = ["❤️", "😂", "😭", "🐾", "✨", "💜", "👀", "🔥", "🎉", "☕", "👍", "🙏"];

  function getDockEmojiList() {
    try {
      const raw = localStorage.getItem(EMOJI_LS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          const clean = arr.filter((x) => typeof x === "string" && x.trim());
          if (clean.length) return clean;
        }
      }
    } catch {}
    return QUICK_EMOJIS;
  }

  function renderDockEmojiPop(ep) {
    if (!ep) return;
    const list = getDockEmojiList();
    ep.innerHTML = list
      .map((em) => `<button type="button" class="cd-em-btn" data-em="${escHtml(em)}">${escHtml(em)}</button>`)
      .join("");
  }

  (function injectDockEmojiFixStyle() {
    if (document.getElementById("cd-emoji-fix-style")) return;
    const st = document.createElement("style");
    st.id = "cd-emoji-fix-style";
    st.textContent =
      `.cd-tool-btn{padding:0!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;line-height:1!important;}` +
      `.cd-em-btn{padding:0!important;margin:0!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;line-height:1!important;width:30px!important;height:30px!important;font-size:16px!important;}` +
      `.cd-emoji-pop{grid-template-columns:repeat(7,30px)!important;gap:4px!important;padding:7px!important;max-height:185px!important;overflow-y:auto!important;width:max-content!important;max-width:252px!important;}`;
    (document.head || document.documentElement).appendChild(st);
  })();

  const store = {
    roomsData: null,      // { public, groups, dms, p2ps, all, cats }
    catRooms: [],         // diary rooms from /api/sessions/tree
    panelOpen: false,
    filter: "all",        // all | unread | rooms | dm | p2p | diary
    search: "",
    openKeys: [],         // array of keys (roomId or "diary:<catId>"), rightmost = newest
    minimizedKeys: [],    // array of keys shown as top-right vertical Chat Heads
    unread: {},           // key -> count
    bounds: {},           // key -> { floating, left, top, width, height }
    zCounter: 2,
    typingByRoom: {},     // roomId -> payload
    instances: new Map(), // key -> dock instance object
    focusedKey: "",
    dmTicker: null,
    hydrated: false,
  };

  function $id(id) {
    return document.getElementById(id);
  }

  function renderMd(txt) {
    if (typeof window.renderMarkdown === "function") return window.renderMarkdown(txt);
    return escHtml(txt).replace(/\n/g, "<br>");
  }

  function isDiaryKey(key) {
    return String(key || "").startsWith("diary:");
  }

  function diaryCatIdOf(key) {
    return String(key || "").slice(6);
  }

  function trayDockCapacity() {
    const availW = Math.max(360, window.innerWidth - 280);
    return Math.max(1, Math.floor((availW + 12) / 368));
  }

  function computeCascadeBounds(existingCount) {
    const winW = 356;
    const winH = 442;
    const step = existingCount % 6;
    const colShift = Math.floor(existingCount / 6) * 180;
    const baseLeft = Math.max(24, window.innerWidth - winW - 60 - step * 34 - colShift);
    const baseTop = Math.max(64, window.innerHeight - winH - 148 - step * 28);
    return {
      floating: true,
      left: Math.max(12, Math.min(window.innerWidth - winW - 12, Math.round(baseLeft))),
      top: Math.max(52, Math.min(window.innerHeight - winH - 12, Math.round(baseTop))),
      width: winW,
      height: winH,
    };
  }

  function saveState() {
    try {
      localStorage.setItem(
        LS_KEY,
        JSON.stringify({
          openKeys: store.openKeys,
          minimizedKeys: store.minimizedKeys,
          unread: store.unread,
          bounds: store.bounds,
        })
      );
    } catch {}
  }

  function loadSavedState() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (Array.isArray(obj.openKeys)) store.openKeys = Array.from(new Set(obj.openKeys.filter(Boolean)));
      if (Array.isArray(obj.minimizedKeys)) store.minimizedKeys = Array.from(new Set(obj.minimizedKeys.filter(Boolean))).slice(0, 16);
      if (obj.unread && typeof obj.unread === "object") store.unread = obj.unread;
      if (obj.bounds && typeof obj.bounds === "object") store.bounds = obj.bounds;
    } catch {}
  }

  function applyDockBounds(inst) {
    if (!inst?.el) return;
    const b = store.bounds[inst.key];
    const el = inst.el;
    if (!b) {
      el.classList.remove("is-floating");
      el.style.left = "";
      el.style.top = "";
      el.style.width = "";
      el.style.height = "";
      return;
    }
    const maxW = Math.max(300, window.innerWidth - 24);
    const maxH = Math.max(260, window.innerHeight - 68);
    if (b.width) el.style.width = `${Math.max(280, Math.min(maxW, Math.round(b.width)))}px`;
    else el.style.width = "";
    if (b.height) el.style.height = `${Math.max(260, Math.min(maxH, Math.round(b.height)))}px`;
    else el.style.height = "";

    if (b.floating && Number.isFinite(b.left) && Number.isFinite(b.top)) {
      const curW = Math.max(280, Math.min(maxW, Number(b.width || 356)));
      const curH = Math.max(260, Math.min(maxH, Number(b.height || 442)));
      const nx = Math.max(8, Math.min(window.innerWidth - curW - 8, Math.round(b.left)));
      const ny = Math.max(48, Math.min(window.innerHeight - curH - 8, Math.round(b.top)));
      el.classList.add("is-floating");
      el.style.left = `${nx}px`;
      el.style.top = `${ny}px`;
    } else {
      el.classList.remove("is-floating");
      el.style.left = "";
      el.style.top = "";
    }
  }

  function bringDockToFront(inst) {
    if (!inst?.el) return;
    store.zCounter += 1;
    inst.el.style.zIndex = String(store.zCounter);
  }

  function redockWindow(key) {
    const b = store.bounds[key];
    if (b) {
      b.floating = false;
      delete b.left;
      delete b.top;
    }
    const inst = store.instances.get(key);
    if (inst) {
      applyDockBounds(inst);
      renderDockHeader(inst);
    }
    saveState();
  }

  function findRoomById(roomId) {
    const all = store.roomsData?.all || [];
    return all.find((r) => r.id === roomId) || null;
  }

  function findCatMeta(catId) {
    if (!catId) return null;
    const cats = store.roomsData?.cats;
    if (cats && !Array.isArray(cats) && cats[catId]) return cats[catId];
    const roster = store.roomsData?.roster;
    if (Array.isArray(roster)) {
      return roster.find((c) => c && c.id === catId) || null;
    }
    return null;
  }

  function findDiaryByCatId(catId) {
    return (store.catRooms || []).find((c) => c.catId === catId) || null;
  }

  function parseAnyTimestampMs(val) {
    if (val === null || val === undefined || val === "") return NaN;
    if (typeof val === "number") {
      if (!Number.isFinite(val) || val <= 0) return NaN;
      return val < 1e12 ? Math.round(val * 1000) : val;
    }
    const s = String(val).trim();
    if (!s) return NaN;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) return NaN;
      return n < 1e12 ? Math.round(n * 1000) : n;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function relativeTime(val) {
    const ts = parseAnyTimestampMs(val);
    if (!Number.isFinite(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return "剛剛";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}時前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function formatShortTime(val) {
    const ts = parseAnyTimestampMs(val);
    if (!Number.isFinite(ts)) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  function dmLiveRemainingSec(dmCache) {
    if (!dmCache || !dmCache.isHot) return 0;
    if (dmCache.lastActiveTs) {
      const elapsed = Math.max(0, Date.now() / 1000 - Number(dmCache.lastActiveTs));
      const ttl = Number(dmCache.ttlSec || 250);
      return Math.max(0, Math.round(ttl - elapsed));
    }
    return Math.max(0, Number(dmCache.remainingSec || 0));
  }

  function resolveAvatarInfo(key) {
    if (isDiaryKey(key)) {
      const cid = diaryCatIdOf(key);
      const dr = findDiaryByCatId(cid);
      const cm = findCatMeta(cid);
      return {
        img: dr?.avatar || cm?.avatar || "",
        emoji: dr?.emoji || cm?.emoji || "📔",
        color: dr?.color || cm?.color || "#a855f7",
        title: dr?.roomTitle || `${cm?.name || cid} 的日記小屋`,
        isDiary: true,
      };
    }
    const r = findRoomById(key);
    if (!r) {
      return { img: "", emoji: "💬", color: "#58a6ff", title: key, isDiary: false };
    }
    if (r.kind === "dm") {
      const cid = (r.members || [])[0] || "";
      const cm = findCatMeta(cid);
      return {
        img: cm?.avatar || r.avatar || "",
        emoji: cm?.emoji || r.icon || "💬",
        color: cm?.color || "#a855f7",
        title: r.name || cm?.name || key,
        isDiary: false,
      };
    }
    if (r.kind === "p2p") {
      const m0 = findCatMeta((r.members || [])[0] || "");
      const m1 = findCatMeta((r.members || [])[1] || "");
      return {
        img: m0?.avatar || "",
        img2: m1?.avatar || "",
        emoji: r.icon || "🐾",
        color: m0?.color || "#38bdf8",
        title: r.name || "AI 助手互聊",
        isDiary: false,
      };
    }
    return {
      img: "",
      emoji: r.icon || (r.kind === "public" ? "☕" : "👥"),
      color: r.kind === "public" ? "#3fb950" : "#58a6ff",
      title: r.name || key,
      isDiary: false,
    };
  }

  function avatarHtml(info, extraCls = "") {
    const img = window.AgyCommon?.safeUrl?.(info.img, true) || "";
    const img2 = window.AgyCommon?.safeUrl?.(info.img2, true) || "";
    if (img && img2) {
      return (
        `<div class="cd-ava cd-ava-dual ${extraCls}" style="--cd-color:${escHtml(info.color)}">` +
        `<img class="cd-ava-a" draggable="false" src="${escHtml(img)}" alt="" onerror="this.style.display='none'" />` +
        `<img class="cd-ava-b" draggable="false" src="${escHtml(img2)}" alt="" onerror="this.style.display='none'" />` +
        `<span class="cd-ava-fb">${escHtml(info.emoji)}</span>` +
        `</div>`
      );
    }
    if (img) {
      return (
        `<div class="cd-ava ${extraCls}" style="--cd-color:${escHtml(info.color)}">` +
        `<img draggable="false" src="${escHtml(img)}" alt="" onload="this.parentElement.classList.add('has-img')" onerror="this.style.display='none'" />` +
        `<span class="cd-ava-fb">${escHtml(info.emoji)}</span>` +
        `</div>`
      );
    }
    return `<div class="cd-ava cd-ava-ico ${extraCls}" style="--cd-color:${escHtml(info.color)}"><span>${escHtml(info.emoji)}</span></div>`;
  }

  function totalUnreadCount() {
    let sum = 0;
    for (const v of Object.values(store.unread)) {
      const n = Number(v || 0);
      if (n > 0) sum += n;
    }
    return sum;
  }

  function anyRoomTyping() {
    return Object.values(store.typingByRoom).some((t) => Boolean(t && t.active));
  }

  function clearUnread(key) {
    if (store.unread[key]) {
      delete store.unread[key];
      saveState();
      updateTopButtonBadge();
    }
  }

  function incrementUnread(key) {
    store.unread[key] = (Number(store.unread[key]) || 0) + 1;
    saveState();
    updateTopButtonBadge();
  }

  function updateTopButtonBadge() {
    const badge = $id("chatDockUnreadBadge");
    const total = totalUnreadCount();
    if (badge) {
      badge.textContent = total > 99 ? "99+" : String(total);
      badge.style.display = total > 0 ? "" : "none";
    }
    const dot = $id("chatDockTypingDot");
    if (dot) {
      dot.style.display = anyRoomTyping() ? "" : "none";
    }
    const btn = $id("chatDockBtn");
    if (btn) {
      btn.classList.toggle("has-unread", total > 0);
      btn.classList.toggle("is-open", store.panelOpen);
    }
    positionCatHouseEntry();
  }

  /* ============================================================================
   * Unified Item List for Top-Right Messenger Panel
   * ============================================================================ */
  function collectAllPanelItems() {
    const items = [];
    const rd = store.roomsData || {};
    const addRoom = (r, cat) => {
      if (!r || !r.id) return;
      const key = r.id;
      const typing = Boolean(store.typingByRoom[key]?.active || r.busy);
      const preview = r.lastMessagePreview || r.description || "開始聊兩句…";
      items.push({
        key,
        category: cat, // rooms | dm | p2p | diary
        title: r.name || key,
        preview,
        ts: parseAnyTimestampMs(r.lastMessageAt) || 0,
        relTime: relativeTime(r.lastMessageAt),
        unread: Number(store.unread[key] || 0),
        typing,
        dmCache: r.dmCache || null,
        room: r,
        info: resolveAvatarInfo(key),
        searchHay: `${r.name || ""} ${r.description || ""} ${r.lastMessagePreview || ""} ${(r.members || []).join(" ")}`.toLowerCase(),
      });
    };

    for (const r of rd.public || []) addRoom(r, "rooms");
    for (const r of rd.groups || []) addRoom(r, "rooms");
    for (const r of rd.dms || []) addRoom(r, "dm");
    for (const r of rd.p2ps || []) addRoom(r, "p2p");

    for (const dr of store.catRooms || []) {
      const key = `diary:${dr.catId}`;
      const statusTxt = dr.running
        ? "✍️ 寫日記中…"
        : dr.wroteToday
        ? "今日已寫"
        : dr.lastDiaryDate
        ? `上次：${dr.lastDiaryDate}`
        : "尚未創刊";
      const extras = [];
      if (dr.stickyCount) extras.push(`📌${dr.stickyCount}`);
      if (dr.scratchpadCount) extras.push(`📝${dr.scratchpadCount}`);
      items.push({
        key,
        category: "diary",
        title: dr.roomTitle || `${dr.name} 的日記小屋`,
        preview: extras.length ? `${statusTxt} · ${extras.join(" ")}` : statusTxt,
        ts: dr.wroteToday ? Date.now() - 1000 : 0,
        relTime: dr.wroteToday ? "今日" : (dr.lastDiaryDate || ""),
        unread: Number(store.unread[key] || 0),
        typing: Boolean(dr.running),
        diary: dr,
        info: resolveAvatarInfo(key),
        searchHay: `${dr.roomTitle || ""} ${dr.name || ""} ${dr.catId || ""} 日記`.toLowerCase(),
      });
    }

    return items;
  }

  function renderPanel() {
    const panel = $id("chatDockPanel");
    if (!panel || !store.panelOpen) return;

    const allItems = collectAllPanelItems();
    const counts = {
      all: allItems.length,
      unread: allItems.filter((x) => x.unread > 0).length,
      rooms: allItems.filter((x) => x.category === "rooms").length,
      dm: allItems.filter((x) => x.category === "dm").length,
      p2p: allItems.filter((x) => x.category === "p2p").length,
      diary: allItems.filter((x) => x.category === "diary").length,
    };

    panel.querySelectorAll(".cdp-tab[data-filter]").forEach((b) => {
      const f = b.dataset.filter;
      b.classList.toggle("active", f === store.filter);
      const cntEl = b.querySelector(".cdp-tab-cnt");
      if (cntEl) {
        const c = counts[f] || 0;
        cntEl.textContent = c > 0 ? String(c) : "";
        cntEl.style.display = c > 0 ? "" : "none";
      }
    });

    const q = store.search.trim().toLowerCase();
    let list = allItems.filter((item) => {
      if (store.filter === "unread" && item.unread <= 0) return false;
      if (store.filter !== "all" && store.filter !== "unread" && item.category !== store.filter) return false;
      if (q && !item.searchHay.includes(q)) return false;
      return true;
    });

    // Sort: unread first, then active typing, then recent activity
    if (store.filter === "all" || store.filter === "unread") {
      list = [...list].sort((a, b) => {
        if ((b.unread > 0) !== (a.unread > 0)) return b.unread > 0 ? 1 : -1;
        if (b.typing !== a.typing) return b.typing ? 1 : -1;
        return (b.ts || 0) - (a.ts || 0);
      });
    }

    const listEl = panel.querySelector("#cdPanelList");
    if (listEl) {
      if (!list.length) {
        listEl.innerHTML = `<div class="cdp-empty">${store.filter === "unread" ? "目前沒有未讀訊息 ✨" : "找不到符合的助手空間頻道或日記"}</div>`;
      } else {
        listEl.innerHTML = list
          .map((item) => {
            const isOpen = store.openKeys.includes(item.key);
            const isMin = store.minimizedKeys.includes(item.key);
            const catTag =
              item.category === "rooms"
                ? (item.room?.kind === "public" ? "公共" : "群組")
                : item.category === "dm"
                ? "1對1"
                : item.category === "p2p"
                ? "互聊"
                : "日記";
            const FALLBACK_GRAD_IDS = new Set(["4a", "38f"]);
            const dmCatId = item.room?.kind === "dm" ? (item.room.members || [])[0] : (item.diary?.catId || "");
            const isGradItem = Boolean(
              item.room?.archived
              || (item.diary && item.diary.graduated && item.diary.canInvoke === false)
              || (dmCatId && FALLBACK_GRAD_IDS.has(String(dmCatId).toLowerCase()) && item.diary?.canInvoke !== true && (item.room?.memberDetails?.[0]?.canInvoke !== true))
            );
            let hotTag = "";
            if (isGradItem) {
              hotTag = `<span class="cdp-grad-pill" title="2026-12-01 榮譽畢業 · 歷史珍藏">🌸畢業</span>`;
            } else if (item.dmCache?.isHot) {
              const rem = dmLiveRemainingSec(item.dmCache);
              if (rem > 0) hotTag = `<span class="cdp-hot-pill">⚡${formatCountdown(rem)}</span>`;
            } else if (item.dmCache?.isLocal) {
              hotTag = `<span class="cdp-local-pill">🏠0額度</span>`;
            }
            const stateTag = isOpen
              ? `<span class="cdp-open-pill">已展開</span>`
              : isMin
              ? `<span class="cdp-min-pill">氣泡中</span>`
              : "";
            return (
              `<div class="cdp-item${item.unread > 0 ? " has-unread" : ""}${isOpen ? " is-dock-open" : ""}" data-key="${escHtml(item.key)}">` +
              `  <div class="cdp-item-ava-wrap">` +
              `    ${avatarHtml(item.info, "cd-ava-md")}` +
              `    ${item.typing ? '<span class="cd-status-dot is-typing" title="進行中"></span>' : ""}` +
              `  </div>` +
              `  <div class="cdp-item-main">` +
              `    <div class="cdp-item-top">` +
              `      <span class="cdp-item-title">${escHtml(item.title)}</span>` +
              `      <span class="cdp-cat-tag">${catTag}</span>` +
              `      ${hotTag}${stateTag}` +
              `      <span class="cdp-item-time">${escHtml(item.relTime)}</span>` +
              `    </div>` +
              `    <div class="cdp-item-sub">${item.typing ? '<span class="cdp-typing-txt">⚡ 正在輸入中…</span>' : escHtml(item.preview)}</div>` +
              `  </div>` +
              `  <div class="cdp-item-right">` +
              `    ${item.unread > 0 ? `<span class="cdp-unread-badge">${item.unread > 99 ? "99+" : item.unread}</span>` : ""}` +
              `    <button type="button" class="cdp-full-btn" data-full-key="${escHtml(item.key)}" title="在全頁開啟">↗</button>` +
              `  </div>` +
              `</div>`
            );
          })
          .join("");
      }
    }

    const footStat = panel.querySelector("#cdPanelStat");
    if (footStat) {
      footStat.textContent = `展開 ${store.openKeys.length} 窗 · 氣泡 ${store.minimizedKeys.length} 個`;
    }
  }

  function positionCatHouseEntry() {
    const wrap = $id("chatDockTopWrap");
    const heads = $id("chatDockHeads");
    const panel = $id("chatDockPanel");
    if (!wrap) return;
    const topbar = document.querySelector(".topbar");
    const tbBottom = topbar ? Math.round(topbar.getBoundingClientRect().bottom) : 48;
    const entryTop = Math.max(52, tbBottom + 8);
    wrap.style.top = `${entryTop}px`;
    const btnH = wrap.offsetHeight || 38;
    const wrapRect = wrap.getBoundingClientRect();
    const visible = wrapRect.width > 0 && window.getComputedStyle(wrap).display !== "none";
    const reservePx = visible ? Math.max(132, Math.ceil(wrapRect.width) + 28) : 18;
    document.documentElement.style.setProperty("--cd-entry-reserve", `${reservePx}px`);
    if (heads) {
      heads.style.top = `${entryTop + btnH + 10}px`;
    }
    if (panel && store.panelOpen) {
      panel.style.top = `${entryTop + btnH + 8}px`;
      panel.style.right = "16px";
    }
  }

  function openPanel() {
    store.panelOpen = true;
    positionCatHouseEntry();
    const panel = $id("chatDockPanel");
    const btn = $id("chatDockBtn");
    if (panel) {
      if (btn) {
        const rect = btn.getBoundingClientRect();
        const rightPx = Math.max(12, Math.round(window.innerWidth - rect.right));
        const topPx = Math.max(54, Math.round(rect.bottom + 8));
        panel.style.top = `${topPx}px`;
        panel.style.right = `${rightPx}px`;
      }
      panel.classList.add("show");
    }
    updateTopButtonBadge();
    renderPanel();
    if (typeof window.layoutTopbarPopovers === "function") {
      requestAnimationFrame(() => window.layoutTopbarPopovers());
    }
    setTimeout(() => $id("cdPanelSearch")?.focus({ preventScroll: true }), 20);
  }

  function closePanel() {
    store.panelOpen = false;
    $id("chatDockPanel")?.classList.remove("show");
    updateTopButtonBadge();
    if (typeof window.layoutTopbarPopovers === "function") {
      requestAnimationFrame(() => window.layoutTopbarPopovers());
    }
  }

  function togglePanel() {
    if (store.panelOpen) closePanel();
    else openPanel();
  }

  /* ============================================================================
   * Top-Right Vertical Chat Heads (Minimized State)
   * ============================================================================ */
  function renderChatHeads() {
    const rail = $id("chatDockHeads");
    if (!rail) return;
    document.body.classList.toggle("has-chat-heads", store.minimizedKeys.length > 0);
    if (!store.minimizedKeys.length) {
      rail.innerHTML = "";
      return;
    }

    rail.innerHTML = store.minimizedKeys
      .map((key) => {
        const info = resolveAvatarInfo(key);
        const unread = Number(store.unread[key] || 0);
        const typing = Boolean(!isDiaryKey(key) && store.typingByRoom[key]?.active);
        return (
          `<div class="cd-head-item${unread > 0 ? " has-unread" : ""}${typing ? " is-typing" : ""}" data-head-key="${escHtml(key)}">` +
          `  <button type="button" class="cd-head-btn" data-restore-key="${escHtml(key)}" title="${escHtml(info.title)}（點擊展開）">` +
          `    ${avatarHtml(info, "cd-ava-head")}` +
          `    ${typing ? '<span class="cd-head-typing-dot"></span>' : ""}` +
          `    ${unread > 0 ? `<span class="cd-head-badge">${unread > 9 ? "9+" : unread}</span>` : ""}` +
          `  </button>` +
          `  <span class="cd-head-tip">${escHtml(info.title)}</span>` +
          `  <button type="button" class="cd-head-close" data-close-head="${escHtml(key)}" title="關閉氣泡">✕</button>` +
          `</div>`
        );
      })
      .join("");
  }

  /* ============================================================================
   * Multi-Instance Floating Dock Lifecycle
   * ============================================================================ */
  function ensureInstance(key) {
    if (store.instances.has(key)) return store.instances.get(key);
    const inst = {
      key,
      isDiary: isDiaryKey(key),
      roomId: isDiaryKey(key) ? "" : key,
      catId: isDiaryKey(key) ? diaryCatIdOf(key) : "",
      room: isDiaryKey(key) ? null : findRoomById(key),
      diary: isDiaryKey(key) ? findDiaryByCatId(diaryCatIdOf(key)) : null,
      messages: [],
      diaryEntries: [],
      dmCache: null,
      dmCachePopOpen: false,
      dmCacheBusy: false,
      menuOpen: false,
      p2pMode: "topic",
      replyTo: null,
      attachments: [],
      uploadingCount: 0,
      emojiOpen: false,
      draft: "",
      loading: false,
      loadedOnce: false,
      el: null,
    };
    if (inst.room?.dmCache) inst.dmCache = inst.room.dmCache;
    store.instances.set(key, inst);
    return inst;
  }

  async function openDock(key, opts = {}) {
    if (!key) return;
    closePanel();
    clearUnread(key);
    store.focusedKey = key;

    // Remove from minimized if present
    store.minimizedKeys = store.minimizedKeys.filter((k) => k !== key);

    // Unlimited concurrent open docks: never forcibly evict existing windows!
    // If bottom-right tray slots are already full, auto-cascade the new dock as a floating window.
    if (!store.openKeys.includes(key)) {
      const dockedCount = store.openKeys.filter((k) => !store.bounds[k]?.floating).length;
      if (!store.bounds[key]?.floating && dockedCount >= trayDockCapacity()) {
        const floatingCount = store.openKeys.filter((k) => Boolean(store.bounds[k]?.floating)).length;
        store.bounds[key] = computeCascadeBounds(floatingCount + 1);
      }
      store.openKeys.push(key);
    }

    const inst = ensureInstance(key);
    saveState();
    renderChatHeads();
    renderDockTray();
    bringDockToFront(inst);
    if (!inst.loadedOnce || opts.forceReload) {
      await loadDockData(inst);
    } else {
      scrollDockToBottom(inst);
    }
    if (!opts.noFocus) {
      setTimeout(() => inst.el?.querySelector(".cd-textarea")?.focus(), 40);
    }
  }

  function minimizeDock(key) {
    store.openKeys = store.openKeys.filter((k) => k !== key);
    if (!store.minimizedKeys.includes(key)) {
      store.minimizedKeys.unshift(key);
      if (store.minimizedKeys.length > 16) store.minimizedKeys.pop();
    }
    if (store.focusedKey === key) store.focusedKey = store.openKeys[store.openKeys.length - 1] || "";
    saveState();
    renderDockTray();
    renderChatHeads();
    renderPanel();
  }

  function closeDock(key) {
    store.openKeys = store.openKeys.filter((k) => k !== key);
    store.minimizedKeys = store.minimizedKeys.filter((k) => k !== key);
    const inst = store.instances.get(key);
    if (inst?.el) inst.el.remove();
    store.instances.delete(key);
    if (store.focusedKey === key) store.focusedKey = store.openKeys[store.openKeys.length - 1] || "";
    saveState();
    renderDockTray();
    renderChatHeads();
    renderPanel();
  }

  function openFullPage(key) {
    closePanel();
    clearUnread(key);
    if (isDiaryKey(key)) {
      const cid = diaryCatIdOf(key);
      const dr = findDiaryByCatId(cid);
      if (dr?.sessionId) {
        if (window.V05?.switchView) window.V05.switchView("chat");
        if (window.ChatroomsUI?.closeRoomView) window.ChatroomsUI.closeRoomView();
        window.attachSession?.(dr.sessionId);
      } else if (window.PersonasUI?.openCatById) {
        window.PersonasUI.openCatById(cid);
      }
      return;
    }
    if (window.ChatroomsUI?.openRoom) {
      window.ChatroomsUI.openRoom(key);
    }
  }

  async function loadDockData(inst) {
    inst.loading = true;
    renderDockBody(inst);
    try {
      if (inst.isDiary) {
        const res = await window.api(`/api/personas/diaries?catId=${encodeURIComponent(inst.catId)}`);
        inst.diary = findDiaryByCatId(inst.catId) || inst.diary;
        inst.diaryEntries = Array.isArray(res?.entries) ? res.entries : [];
        inst.loadedOnce = true;
      } else {
        const res = await window.api(`/api/chatrooms/messages?roomId=${encodeURIComponent(inst.roomId)}&limit=80`);
        if (res?.room) inst.room = res.room;
        inst.messages = Array.isArray(res?.messages) ? res.messages : [];
        if (res?.room?.dmCache) inst.dmCache = res.room.dmCache;
        if (res?.typing) store.typingByRoom[inst.roomId] = res.typing;
        inst.loadedOnce = true;
      }
    } catch (err) {
      inst.loadError = err?.message || String(err);
    } finally {
      inst.loading = false;
      renderDockHeader(inst);
      renderDockBody(inst);
      renderDockTyping(inst);
      scrollDockToBottom(inst);
    }
  }

  function scrollDockToBottom(inst) {
    const feed = inst?.el?.querySelector(".cd-messages");
    if (!feed) return;
    requestAnimationFrame(() => {
      feed.scrollTop = feed.scrollHeight;
    });
  }

  /* ============================================================================
   * Dock DOM Rendering
   * ============================================================================ */
  function renderDockTray() {
    const tray = $id("chatDockTray");
    if (!tray) return;

    // Unlimited open docks: keep all openKeys mounted; overflow docks float smoothly
    // Remove DOM elements no longer open
    Array.from(tray.children).forEach((child) => {
      const k = child.dataset.dockKey;
      if (!store.openKeys.includes(k)) child.remove();
    });

    for (const key of store.openKeys) {
      const inst = ensureInstance(key);
      if (!inst.el || !tray.contains(inst.el)) {
        inst.el = buildDockElement(inst);
        tray.appendChild(inst.el);
      }
      applyDockBounds(inst);
      renderDockHeader(inst);
      renderDockBody(inst);
      renderDockTyping(inst);
      renderDockDrafts(inst);
    }
    ensureDmTicker();
  }

  function buildDockElement(inst) {
    const el = document.createElement("section");
    el.className = "cd-win" + (inst.isDiary ? " is-diary-win" : "");
    el.dataset.dockKey = inst.key;

    if (inst.isDiary) {
      el.innerHTML =
        `<header class="cd-head" title="點擊名稱開啟選單；按住拖曳移動；雙擊歸位"></header>` +
        `<div class="cd-head-menu" style="display:none" role="menu"></div>` +
        `<div class="cd-messages cd-diary-feed"></div>` +
        `<div class="cd-resize-handle" title="拖曳調整小窗大小"></div>`;
    } else {
      el.innerHTML =
        `<header class="cd-head" title="點擊名稱開啟選單；按住拖曳移動；雙擊歸位"></header>` +
        `<div class="cd-head-menu" style="display:none" role="menu"></div>` +
        `<div class="cd-dm-pop" style="display:none"></div>` +
        `<div class="cd-messages"></div>` +
        `<div class="cd-typing-bar" style="display:none">` +
        `  <span class="cd-typing-text"></span>` +
        `  <button type="button" class="cd-typing-stop" data-act="cancel-room">⏹ 停</button>` +
        `</div>` +
        `<div class="cd-quick-strip"></div>` +
        `<div class="cd-draft-strip" style="display:none"></div>` +
        `<div class="cd-composer">` +
        `  <input type="file" class="cd-file-input" multiple style="display:none" />` +
        `  <button type="button" class="cd-tool-btn" data-act="attach" title="附加圖片／影片／檔案">📎</button>` +
        `  <div class="cd-emoji-wrap">` +
        `    <button type="button" class="cd-tool-btn" data-act="emoji" title="常用表情">☺</button>` +
        `    <div class="cd-emoji-pop" style="display:none">${QUICK_EMOJIS.map((em) => `<button type="button" class="cd-em-btn" data-em="${em}">${em}</button>`).join("")}</div>` +
        `  </div>` +
        `  <textarea class="cd-textarea" rows="1" placeholder="在這裡直接聊…"></textarea>` +
        `  <button type="button" class="cd-send-btn" data-act="send" title="送出">送出</button>` +
        `</div>` +
        `<div class="cd-resize-handle" title="拖曳調整小窗大小"></div>`;
    }

    bindDockEvents(inst, el);
    return el;
  }

  function renderDockHeader(inst) {
    if (!inst?.el) return;
    const head = inst.el.querySelector(".cd-head");
    if (!head) return;
    const info = resolveAvatarInfo(inst.key);
    let subHtml = "";

    if (inst.isDiary) {
      const dr = findDiaryByCatId(inst.catId) || inst.diary;
      const st = dr?.running ? "✍️ 寫日記中…" : dr?.wroteToday ? "今日已寫" : dr?.lastDiaryDate || "日記小屋";
      subHtml = `<span class="cd-sub-txt">${escHtml(st)}</span>`;
    } else {
      const r = inst.room || findRoomById(inst.roomId);
      const typing = store.typingByRoom[inst.roomId];
      if (typing?.active) {
        subHtml = `<span class="cd-sub-typing">⚡ 正在輸入中…</span>`;
      } else if (r?.kind === "dm") {
        const dc = inst.dmCache || r.dmCache;
        if (dc?.isLocal) {
          subHtml = `<button type="button" class="cd-dm-pill is-local" data-act="dm-cache-toggle" title="查看本地 0 額度短聊記憶設定">🏠 0額度</button>`;
        } else if (dc?.isHot && dmLiveRemainingSec(dc) > 0) {
          const rem = formatCountdown(dmLiveRemainingSec(dc));
          subHtml = `<button type="button" class="cd-dm-pill is-hot" data-act="dm-cache-toggle" title="點擊調整熱快取檔位或手動換新">⚡ 熱快取 ${rem}</button>`;
        } else {
          subHtml = `<button type="button" class="cd-dm-pill" data-act="dm-cache-toggle" title="檢視短聊熱快取與記憶膠囊">🌱 新短聊</button>`;
        }
      } else if (r?.kind === "p2p") {
        subHtml = `<span class="cd-sub-txt">AI 助手互相私訊</span>`;
      } else {
        const cnt = (r?.members || []).length;
        subHtml = `<span class="cd-sub-txt">${cnt ? `${cnt} 隻AI 助手在線` : "助手空間聊天室"}</span>`;
      }
    }

    const isFloating = Boolean(store.bounds[inst.key]?.floating);
    head.innerHTML =
      `<div class="cd-head-left${inst.menuOpen ? " is-menu-open" : ""}" data-act="toggle-head-menu" title="點擊展開視窗功能選單">` +
      `  ${avatarHtml(info, "cd-ava-sm")}` +
      `  <div class="cd-head-meta">` +
      `    <div class="cd-head-title-row">` +
      `      <span class="cd-head-title" title="${escHtml(info.title)}">${escHtml(info.title)}</span>` +
      `      <span class="cd-head-caret" aria-hidden="true">▾</span>` +
      `    </div>` +
      `    <div class="cd-head-sub">${subHtml}</div>` +
      `  </div>` +
      `</div>` +
      `<div class="cd-head-actions">` +
      (isFloating ? `  <button type="button" class="cd-hbtn" data-act="redock" title="歸位回右下角托盤">⌖</button>` : "") +
      `  <button type="button" class="cd-hbtn" data-act="minimize" title="縮小到右上角氣泡">—</button>` +
      `  <button type="button" class="cd-hbtn cd-hbtn-close" data-act="close" title="關閉小窗">✕</button>` +
      `</div>`;

    renderDockHeadMenu(inst);
    if (!inst.isDiary) {
      renderDockQuickStrip(inst);
      if (inst.dmCachePopOpen) renderDockDmCachePopover(inst);
    }
  }

  function closeAllDockHeadMenus(exceptKey = "") {
    for (const [k, it] of store.instances.entries()) {
      if (k === exceptKey) continue;
      if (it.menuOpen) {
        it.menuOpen = false;
        renderDockHeadMenu(it);
        it.el?.querySelector(".cd-head-left")?.classList.remove("is-menu-open");
      }
    }
  }

  function closeAllDockEmojis(exceptKey = "") {
    for (const [k, it] of store.instances.entries()) {
      if (k === exceptKey) continue;
      if (it.emojiOpen) {
        it.emojiOpen = false;
        const ep = it.el?.querySelector(".cd-emoji-pop");
        if (ep) ep.style.display = "none";
      }
    }
  }

  function renderDockHeadMenu(inst) {
    const menu = inst?.el?.querySelector(".cd-head-menu");
    if (!menu) return;
    const headLeft = inst.el?.querySelector(".cd-head-left");
    if (headLeft) headLeft.classList.toggle("is-menu-open", Boolean(inst.menuOpen));
    if (!inst.menuOpen) {
      menu.style.display = "none";
      return;
    }
    const isFloating = Boolean(store.bounds[inst.key]?.floating);
    const items = [];
    const sep = () => items.push(`<div class="cd-hm-sep"></div>`);
    const item = (icon, label, act, cls = "") =>
      items.push(
        `<button type="button" class="cd-hm-item ${cls}" data-hm-act="${escHtml(act)}" role="menuitem">` +
        `<span class="cd-hm-ico">${icon}</span><span class="cd-hm-lbl">${escHtml(label)}</span>` +
        `</button>`
      );

    if (inst.isDiary) {
      item("↗", "在主畫面開啟", "full-page");
      item("🎭", "查看靈魂檔案", "open-persona");
      item("✍️", "寫今日日記", "write-diary", "is-accent");
      sep();
      item("🔄", "重新整理日記", "reload-dock");
      if (isFloating) item("⌖", "吸回右下角托盤", "redock");
      item("—", "縮小為右上角氣泡", "minimize");
    } else {
      const r = inst.room || findRoomById(inst.roomId);
      item("↗", "在全頁視圖開啟", "full-page");
      if (r?.kind === "dm") {
        const dmCatId = (r.members || [])[0] || "";
        if (dmCatId) item("🎭", "查看角色檔案", "open-dm-persona");
        sep();
        item("⚡", "熱快取檔位與記憶膠囊", "dm-cache-toggle");
        item("🌱", "立即換新短聊", "dm-retire");
        item("🗜️", "0額度壓縮歷史", "dm-compress");
      } else {
        item("📣", r?.kind === "p2p" ? "請AI 助手繼續聊" : "請成員接話", "nudge");
        sep();
        item("＋", "建立新群組", "open-new-group");
        item("🐾", "開啟角色互聊", "open-p2p-modal");
      }
      sep();
      item("🔄", "重新載入訊息", "reload-dock");
      if (isFloating) item("⌖", "吸回右下角托盤", "redock");
      item("—", "縮小為右上角氣泡", "minimize");
    }

    menu.innerHTML = items.join("");
    menu.style.display = "flex";
  }

  function renderDockQuickStrip(inst) {
    const strip = inst.el?.querySelector(".cd-quick-strip");
    if (!strip) return;
    const r = inst.room || findRoomById(inst.roomId);
    if (!r) {
      strip.style.display = "none";
      return;
    }
    if (r.kind === "p2p") {
      strip.style.display = "flex";
      strip.innerHTML =
        `<button type="button" class="cd-qchip${inst.p2pMode === "topic" ? " active" : ""}" data-p2p-mode="topic">🎯 拋話題</button>` +
        `<button type="button" class="cd-qchip${inst.p2pMode === "interject" ? " active" : ""}" data-p2p-mode="interject">💬 使用者插話</button>` +
        `<button type="button" class="cd-qchip cd-qchip-nudge" data-act="nudge">📣 繼續聊</button>`;
      return;
    }
    if (r.kind === "dm") {
      strip.style.display = "none";
      return;
    }
    const members = r.members || [];
    if (!members.length) {
      strip.style.display = "none";
      return;
    }
    strip.style.display = "flex";
    strip.innerHTML =
      members
        .map((cid) => {
          const cm = findCatMeta(cid);
          const nm = cm?.name || cid;
          return `<button type="button" class="cd-qchip" data-mention="${escHtml(nm)}" title="點名 ${escHtml(nm)}">@${escHtml(nm.replace(/姊姊|醬/g, ""))}</button>`;
        })
        .join("") +
      `<button type="button" class="cd-qchip cd-qchip-nudge" data-act="nudge" title="請AI 助手接話">📣 接話</button>`;
  }

  function renderDockDmCachePopover(inst) {
    const pop = inst.el?.querySelector(".cd-dm-pop");
    if (!pop) return;
    if (!inst.dmCachePopOpen) {
      pop.style.display = "none";
      return;
    }
    pop.style.display = "block";
    const dc = inst.dmCache || {};
    const rem = dmLiveRemainingSec(dc);
    const preset = dc.preset || "balanced";
    const capsuleTxt = (dc.capsuleText || "").trim();
    pop.innerHTML =
      `<div class="cd-dmp-head">` +
      `  <span>${dc.isLocal ? "🏠 本地 0 額度短聊" : dc.isHot && rem > 0 ? `⚡ 熱快取剩 ${formatCountdown(rem)}` : "🌱 下則開極簡新短聊"}</span>` +
      `  <button type="button" class="cd-dmp-x" data-act="dm-cache-close">✕</button>` +
      `</div>` +
      `<div class="cd-dmp-stats">` +
      `  <span>輪數 ${dc.turnCount || 0}/${dc.maxTurns || 10}</span>` +
      `  <span>已壓縮 ${dc.compressedCount || 0} 條</span>` +
      `  ${dc.estSavedTokens ? `<span>省 ~${Math.round(dc.estSavedTokens / 1000)}K</span>` : ""}` +
      `</div>` +
      `<div class="cd-dmp-presets">` +
      `  <button type="button" class="cd-dmp-p${preset === "ultra" ? " active" : ""}" data-dm-preset="ultra">超省</button>` +
      `  <button type="button" class="cd-dmp-p${preset === "balanced" ? " active" : ""}" data-dm-preset="balanced">平衡</button>` +
      `  <button type="button" class="cd-dmp-p${preset === "deep" ? " active" : ""}" data-dm-preset="deep">深聊</button>` +
      `</div>` +
      (capsuleTxt ? `<div class="cd-dmp-cap">${escHtml(capsuleTxt.slice(0, 220))}${capsuleTxt.length > 220 ? "…" : ""}</div>` : "") +
      `<div class="cd-dmp-actions">` +
      `  <button type="button" class="cd-dmp-act" data-dm-act="retire" ${inst.dmCacheBusy ? "disabled" : ""}>🌱 立即換新</button>` +
      `  <button type="button" class="cd-dmp-act" data-dm-act="compress" ${inst.dmCacheBusy ? "disabled" : ""}>🗜️ 0額度壓縮</button>` +
      `</div>`;
  }

  function buildDockMsgHtml(inst, m) {
    if (m.senderType === "system") {
      return `<div class="cd-msg-sys">${escHtml(m.text || "")}</div>`;
    }
    const isMaster = m.senderType === "master";
    const r = inst.room || findRoomById(inst.roomId);
    const isP2pRight = r?.kind === "p2p" && (r.members || [])[1] === m.senderId;
    const sideCls = isMaster || isP2pRight ? "is-right" : "is-left";
    const cm = !isMaster ? findCatMeta(m.senderId) : null;
    const avaSrc = cm?.avatar || "";
    const senderName = isMaster ? "Master" : m.senderName || cm?.name || m.senderId || "AI 助手";
    const timeStr = formatShortTime(m.createdAt || m.ts);

    let dmTag = "";
    if (m.dmCacheMode === "hot") dmTag = `<span class="cd-dm-tag is-hot">⚡熱快取</span>`;
    else if (m.dmCacheMode === "fresh") dmTag = `<span class="cd-dm-tag is-fresh">🌱新短聊</span>`;
    else if (m.dmCacheMode === "local") dmTag = `<span class="cd-dm-tag is-local">🏠0額度</span>`;

    let replyHtml = "";
    if (m.replyTo && (m.replyTo.preview || m.replyTo.senderName)) {
      replyHtml = `<div class="cd-msg-reply">↩ ${escHtml(m.replyTo.senderName || "")}：${escHtml((m.replyTo.preview || "").slice(0, 56))}</div>`;
    }

    let attHtml = "";
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (atts.length) {
      attHtml = `<div class="cd-msg-atts">${atts
        .map((a) => {
          const url = window.AgyCommon.safeUrl(a.url, true);
          const name = a.name || "附件";
          const mime = String(a.mimeType || "").toLowerCase();
          const isImg = Boolean(a.isImage || a.kind === "image" || mime.startsWith("image/"));
          const isVid = Boolean(a.isVideo || a.kind === "video" || mime.startsWith("video/"));
          if (isImg && url) {
            return `<img class="cd-att-img" src="${escHtml(url)}" alt="${escHtml(name)}" data-lightbox="${escHtml(url)}" />`;
          }
          if (isVid && url) {
            return `<video class="cd-att-vid" controls preload="metadata" src="${escHtml(url)}"></video>`;
          }
          return `<a class="cd-att-file" href="${escHtml(url || "#")}" target="_blank" rel="noopener noreferrer">📎 ${escHtml(name)}</a>`;
        })
        .join("")}</div>`;
    }

    const bodyHtml = m.text ? `<div class="cd-msg-text">${renderMd(m.text)}</div>` : "";
    const mid = escHtml(m.id || "");
    const rawPreview = escHtml(String(m.text || "").replace(/\s+/g, " ").slice(0, 120));
    const safeAvaSrc = window.AgyCommon.safeUrl(avaSrc, true);

    return (
      `<div class="cd-msg ${sideCls}" data-mid="${mid}">` +
      (!isMaster && safeAvaSrc ? `<img class="cd-msg-ava" src="${escHtml(safeAvaSrc)}" alt="" onerror="this.style.display='none'" />` : "") +
      `  <div class="cd-msg-col">` +
      `    <div class="cd-msg-meta">` +
      `      <span class="cd-msg-sender">${escHtml(senderName)}</span>` +
      `      ${dmTag}` +
      `      <span class="cd-msg-time">${escHtml(timeStr)}</span>` +
      `      <button type="button" class="cd-msg-act" data-reply-mid="${mid}" data-reply-name="${escHtml(senderName)}" data-reply-pv="${rawPreview}" title="回覆這句">↩</button>` +
      `    </div>` +
      `    <div class="cd-bubble">${replyHtml}${bodyHtml}${attHtml}</div>` +
      `  </div>` +
      `</div>`
    );
  }

  function renderDockBody(inst) {
    const feed = inst?.el?.querySelector(".cd-messages");
    if (!feed) return;
    if (inst.loading && !inst.loadedOnce) {
      feed.innerHTML = `<div class="cd-feed-empty">載入中…</div>`;
      return;
    }
    if (inst.isDiary) {
      if (!inst.diaryEntries.length) {
        feed.innerHTML = `<div class="cd-feed-empty">這隻AI 助手還沒有日記存檔，點下方按鈕請她寫今天的第一篇吧 🐾</div>`;
        return;
      }
      feed.innerHTML = inst.diaryEntries
        .slice(0, 15)
        .reverse()
        .map((e) => {
          const dt = e.date || (e.at || "").slice(0, 10) || "";
          const title = e.title || "每日工作筆記";
          const body = e.body || e.excerpt || "";
          return (
            `<article class="cd-diary-card">` +
            `  <div class="cd-dc-head"><span class="cd-dc-date">${escHtml(dt)}</span><strong class="cd-dc-title">${escHtml(title)}</strong></div>` +
            `  <div class="cd-dc-body">${renderMd(body)}</div>` +
            `</article>`
          );
        })
        .join("");
      return;
    }

    if (!inst.messages.length) {
      feed.innerHTML = `<div class="cd-feed-empty">還沒有訊息，先打聲招呼吧 🐾</div>`;
      return;
    }
    feed.innerHTML = inst.messages.map((m) => buildDockMsgHtml(inst, m)).join("");
  }

  function appendDockMessageLive(inst, msg) {
    if (!inst || !msg) return;
    if (msg.id && inst.messages.some((x) => x.id === msg.id)) return;
    inst.messages.push(msg);
    const feed = inst.el?.querySelector(".cd-messages");
    if (!feed) return;
    const empty = feed.querySelector(".cd-feed-empty");
    if (empty) empty.remove();
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
    const tmp = document.createElement("div");
    tmp.innerHTML = buildDockMsgHtml(inst, msg);
    if (tmp.firstElementChild) feed.appendChild(tmp.firstElementChild);
    if (nearBottom) scrollDockToBottom(inst);
  }

  function renderDockTyping(inst) {
    if (!inst?.el || inst.isDiary) return;
    const bar = inst.el.querySelector(".cd-typing-bar");
    const txtEl = inst.el.querySelector(".cd-typing-text");
    if (!bar || !txtEl) return;
    const tp = store.typingByRoom[inst.roomId];
    if (tp && tp.active) {
      const who = tp.catName || tp.senderName || "AI 助手";
      txtEl.textContent = `⚡ ${who} 正在輸入…`;
      bar.style.display = "flex";
    } else {
      bar.style.display = "none";
    }
  }

  function renderDockDrafts(inst) {
    if (!inst?.el || inst.isDiary) return;
    const strip = inst.el.querySelector(".cd-draft-strip");
    if (!strip) return;
    const parts = [];
    if (inst.replyTo) {
      parts.push(
        `<span class="cd-draft-chip">↩ ${escHtml(inst.replyTo.senderName)}：${escHtml((inst.replyTo.preview || "").slice(0, 26))}<button type="button" data-clear-reply="1">×</button></span>`
      );
    }
    if (inst.uploadingCount > 0) {
      parts.push(`<span class="cd-draft-chip is-busy">⏳ 上傳中 (${inst.uploadingCount})…</span>`);
    }
    inst.attachments.forEach((att, idx) => {
      const ico = att.isImage ? "🖼️" : att.isVideo ? "🎬" : "📎";
      parts.push(
        `<span class="cd-draft-chip">${ico} ${escHtml((att.name || "附件").slice(0, 18))}<button type="button" data-del-att="${idx}">×</button></span>`
      );
    });
    if (!parts.length) {
      strip.style.display = "none";
      strip.innerHTML = "";
    } else {
      strip.style.display = "flex";
      strip.innerHTML = parts.join("");
    }
  }

  /* ============================================================================
   * Sending & Uploads inside Floating Docks (Zero Backend Duplication)
   * ============================================================================ */
  function getDockCsrfToken() {
    return document.querySelector('meta[name="agy-csrf"]')?.content || "";
  }

  async function uploadFilesToDock(inst, fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length || inst.isDiary) return;
    const csrf = getDockCsrfToken();
    for (const file of files) {
      if (inst.attachments.length >= 6) {
        alert("單則訊息最多附加 6 個檔案／圖片／影片喔！");
        break;
      }
      inst.uploadingCount += 1;
      renderDockDrafts(inst);
      try {
        const fname =
          file.name ||
          (file.type?.startsWith("image/")
            ? `pasted_${Date.now()}.png`
            : file.type?.startsWith("video/")
            ? `video_${Date.now()}.mp4`
            : `file_${Date.now()}.bin`);
        const headers = {
          "Content-Type": "application/octet-stream",
          "X-Room-Id": encodeURIComponent(inst.roomId),
          "X-File-Name": encodeURIComponent(fname),
          "X-File-Mime": encodeURIComponent(file.type || "application/octet-stream"),
        };
        if (csrf) headers["X-AGY-Token"] = csrf;
        const resp = await fetch("/api/chatrooms/upload_raw", {
          method: "POST",
          headers,
          body: file,
        });
        let data = null;
        try {
          data = await resp.json();
        } catch {}
        if (!resp.ok || data?.ok === false || !data?.attachment) {
          const errMsg = data?.error || `HTTP ${resp.status}`;
          throw new Error(errMsg);
        }
        inst.attachments.push(data.attachment);
      } catch (err) {
        console.warn("[ChatDock] upload failed:", err);
        alert(`附件上傳失敗（${file.name || "檔案"}）：${err?.message || err}`);
      } finally {
        inst.uploadingCount = Math.max(0, inst.uploadingCount - 1);
        renderDockDrafts(inst);
      }
    }
  }

  async function sendDockMessage(inst) {
    if (!inst || inst.isDiary) return;
    if (inst.uploadingCount > 0) return;
    const ta = inst.el?.querySelector(".cd-textarea");
    const text = (ta?.value || "").trim();
    if (!text && !inst.attachments.length) return;

    const payload = {
      roomId: inst.roomId,
      text,
      attachments: inst.attachments.slice(),
    };
    if (inst.replyTo) payload.replyTo = inst.replyTo;
    const r = inst.room || findRoomById(inst.roomId);
    if (r?.kind === "p2p") payload.p2pMode = inst.p2pMode;

    if (ta) {
      ta.value = "";
      ta.style.height = "auto";
    }
    inst.draft = "";
    inst.replyTo = null;
    inst.attachments = [];
    if (inst.emojiOpen) {
      inst.emojiOpen = false;
      const ep = inst.el?.querySelector(".cd-emoji-pop");
      if (ep) ep.style.display = "none";
    }
    renderDockDrafts(inst);

    try {
      const res = await window.api("/api/chatrooms/send", payload);
      if (res?.message) appendDockMessageLive(inst, res.message);
    } catch (err) {
      if (ta) ta.value = text;
      console.warn("[ChatDock] send failed:", err);
    }
  }

  async function handleDockDmCacheAction(inst, act, presetVal) {
    if (!inst || inst.dmCacheBusy) return;
    inst.dmCacheBusy = true;
    renderDockDmCachePopover(inst);
    try {
      let res = null;
      if (presetVal) {
        res = await window.api("/api/chatrooms/dm/memory/config", { roomId: inst.roomId, preset: presetVal });
      } else if (act === "retire") {
        res = await window.api("/api/chatrooms/dm/memory/retire", { roomId: inst.roomId });
      } else if (act === "compress") {
        res = await window.api("/api/chatrooms/dm/memory/compress", { roomId: inst.roomId });
      }
      if (res?.dmCache) {
        inst.dmCache = res.dmCache;
      } else {
        const fresh = await window.api(`/api/chatrooms/dm/memory?roomId=${encodeURIComponent(inst.roomId)}`);
        if (fresh?.dmCache) inst.dmCache = fresh.dmCache;
      }
    } catch (err) {
      console.warn("[ChatDock] dm cache action error:", err);
    } finally {
      inst.dmCacheBusy = false;
      renderDockHeader(inst);
      renderDockDmCachePopover(inst);
    }
  }

  function bindDockEvents(inst, el) {
    el.addEventListener("mousedown", () => {
      store.focusedKey = inst.key;
      bringDockToFront(inst);
      clearUnread(inst.key);
    });

    // Drag header to freely move floating chat window anywhere on screen
    const headEl = el.querySelector(".cd-head");
    el.addEventListener("mousedown", () => {
      bringDockToFront(inst);
    });

    headEl?.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      e.preventDefault();
      bringDockToFront(inst);
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = el.getBoundingClientRect();
      const origLeft = rect.left;
      const origTop = rect.top;
      const curW = rect.width;
      const curH = rect.height;
      let moved = false;

      const onMove = (mv) => {
        const dx = mv.clientX - startX;
        const dy = mv.clientY - startY;
        if (!moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        moved = true;
        if (inst.menuOpen) {
          inst.menuOpen = false;
          renderDockHeadMenu(inst);
        }
        const nx = Math.max(8, Math.min(window.innerWidth - curW - 8, origLeft + dx));
        const ny = Math.max(48, Math.min(window.innerHeight - curH - 8, origTop + dy));
        el.classList.add("is-floating", "is-dragging");
        el.style.left = `${Math.round(nx)}px`;
        el.style.top = `${Math.round(ny)}px`;
        el.style.width = `${Math.round(curW)}px`;
        el.style.height = `${Math.round(curH)}px`;
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        el.classList.remove("is-dragging");
        if (moved) {
          inst._justDraggedAt = Date.now();
          const r = el.getBoundingClientRect();
          store.bounds[inst.key] = {
            floating: true,
            left: Math.round(r.left),
            top: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
          saveState();
          renderDockHeader(inst);
        }
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    headEl?.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      if (store.bounds[inst.key]?.floating) {
        redockWindow(inst.key);
      }
    });

    // Bottom-right corner resize handle (auto-pins to current coords so drag tracks pointer 1:1)
    const resizeEl = el.querySelector(".cd-resize-handle");
    resizeEl?.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      bringDockToFront(inst);
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = el.getBoundingClientRect();
      const origW = rect.width;
      const origH = rect.height;
      // Pin to current left/top while resizing so bottom-right corner tracks cursor smoothly
      el.classList.add("is-floating", "is-resizing");
      el.style.left = `${Math.round(rect.left)}px`;
      el.style.top = `${Math.round(rect.top)}px`;
      el.style.width = `${Math.round(origW)}px`;
      el.style.height = `${Math.round(origH)}px`;

      const maxW = Math.max(300, window.innerWidth - rect.left - 8);
      const maxH = Math.max(260, window.innerHeight - rect.top - 8);

      const onMove = (mv) => {
        const nw = Math.max(280, Math.min(maxW, origW + (mv.clientX - startX)));
        const nh = Math.max(260, Math.min(maxH, origH + (mv.clientY - startY)));
        el.style.width = `${Math.round(nw)}px`;
        el.style.height = `${Math.round(nh)}px`;
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        el.classList.remove("is-resizing");
        const r = el.getBoundingClientRect();
        store.bounds[inst.key] = {
          floating: true,
          left: Math.round(r.left),
          top: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
        saveState();
        renderDockHeader(inst);
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    el.addEventListener("click", async (e) => {
      const lbImg = e.target.closest("img[data-lightbox]");
      if (lbImg && typeof window.openLightbox === "function") {
        window.openLightbox(lbImg.dataset.lightbox);
        return;
      }

      const replyBtn = e.target.closest("button[data-reply-mid]");
      if (replyBtn) {
        inst.replyTo = {
          id: replyBtn.dataset.replyMid,
          senderName: replyBtn.dataset.replyName,
          preview: replyBtn.dataset.replyPv,
        };
        renderDockDrafts(inst);
        el.querySelector(".cd-textarea")?.focus();
        return;
      }

      if (e.target.closest("button[data-clear-reply]")) {
        inst.replyTo = null;
        renderDockDrafts(inst);
        return;
      }

      const delAtt = e.target.closest("button[data-del-att]");
      if (delAtt) {
        inst.attachments.splice(Number(delAtt.dataset.delAtt), 1);
        renderDockDrafts(inst);
        return;
      }

      const mentionBtn = e.target.closest("button[data-mention]");
      if (mentionBtn) {
        const ta = el.querySelector(".cd-textarea");
        if (ta) {
          const tag = `@${mentionBtn.dataset.mention} `;
          ta.value = ta.value ? `${ta.value}${ta.value.endsWith(" ") ? "" : " "}${tag}` : tag;
          ta.focus();
        }
        return;
      }

      const p2pBtn = e.target.closest("button[data-p2p-mode]");
      if (p2pBtn) {
        inst.p2pMode = p2pBtn.dataset.p2pMode === "interject" ? "interject" : "topic";
        renderDockQuickStrip(inst);
        return;
      }

      const emBtn = e.target.closest("button[data-em]");
      if (emBtn) {
        e.stopPropagation();
        const ta = el.querySelector(".cd-textarea");
        const em = emBtn.dataset.em || "";
        if (ta && em) {
          const st = typeof ta.selectionStart === "number" ? ta.selectionStart : ta.value.length;
          const ed = typeof ta.selectionEnd === "number" ? ta.selectionEnd : ta.value.length;
          ta.value = ta.value.slice(0, st) + em + ta.value.slice(ed);
          const pos = st + em.length;
          try { ta.setSelectionRange(pos, pos); } catch {}
          inst.draft = ta.value;
          ta.style.height = "auto";
          ta.style.height = `${Math.min(100, Math.max(32, ta.scrollHeight))}px`;
          ta.focus();
        }
        // 保持表情面板開啟以支援連點多個表情；點外部、按 ESC 或送出時再關閉
        return;
      }

      const dmPreset = e.target.closest("button[data-dm-preset]");
      if (dmPreset) {
        handleDockDmCacheAction(inst, "", dmPreset.dataset.dmPreset);
        return;
      }

      const dmAct = e.target.closest("button[data-dm-act]");
      if (dmAct) {
        handleDockDmCacheAction(inst, dmAct.dataset.dmAct, "");
        return;
      }

      const hmBtn = e.target.closest("button[data-hm-act]");
      if (hmBtn) {
        e.stopPropagation();
        const hmAct = hmBtn.dataset.hmAct;
        inst.menuOpen = false;
        renderDockHeadMenu(inst);
        if (hmAct === "full-page") openFullPage(inst.key);
        else if (hmAct === "open-persona") window.PersonasUI?.openCatById?.(inst.catId);
        else if (hmAct === "open-dm-persona") {
          const r = inst.room || findRoomById(inst.roomId);
          const cid = (r?.members || [])[0] || "";
          if (cid) window.PersonasUI?.openCatById?.(cid);
        } else if (hmAct === "write-diary") window.PersonasUI?.triggerWriteDiary?.(inst.catId);
        else if (hmAct === "reload-dock") loadDockData(inst);
        else if (hmAct === "redock") redockWindow(inst.key);
        else if (hmAct === "minimize") minimizeDock(inst.key);
        else if (hmAct === "nudge") window.api("/api/chatrooms/nudge", { roomId: inst.roomId }).catch(() => {});
        else if (hmAct === "open-new-group") window.ChatroomsUI?.openGroupModal?.();
        else if (hmAct === "open-p2p-modal") window.ChatroomsUI?.openP2pModal?.();
        else if (hmAct === "dm-cache-toggle") {
          inst.dmCachePopOpen = !inst.dmCachePopOpen;
          if (inst.dmCachePopOpen) {
            try {
              const res = await window.api(`/api/chatrooms/dm/memory?roomId=${encodeURIComponent(inst.roomId)}`);
              if (res?.dmCache) inst.dmCache = res.dmCache;
            } catch {}
          }
          renderDockDmCachePopover(inst);
        } else if (hmAct === "dm-retire") {
          handleDockDmCacheAction(inst, "retire", "");
        } else if (hmAct === "dm-compress") {
          handleDockDmCacheAction(inst, "compress", "");
        }
        return;
      }

      const actEl = e.target.closest("[data-act]");
      if (!actEl) {
        if (inst.menuOpen && !e.target.closest(".cd-head-menu")) {
          inst.menuOpen = false;
          renderDockHeadMenu(inst);
        }
        if (inst.emojiOpen && !e.target.closest(".cd-emoji-wrap")) {
          inst.emojiOpen = false;
          const ep = el.querySelector(".cd-emoji-pop");
          if (ep) ep.style.display = "none";
        }
        return;
      }
      const act = actEl.dataset.act;
      if (act === "toggle-head-menu") {
        if (Date.now() - (inst._justDraggedAt || 0) < 180) return;
        if (e.target.closest(".cd-dm-pill")) return;
        e.stopPropagation();
        closeAllDockHeadMenus(inst.key);
        inst.menuOpen = !inst.menuOpen;
        renderDockHeadMenu(inst);
        return;
      }
      if (inst.menuOpen) {
        inst.menuOpen = false;
        renderDockHeadMenu(inst);
      }
      if (act === "minimize") minimizeDock(inst.key);
      else if (act === "close") closeDock(inst.key);
      else if (act === "redock") redockWindow(inst.key);
      else if (act === "full-page") openFullPage(inst.key);
      else if (act === "send") sendDockMessage(inst);
      else if (act === "attach") el.querySelector(".cd-file-input")?.click();
      else if (act === "emoji") {
        e.stopPropagation();
        closeAllDockEmojis(inst.key);
        inst.emojiOpen = !inst.emojiOpen;
        const ep = el.querySelector(".cd-emoji-pop");
        if (ep) {
          if (inst.emojiOpen) renderDockEmojiPop(ep);
          ep.style.display = inst.emojiOpen ? "grid" : "none";
        }
      } else if (act === "nudge") {
        window.api("/api/chatrooms/nudge", { roomId: inst.roomId }).catch(() => {});
      } else if (act === "cancel-room") {
        window.api("/api/chatrooms/cancel", { roomId: inst.roomId }).catch(() => {});
      } else if (act === "dm-cache-toggle") {
        inst.dmCachePopOpen = !inst.dmCachePopOpen;
        if (inst.dmCachePopOpen) {
          try {
            const res = await window.api(`/api/chatrooms/dm/memory?roomId=${encodeURIComponent(inst.roomId)}`);
            if (res?.dmCache) inst.dmCache = res.dmCache;
          } catch {}
        }
        renderDockDmCachePopover(inst);
      } else if (act === "dm-cache-close") {
        inst.dmCachePopOpen = false;
        renderDockDmCachePopover(inst);
      } else if (act === "write-diary") {
        window.PersonasUI?.triggerWriteDiary?.(inst.catId);
      } else if (act === "open-persona") {
        window.PersonasUI?.openCatById?.(inst.catId);
      }
    });

    if (!inst.isDiary) {
      const emojiWrap = el.querySelector(".cd-emoji-wrap");
      emojiWrap?.addEventListener("mousedown", (e) => e.preventDefault());

      const fileInp = el.querySelector(".cd-file-input");
      fileInp?.addEventListener("change", (e) => {
        if (e.target.files?.length) uploadFilesToDock(inst, e.target.files);
        e.target.value = "";
      });

      const ta = el.querySelector(".cd-textarea");
      ta?.addEventListener("input", () => {
        inst.draft = ta.value;
        ta.style.height = "auto";
        ta.style.height = `${Math.min(100, Math.max(32, ta.scrollHeight))}px`;
      });
      ta?.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        const enterNewline = Boolean($id("enterMode")?.checked);
        if (e.key === "Enter") {
          if ((enterNewline && (e.ctrlKey || e.metaKey)) || (!enterNewline && !e.shiftKey)) {
            e.preventDefault();
            sendDockMessage(inst);
          }
        }
      });
      ta?.addEventListener("paste", (e) => {
        const files = [];
        for (const it of Array.from(e.clipboardData?.items || [])) {
          if (it.kind === "file") {
            const f = it.getAsFile();
            if (f) files.push(f);
          }
        }
        if (files.length) {
          e.preventDefault();
          uploadFilesToDock(inst, files);
        }
      });

      el.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          el.classList.add("is-drop");
        }
      });
      el.addEventListener("dragleave", () => el.classList.remove("is-drop"));
      el.addEventListener("drop", (e) => {
        el.classList.remove("is-drop");
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          uploadFilesToDock(inst, e.dataTransfer.files);
        }
      });
    }
  }

  function ensureDmTicker() {
    const needsTick =
      store.openKeys.some((k) => {
        const inst = store.instances.get(k);
        return inst && !inst.isDiary && inst.dmCache?.isHot;
      }) ||
      (store.panelOpen && (store.roomsData?.dms || []).some((r) => r.dmCache?.isHot));

    if (needsTick && !store.dmTicker) {
      store.dmTicker = setInterval(() => {
        for (const key of store.openKeys) {
          const inst = store.instances.get(key);
          if (inst && !inst.isDiary && inst.dmCache?.isHot) {
            const pill = inst.el?.querySelector(".cd-dm-pill.is-hot");
            const rem = dmLiveRemainingSec(inst.dmCache);
            if (pill) {
              if (rem > 0) pill.textContent = `⚡ 熱快取 ${formatCountdown(rem)}`;
              else {
                inst.dmCache.isHot = false;
                renderDockHeader(inst);
              }
            }
          }
        }
      }, 1000);
    } else if (!needsTick && store.dmTicker) {
      clearInterval(store.dmTicker);
      store.dmTicker = null;
    }
  }

  /* ============================================================================
   * Data Sync & SSE Fan-Out
   * ============================================================================ */
  function updateData({ chatrooms, catRooms } = {}) {
    if (chatrooms) store.roomsData = chatrooms;
    if (Array.isArray(catRooms)) store.catRooms = catRooms;

    // Hydrate saved docks once data arrives
    if (!store.hydrated && (store.roomsData || store.catRooms.length)) {
      store.hydrated = true;
      const validKey = (k) => (isDiaryKey(k) ? Boolean(findDiaryByCatId(diaryCatIdOf(k))) : Boolean(findRoomById(k)));
      store.openKeys = store.openKeys.filter(validKey);
      store.minimizedKeys = store.minimizedKeys.filter(validKey);
      renderChatHeads();
      renderDockTray();
      for (const key of store.openKeys) {
        const inst = store.instances.get(key);
        if (inst && !inst.loadedOnce) loadDockData(inst);
      }
    } else {
      // Refresh metadata in open docks
      for (const inst of store.instances.values()) {
        if (inst.isDiary) inst.diary = findDiaryByCatId(inst.catId) || inst.diary;
        else {
          const fresh = findRoomById(inst.roomId);
          if (fresh) {
            inst.room = fresh;
            if (fresh.dmCache && (!inst.dmCache || !inst.dmCache.presets)) inst.dmCache = fresh.dmCache;
          }
        }
        renderDockHeader(inst);
      }
      renderChatHeads();
    }
    updateTopButtonBadge();
    if (store.panelOpen) renderPanel();
  }

  function handleSse(msg) {
    if (!msg || !msg.type) return false;

    if (msg.type === "chatroom_message") {
      const p = msg.payload || {};
      const rid = p.roomId;
      const m = p.message;
      if (!rid || !m) return false;

      const isOpenInDock = store.openKeys.includes(rid);
      const isOpenFull = Boolean(window.ChatroomsUI?.isOpen?.() && window.state?._activeChatroomId === rid);

      const inst = store.instances.get(rid);
      if (inst && isOpenInDock) {
        appendDockMessageLive(inst, m);
      }
      if (!isOpenInDock && !isOpenFull && m.senderType !== "master") {
        incrementUnread(rid);
        renderChatHeads();
      }
      // Update cached preview softly
      const r = findRoomById(rid);
      if (r) {
        r.lastMessagePreview = String(m.text || "").replace(/\s+/g, " ").slice(0, 80);
        const normTs = parseAnyTimestampMs(m.createdAt || m.ts);
        r.lastMessageAt = m.createdAt || (Number.isFinite(normTs) ? new Date(normTs).toISOString() : new Date().toISOString());
      }
      if (store.panelOpen) renderPanel();
      return false; // Always let ChatroomsUI handle full-page view too
    }

    if (msg.type === "chatroom_typing") {
      const p = msg.payload || {};
      if (p.roomId) {
        store.typingByRoom[p.roomId] = p.active ? p : null;
        const inst = store.instances.get(p.roomId);
        if (inst) {
          renderDockHeader(inst);
          renderDockTyping(inst);
        }
        updateTopButtonBadge();
        renderChatHeads();
        if (store.panelOpen) renderPanel();
      }
      return false;
    }

    if (msg.type === "chatroom_dm_memory_update") {
      const p = msg.payload || {};
      if (p.roomId && p.dmCache) {
        const r = findRoomById(p.roomId);
        if (r) r.dmCache = p.dmCache;
        const inst = store.instances.get(p.roomId);
        if (inst) {
          inst.dmCache = p.dmCache;
          renderDockHeader(inst);
          if (inst.dmCachePopOpen) renderDockDmCachePopover(inst);
        }
        if (store.panelOpen) renderPanel();
      }
      return false;
    }

    if (msg.type === "chatroom_rooms_update") {
      if (msg.payload) {
        updateData({ chatrooms: msg.payload });
      }
      return false;
    }

    if (msg.type === "diary_written" || msg.type === "personas_update") {
      for (const inst of store.instances.values()) {
        if (inst.isDiary && store.openKeys.includes(inst.key)) {
          loadDockData(inst);
        }
      }
      if (msg.type === "diary_written" && msg.payload?.catId) {
        const dk = `diary:${msg.payload.catId}`;
        if (!store.openKeys.includes(dk)) {
          incrementUnread(dk);
          renderChatHeads();
        }
      }
      if (store.panelOpen) renderPanel();
      return false;
    }

    return false;
  }

  function hasOpenDock() {
    return store.openKeys.some((k) => !isDiaryKey(k));
  }

  function pasteQuoteToActiveDock(source, text) {
    const targetKey =
      (store.focusedKey && store.openKeys.includes(store.focusedKey) && !isDiaryKey(store.focusedKey)
        ? store.focusedKey
        : store.openKeys.find((k) => !isDiaryKey(k))) || "";
    if (!targetKey) return false;
    const inst = store.instances.get(targetKey);
    const ta = inst?.el?.querySelector(".cd-textarea");
    if (!ta) return false;
    const snippet = String(text || "").trim().slice(0, 260);
    const block = `> [${source}] ${snippet}\n`;
    ta.value = ta.value ? `${ta.value}\n${block}` : block;
    ta.dispatchEvent(new Event("input"));
    ta.focus();
    return true;
  }

  /* ============================================================================
   * Top-Level DOM Event Bindings
   * ============================================================================ */
  function bindUi() {
    loadSavedState();

    $id("chatDockBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePanel();
    });

    const panel = $id("chatDockPanel");
    if (panel) {
      panel.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.target.closest("#cdPanelCloseBtn")) {
          closePanel();
          return;
        }
        if (e.target.closest("#cdPanelNewGroupBtn")) {
          closePanel();
          window.ChatroomsUI?.openGroupModal?.();
          return;
        }
        if (e.target.closest("#cdPanelP2pBtn")) {
          closePanel();
          window.ChatroomsUI?.openP2pModal?.();
          return;
        }
        if (e.target.closest("#cdPanelOpenFullBtn")) {
          openFullPage("pub_lounge");
          return;
        }
        const tab = e.target.closest(".cdp-tab[data-filter]");
        if (tab) {
          store.filter = tab.dataset.filter || "all";
          renderPanel();
          return;
        }
        const fullBtn = e.target.closest("button[data-full-key]");
        if (fullBtn) {
          openFullPage(fullBtn.dataset.fullKey);
          return;
        }
        const row = e.target.closest(".cdp-item[data-key]");
        if (row) {
          openDock(row.dataset.key);
        }
      });

      $id("cdPanelSearch")?.addEventListener("input", (e) => {
        store.search = e.target.value || "";
        renderPanel();
      });
    }

    $id("chatDockHeads")?.addEventListener("click", (e) => {
      const closeBtn = e.target.closest("button[data-close-head]");
      if (closeBtn) {
        e.stopPropagation();
        closeDock(closeBtn.dataset.closeHead);
        return;
      }
      const restBtn = e.target.closest("button[data-restore-key]");
      if (restBtn) {
        e.stopPropagation();
        openDock(restBtn.dataset.restoreKey);
      }
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".cd-head-left") && !e.target.closest(".cd-head-menu")) {
        closeAllDockHeadMenus();
      }
      if (!e.target.closest(".cd-emoji-wrap")) {
        closeAllDockEmojis();
      }
      if (!store.panelOpen) return;
      const wrap = $id("chatDockTopWrap");
      const pnl = $id("chatDockPanel");
      if ((!wrap || !wrap.contains(e.target)) && (!pnl || !pnl.contains(e.target))) {
        closePanel();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (store.panelOpen) closePanel();
        closeAllDockHeadMenus();
        closeAllDockEmojis();
      }
    });

    window.addEventListener("resize", () => {
      positionCatHouseEntry();
      for (const key of store.openKeys) {
        const inst = store.instances.get(key);
        if (inst) applyDockBounds(inst);
      }
    });

    const topbarEl = document.querySelector(".topbar");
    const dockWrapEl = $id("chatDockTopWrap");
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => positionCatHouseEntry());
      if (topbarEl) ro.observe(topbarEl);
      if (dockWrapEl) ro.observe(dockWrapEl);
    }
    requestAnimationFrame(positionCatHouseEntry);
    setTimeout(positionCatHouseEntry, 250);
    updateTopButtonBadge();
  }

  window.ChatDockUI = {
    bindUi,
    updateData,
    handleSse,
    openDock,
    minimizeDock,
    closeDock,
    openFullPage,
    togglePanel,
    openPanel,
    closePanel,
    hasOpenDock,
    pasteQuoteToActiveDock,
    getState: () => ({
      openKeys: [...store.openKeys],
      minimizedKeys: [...store.minimizedKeys],
      unread: { ...store.unread },
      panelOpen: store.panelOpen,
    }),
  };
})();
