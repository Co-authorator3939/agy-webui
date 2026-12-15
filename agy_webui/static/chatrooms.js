/* AGY WebUI — Cat-House Living / Studio / Group / DM Chatrooms UI */
(function () {
  const $id = (id) => document.getElementById(id);
  const esc = (s) => (window.escapeHtml ? window.escapeHtml(s) : String(s ?? ""));
  const md = (s) => (window.renderMarkdown ? window.renderMarkdown(s) : esc(s).replace(/\n/g, "<br>"));

  const GROUP_EMOJIS = ["💬", "☕", "🛠️", "✨", "🎯", "🎨", "📚", "🌙", "🐱", "⚡"];
  const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|avi|m4v)$/i;
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

  function isVideoFile(file) {
    if (!file) return false;
    const t = String(file.type || "").toLowerCase();
    return t.startsWith("video/") || VIDEO_EXT_RE.test(String(file.name || ""));
  }

  function isVideoAttachment(att) {
    if (!att) return false;
    if (att.isVideo) return true;
    const t = String(att.mimeType || "").toLowerCase();
    return t.startsWith("video/") || VIDEO_EXT_RE.test(String(att.name || att.filename || ""));
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!n || n <= 0) return "";
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  function formatDuration(sec) {
    const s = Number(sec || 0);
    if (!Number.isFinite(s) || s <= 0) return "";
    const total = Math.round(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const r = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function getCsrfToken() {
    return document.querySelector('meta[name="agy-csrf"]')?.content || "";
  }

  const crState = {
    activeRoomId: "",
    activeRoom: null,
    roomsData: { public: [], groups: [], dms: [], p2ps: [], all: [], roster: [] },
    messages: [],
    typing: null, // { active, catId, catName, catEmoji, catColor, queue }
    pendingReply: null, // { id, author, snippet }
    pendingForwards: [], // [{ headerTag, fullQuote, preview }]
    pendingAttachments: [], // [{ id, name, filename, url, path, mimeType, size, isImage, isVideo, durationSec, width, height, textPreview }]
    p2pMode: "topic", // "topic" | "interject"
    uploadingCount: 0,
    uploadingLabel: "",
    editingGroupId: "",
    handoffDraft: null,
    handoffRooms: [],
    dmCache: null,
    dmCacheOpen: false,
    dmCacheBusy: false,
    dmCacheNotice: "",
    dmCacheNoticeTone: "info",
    dmCacheTicker: null,
  };

  function isChatroomOpen() {
    return Boolean(crState.activeRoomId && $id("chatroomView")?.classList.contains("active"));
  }

  function showChatroomContainer(show) {
    const crView = $id("chatroomView");
    const chatWrap = $id("chatViewWrap");
    const topCtrl = $id("chatTopControls");
    if (crView) crView.classList.toggle("active", Boolean(show));
    if (show) {
      if (window.state) window.state._activeChatroomId = crState.activeRoomId;
      if (chatWrap) chatWrap.style.display = "none";
      if (topCtrl) topCtrl.style.display = "none";
    } else {
      crState.activeRoomId = "";
      crState.activeRoom = null;
      crState.dmCache = null;
      closeDmCachePopover();
      stopDmCacheTicker();
      if (window.state) window.state._activeChatroomId = "";
      syncSidebarActive();
      // Only restore work chat if we are currently on the "chat" tab
      const chatTabActive = document.querySelector('.view-tab[data-view="chat"]')?.classList.contains("active");
      if (chatTabActive) {
        if (chatWrap) chatWrap.style.display = "flex";
        if (topCtrl) topCtrl.style.display = "flex";
      }
    }
  }

  function syncSidebarActive() {
    document.querySelectorAll("#sessionList .cr-side-item, #sessionList .cr-dm-chip").forEach((el) => {
      el.classList.toggle("active", Boolean(crState.activeRoomId) && el.dataset.roomId === crState.activeRoomId);
    });
    if (crState.activeRoomId) {
      document.querySelectorAll("#sessionList .sess-row.active").forEach((el) => el.classList.remove("active"));
    }
  }

  function getRoomsList() {
    return crState.roomsData?.all || [];
  }

  function findRoom(rid) {
    return getRoomsList().find((r) => r.id === rid) || null;
  }

  function buildAvaHtml(avatar, emoji, color, cls = "cr-ava") {
    const safeColor = esc(color || "#a855f7");
    const safeAva = esc(window.AgyCommon.safeUrl(avatar, true));
    const safeEm = esc(emoji || "🐱");
    return (
      `<div class="${cls}" style="--p-color:${safeColor}">` +
      (safeAva ? `<img draggable="false" src="${safeAva}" alt="" onload="this.parentElement.classList.add('has-img')" onerror="this.style.display='none'" />` : "") +
      `<span class="ava-fb">${safeEm}</span>` +
      `</div>`
    );
  }

  /* =========================================================
   * 1. Left Sidebar Section: 🏠 助手空間 (Public / Groups / DMs)
   * ========================================================= */
  function renderSidebarSection(chatroomsData, opts = {}) {
    if (chatroomsData && typeof chatroomsData === "object") {
      crState.roomsData = chatroomsData;
    }
    const data = crState.roomsData || { public: [], groups: [], dms: [], p2ps: [], all: [], roster: [] };
    const pub = data.public || [];
    const groups = data.groups || [];
    const dms = data.dms || [];
    const p2ps = data.p2ps || [];
    const q = String(opts.query || "").trim();
    if (!pub.length && !groups.length && !dms.length && !p2ps.length) return null;

    const collapsedGroups = opts.collapsedGroups;
    const secKey = "__cat_house__";
    const isCollapsed = Boolean(collapsedGroups?.has(secKey) && !q);

    const sec = document.createElement("div");
    sec.className = "sess-section cr-sidebar-sec";

    const hdr = document.createElement("div");
    hdr.className = "sess-group-hdr cr-group-hdr";
    hdr.title = "點一下收合／展開；按住拖曳可移動整個資料夾順序";
    hdr.innerHTML =
      `<span><span class="drag-grip">⠿</span> ${isCollapsed ? "▸" : "▾"} 🏠 助手空間聊天室</span>` +
      `<span class="cr-hdr-right">` +
      `<button type="button" class="cr-new-grp-btn" title="建立自訂群組">＋ 建群</button>` +
      `<span class="cnt">${pub.length + groups.length + dms.length + p2ps.length}</span>` +
      `</span>`;

    const newBtn = hdr.querySelector(".cr-new-grp-btn");
    if (newBtn) {
      newBtn.onclick = (e) => {
        e.stopPropagation();
        openGroupModal("");
      };
    }
    hdr.onclick = () => {
      if (collapsedGroups) {
        if (collapsedGroups.has(secKey)) collapsedGroups.delete(secKey);
        else collapsedGroups.add(secKey);
        opts.onToggleCollapse?.();
      }
    };
    if (opts.wireDragSection) opts.wireDragSection(sec, hdr, "sec:chatrooms");
    sec.appendChild(hdr);

    if (!isCollapsed) {
      // Public + Groups rows
      const renderRoomRow = (r) => {
        const row = document.createElement("div");
        const isAct = crState.activeRoomId === r.id;
        row.className = "sess-row cr-side-item" + (isAct ? " active" : "") + (r.busy ? " is-running" : "");
        row.dataset.roomId = r.id;

        const mainBtn = document.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "sess-main-btn";
        const kindTag = r.kind === "group" ? `${r.members?.length || 0} 貓群` : r.style === "work" ? "工作討論" : "公共客廳";
        const preview = r.typing?.active
          ? `${r.typing.catEmoji || ""} ${r.typing.catName || ""} 打字中…`
          : (r.lastMessagePreview || r.description || kindTag);
        mainBtn.innerHTML =
          `<div class="sess-title sess-title-flex" title="${esc(r.name)}">` +
          `<span class="cr-room-ico">${esc(r.emoji || "💬")}</span>` +
          `<span class="sess-title-text">${esc(r.name)}</span>` +
          `<span class="cr-kind-pill ${r.style === "work" ? "is-work" : ""}">${esc(kindTag)}</span>` +
          `<span class="sess-running-pill"${r.busy ? "" : ' style="display:none"'}>💬 回覆中</span>` +
          `</div>` +
          `<div class="sess-meta">${esc(preview)}</div>`;
        mainBtn.onclick = () => openRoom(r.id);

        row.appendChild(mainBtn);
        if (r.kind === "group") {
          if (window.V05?.attachSessRowMenu) {
            window.V05.attachSessRowMenu(row, [
              {
                icon: "⚙️",
                label: "編輯群組名稱或成員",
                onClick: () => openGroupModal(r.id),
              },
            ]);
          } else {
            const acts = document.createElement("div");
            acts.className = "sess-acts";
            const editBtn = document.createElement("button");
            editBtn.className = "sess-act-btn";
            editBtn.title = "編輯群組名稱或成員";
            editBtn.textContent = "⚙️";
            editBtn.onclick = (e) => {
              e.stopPropagation();
              openGroupModal(r.id);
            };
            acts.appendChild(editBtn);
            row.appendChild(acts);
          }
        }
        sec.appendChild(row);
      };

      for (const r of pub) renderRoomRow(r);
      for (const r of groups) renderRoomRow(r);

      // Compact 3x2 DM avatar chips so 6 sisters take minimal vertical space
      const FALLBACK_GRAD_IDS = new Set(["4a", "38f"]);
      const isDormantMember = (m) => {
        if (!m) return false;
        if (typeof m.canInvoke === "boolean") return !m.canInvoke;
        const cid = String(m.id || "").toLowerCase();
        const rItem = (crState.roomsData?.roster || []).find((x) => x.id === cid);
        if (rItem && typeof rItem.canInvoke === "boolean") return !rItem.canInvoke;
        return FALLBACK_GRAD_IDS.has(cid);
      };
      if (dms.length) {
        const dmLabel = document.createElement("div");
        dmLabel.className = "cr-dm-sublabel";
        dmLabel.textContent = "💌 成員私訊（1對1）";
        sec.appendChild(dmLabel);

        const dmGrid = document.createElement("div");
        dmGrid.className = "cr-dm-grid";
        for (const dm of dms) {
          const m0 = (dm.memberDetails || [])[0] || { id: (dm.members || [])[0] };
          const isGrad = Boolean(dm.archived) || isDormantMember(m0);
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "cr-dm-chip" + (crState.activeRoomId === dm.id ? " active" : "") + (dm.busy ? " is-busy" : "") + (isGrad ? " is-graduated" : "");
          btn.dataset.roomId = dm.id;
          btn.style.setProperty("--p-color", dm.color || "#a855f7");
          btn.title = isGrad
            ? `${dm.name} · 🌸 2026-12-01 榮譽畢業（點擊回味歷史私訊）${dm.lastMessagePreview ? "\n最新：" + dm.lastMessagePreview : ""}`
            : `${dm.name} 私訊${dm.lastMessagePreview ? "\n最新：" + dm.lastMessagePreview : ""}`;
          const shortName = dm.name.replace(/\s*(姊姊|姐姐|醬)$/g, "");
          btn.innerHTML =
            buildAvaHtml(dm.avatar, dm.emoji, dm.color, "cr-dm-ava") +
            `<span class="cr-dm-name">${esc(shortName)}${isGrad ? " 🌸" : ""}</span>` +
            `<span class="cr-dm-dot"></span>`;
          btn.onclick = () => openRoom(dm.id);
          dmGrid.appendChild(btn);
        }
        sec.appendChild(dmGrid);
      }

      // Cat-to-Cat Private DMs (dsh-dm style spectator channels)
      const p2pHdr = document.createElement("div");
      p2pHdr.className = "cr-dm-sublabel cr-p2p-subhdr";
      p2pHdr.innerHTML =
        `<span>🕵️ AI 助手互相私訊</span>` +
        `<button type="button" class="cr-new-p2p-btn" title="挑選兩位成員開啟貓對貓私訊頻道">＋ 配對</button>`;
      p2pHdr.querySelector(".cr-new-p2p-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        openP2pModal();
      });
      sec.appendChild(p2pHdr);

      if (p2ps.length) {
        for (const p of p2ps) {
          const row = document.createElement("div");
          const isAct = crState.activeRoomId === p.id;
          row.className = "sess-row cr-side-item cr-p2p-item" + (isAct ? " active" : "") + (p.busy ? " is-running" : "");
          row.dataset.roomId = p.id;
          const m0 = (p.memberDetails || [])[0] || {};
          const m1 = (p.memberDetails || [])[1] || {};
          const short0 = (m0.name || "").replace(/\s*(姊姊|姐姐|醬)$/g, "");
          const short1 = (m1.name || "").replace(/\s*(姊姊|姐姐|醬)$/g, "");
          const preview = p.typing?.active
            ? `${p.typing.catEmoji || ""} ${p.typing.catName || ""} 私訊打字中…`
            : (p.lastMessagePreview || "雙成員悄悄話頻道");

          const mainBtn = document.createElement("button");
          mainBtn.type = "button";
          mainBtn.className = "sess-main-btn";
          mainBtn.innerHTML =
            `<div class="sess-title cr-p2p-title">` +
            `<span class="cr-p2p-avas">` +
            buildAvaHtml(m0.avatar, m0.emoji, m0.color, "cr-dm-ava") +
            buildAvaHtml(m1.avatar, m1.emoji, m1.color, "cr-dm-ava is-second") +
            `</span>` +
            `<span class="cr-p2p-pair">${esc(short0)} ↔ ${esc(short1)}</span>` +
            `<span class="sess-running-pill"${p.busy ? "" : ' style="display:none"'}>💬 私聊中</span>` +
            `</div>` +
            `<div class="sess-meta">${esc(preview)}</div>`;
          mainBtn.onclick = () => openRoom(p.id);
          row.appendChild(mainBtn);
          sec.appendChild(row);
        }
      } else {
        const emptyP2p = document.createElement("div");
        emptyP2p.className = "cr-p2p-empty-hint";
        emptyP2p.textContent = "點「＋ 配對」或等成員私下咬耳朵就會出現～";
        sec.appendChild(emptyP2p);
      }
    }

    return sec;
  }

  /* =========================================================
   * 2. Open Room & Render Chatroom Main View
   * ========================================================= */
  async function openRoom(roomId, opts = {}) {
    if (!roomId) return;
    if (window.V05?.switchView) {
      window.V05.switchView("chat", { keepChatroom: true });
    }
    crState.activeRoomId = roomId;
    if (!opts.keepPending) {
      crState.pendingReply = null;
      crState.pendingForwards = [];
      crState.pendingAttachments = [];
    }
    showChatroomContainer(true);
    syncSidebarActive();

    const feed = $id("crMessages");
    if (feed) feed.innerHTML = `<div class="cr-loading">載入聊天室中…</div>`;

    try {
      const res = await window.api(`/api/chatrooms/messages?roomId=${encodeURIComponent(roomId)}&limit=100`);
      if (crState.activeRoomId !== roomId) return;
      crState.activeRoom = res.room;
      crState.dmCache = res.room?.dmCache || null;
      crState.dmCacheNotice = "";
      closeDmCachePopover();
      if (res.roster) crState.roomsData.roster = res.roster;
      crState.messages = res.messages || [];
      crState.typing = res.room?.typing || null;
      renderHeader();
      renderDmCacheBadge();
      ensureDmCacheTicker();
      renderMentionBar();
      renderMessages(true);
      renderTypingBar();
      renderDraftChips();
      const infoEl = $id("sessInfo");
      if (infoEl && res.room) {
        const members0 = res.room.memberDetails || [];
        const isArch = Boolean(
          res.room.archived
          || (res.room.kind === "dm" && members0.length && isMemberDormant(members0[0]))
          || (res.room.kind === "p2p" && members0.some((m) => isMemberDormant(m)))
        );
        infoEl.textContent = isArch
          ? `${res.room.emoji || "🌸"} ${res.room.name} · 🌸 榮譽畢業紀念相簿`
          : `${res.room.emoji || "💬"} ${res.room.name} · 助手空間純聊天室`;
      }
      setTimeout(() => $id("crInput")?.focus(), 20);
    } catch (err) {
      if (feed) feed.innerHTML = `<div class="cr-empty">載入失敗：${esc(err.message)}</div>`;
    }
  }

  function isMemberDormant(m) {
    if (!m) return false;
    if (typeof m.canInvoke === "boolean") return !m.canInvoke;
    const cid = String(m.id || "").toLowerCase();
    const rItem = (crState.roomsData?.roster || []).find((x) => x.id === cid);
    if (rItem && typeof rItem.canInvoke === "boolean") return !rItem.canInvoke;
    return cid === "4a" || cid === "38f";
  }

  function renderHeader() {
    const r = crState.activeRoom;
    if (!r) return;
    const titleEl = $id("crRoomTitle");
    const descEl = $id("crRoomDesc");
    const membersEl = $id("crMemberAvatars");
    const editBtn = $id("crEditGroupBtn");
    const nudgeBtn = $id("crNudgeBtn");
    const members = r.memberDetails || [];
    const isArchivedRoom = Boolean(
      r.archived
      || (r.kind === "dm" && members.length && isMemberDormant(members[0]))
      || (r.kind === "p2p" && members.some((m) => isMemberDormant(m)))
    );

    if (titleEl) {
      const kindBadge = isArchivedRoom
        ? `<span class="cr-hdr-badge is-graduated">🌸 榮譽畢業 · 歷史珍藏</span>`
        : r.kind === "p2p"
        ? `<span class="cr-hdr-badge is-p2p">🕵️ 貓對貓私訊 · 上帝視角</span>`
        : r.kind === "dm"
        ? `<span class="cr-hdr-badge is-dm">💌 1對1 私訊</span>`
        : r.style === "work"
        ? `<span class="cr-hdr-badge is-work">🛠️ 工作討論</span>`
        : `<span class="cr-hdr-badge">☕ 生活聊天</span>`;
      titleEl.innerHTML = `<span class="cr-hdr-emoji">${esc(r.emoji || "💬")}</span><span>${esc(r.name)}</span>${kindBadge}`;
    }
    if (descEl) {
      descEl.textContent = isArchivedRoom
        ? "已於 2026-12-01 圓滿榮譽畢業 · 所有對話紀錄永久珍藏，亦可隨時留下想念的話（設定 AI Studio API Key 可喚醒回覆）"
        : r.description || (
        r.kind === "p2p"
          ? "雙成員 1 對 1 悄悄話頻道：可點右上讓她們互聊 1 回合，或在下方丟悄悄話主題／插嘴！"
          : r.kind === "dm"
          ? "輕鬆 1 對 1 聊天（支援 Ctrl+V 貼圖或拖曳檔案）"
          : "直接說話會有 2 位成員自然接話，也能 @點名、Ctrl+V 貼圖或拖曳檔案"
      );
    }
    if (editBtn) {
      editBtn.style.display = r.kind === "group" ? "inline-flex" : "none";
    }
    if (nudgeBtn) {
      nudgeBtn.style.display = (r.kind === "dm" || isArchivedRoom) ? "none" : "inline-flex";
      nudgeBtn.textContent = r.kind === "p2p" ? "💬 讓她們聊 1 回合" : "🎲 繼續聊";
      nudgeBtn.title = r.kind === "p2p"
        ? "讓這兩位成員私下你一句我一句互聊 1 回合（共 2 則，安全可控）"
        : "請下一位成員接著聊一句（也可右鍵上方頭像指定誰接話）";
    }
    const p2pBar = $id("crP2pModeBar");
    if (p2pBar) {
      p2pBar.style.display = r.kind === "p2p" ? "flex" : "none";
      p2pBar.querySelectorAll(".cr-p2p-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.p2pMode === crState.p2pMode);
      });
    }
    const crInp = $id("crInput");
    const crSendBtn = $id("crSendBtn");
    if (crSendBtn) {
      crSendBtn.classList.toggle("is-memorial", isArchivedRoom);
      crSendBtn.textContent = isArchivedRoom ? "💌 留念存檔" : "送出";
      crSendBtn.title = isArchivedRoom
        ? "把想念的話珍藏到她的私訊相簿（不呼叫已畢業模型）"
        : "送出訊息 (Ctrl+Enter)";
    }
    if (crInp) {
      if (isArchivedRoom) {
        crInp.placeholder = `留下想對 ${r.name} 說的話（會珍藏在相簿裡；日後於設定頁填入 AI Studio Key 即可喚醒回覆）…`;
      } else if (r.kind === "p2p") {
        crInp.placeholder = crState.p2pMode === "interject"
          ? `👑 使用者直接現身插嘴進 ${r.name} 的私訊…（支援 Ctrl+V 貼圖）`
          : `🎬 丟個悄悄話主題讓 ${r.name} 私下互聊（使用者隱身吃瓜，支援貼圖）…`;
      } else {
        crInp.placeholder = r.kind === "dm"
          ? `跟 ${r.name} 說點悄悄話吧…（支援 Ctrl+V 貼圖、拖放圖片／影片 · Enter 換行 / Ctrl+Enter 送出）`
          : "在助手空間說點什麼吧…（支援 @4C @4H @4N @Strata @全員、Ctrl+V 貼圖或拖放圖片／影片）";
      }
    }
    if (membersEl) {
      membersEl.innerHTML = members
        .map((m) => {
          const dorm = isMemberDormant(m);
          const tip = dorm
            ? `${m.name}（🌸 2026-12-01 榮譽畢業 · 永久珍藏）`
            : `點擊 @${m.name}（右鍵直接請她接一句）`;
          return (
            `<button type="button" class="cr-hdr-member${dorm ? " is-graduated" : ""}" data-cid="${esc(m.id)}" title="${esc(tip)}">` +
            buildAvaHtml(m.avatar, m.emoji, m.color, "cr-hdr-ava") +
            `</button>`
          );
        })
        .join("");
      membersEl.querySelectorAll(".cr-hdr-member").forEach((btn) => {
        const cid = btn.dataset.cid;
        const m = members.find((x) => x.id === cid);
        const dorm = isMemberDormant(m);
        btn.onclick = () => {
          if (r.kind === "dm" || dorm) return;
          insertMentionToken(cid === "38f" ? "@3.8F " : `@${(m?.id || cid).toUpperCase()} `);
        };
        btn.oncontextmenu = (e) => {
          e.preventDefault();
          if (dorm) return;
          triggerNudge(cid);
        };
      });
    }
    renderDmCacheBadge();
  }

  /* =========================================================
   * 2b. 1-on-1 DM Ephemeral Hot-Cache & Rolling Memory Capsule UI
   * ========================================================= */
  function formatTtlClock(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  function formatCompactTokens(n) {
    const v = Number(n || 0);
    if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return `${Math.round(v)}`;
  }

  function stopDmCacheTicker() {
    if (crState.dmCacheTicker) {
      clearInterval(crState.dmCacheTicker);
      crState.dmCacheTicker = null;
    }
  }

  function ensureDmCacheTicker() {
    stopDmCacheTicker();
    if (!isChatroomOpen() || crState.activeRoom?.kind !== "dm") return;
    const dc = crState.dmCache;
    if (!dc || !dc.isHot || Number(dc.ttlLeftSec || 0) <= 0) return;
    crState.dmCacheTicker = setInterval(() => {
      if (!isChatroomOpen() || crState.activeRoom?.kind !== "dm") {
        stopDmCacheTicker();
        return;
      }
      const cur = crState.dmCache;
      if (!cur || !cur.isHot) {
        stopDmCacheTicker();
        return;
      }
      const next = Math.max(0, Number(cur.ttlLeftSec || 0) - 1);
      cur.ttlLeftSec = next;
      if (next <= 0) {
        cur.isHot = false;
        cur.turns = 0;
        cur.estSessionChars = 0;
        stopDmCacheTicker();
      }
      renderDmCacheBadge();
      if (crState.dmCacheOpen) renderDmCachePopover();
    }, 1000);
  }

  function closeDmCachePopover() {
    crState.dmCacheOpen = false;
    const pop = $id("crDmCachePopover");
    const btn = $id("crDmCacheBtn");
    if (pop) {
      pop.classList.remove("show");
      pop.setAttribute("aria-hidden", "true");
    }
    if (btn) btn.classList.remove("is-open");
  }

  function renderDmCacheBadge() {
    const wrap = $id("crDmCacheWrap");
    const btn = $id("crDmCacheBtn");
    const r = crState.activeRoom;
    if (!wrap || !btn) return;
    const members = r?.memberDetails || [];
    const isArchivedDm = Boolean(r && r.kind === "dm" && (r.archived || (members.length && isMemberDormant(members[0]))));
    if (!r || r.kind !== "dm" || isArchivedDm) {
      wrap.style.display = "none";
      closeDmCachePopover();
      stopDmCacheTicker();
      return;
    }
    wrap.style.display = "inline-flex";
    const dc = crState.dmCache || r.dmCache || {};
    btn.classList.remove("is-hot", "is-local", "is-off", "is-compressing");

    const capCnt = Number(dc.capsuleCoveredCount || 0);
    if (dc.compressing) {
      btn.classList.add("is-compressing");
      btn.textContent = "🧠 壓縮記憶中…";
      btn.title = "本地模型 正在免費濃縮較早私訊（0 雲端額度）";
      return;
    }
    if (dc.mode === "local_zero_quota") {
      btn.classList.add("is-local");
      btn.textContent = capCnt > 0 ? `🏠 0額度 · 膠囊 ${capCnt}則` : "🏠 0額度 · 滾動記憶";
      btn.title = "本地 GPU 私訊（0 Google 額度），點開檢視記憶膠囊與視窗檔位";
      return;
    }
    if (dc.mode === "api_direct") {
      btn.textContent = capCnt > 0 ? `✨ 直連 · 膠囊 ${capCnt}則` : "✨ 直連 · 滾動記憶";
      btn.title = "AI Studio 直連私訊，點開檢視滾動記憶膠囊與正文長度檔位";
      return;
    }
    if (dc.enabled === false) {
      btn.classList.add("is-off");
      btn.textContent = "🔄 每次新短聊";
      btn.title = "已停用短會話熱快取復用，點開可重新開啟";
      return;
    }
    if (dc.isHot && Number(dc.ttlLeftSec || 0) > 0) {
      btn.classList.add("is-hot");
      btn.textContent = `⚡ 熱快取 ${formatTtlClock(dc.ttlLeftSec)} · ${dc.turns || 1}/${dc.maxTurns || 10}輪`;
      btn.title = `正在短會話熱快取內連聊（剩 ${formatTtlClock(dc.ttlLeftSec)}，超過自動換新防冷快取扣額度）`;
      return;
    }
    btn.textContent = capCnt > 0 ? `💤 待命 · 膠囊 ${capCnt}則` : "⚡ 省額度短聊 · 待命";
    btn.title = "下次發話將自動新開輕量短會話，連聊自動吃熱快取（點擊查看詳情與檔位）";
  }

  async function refreshDmCacheDetail(roomId) {
    const rid = roomId || crState.activeRoomId;
    if (!rid || crState.activeRoom?.kind !== "dm") return;
    try {
      const res = await window.api(`/api/chatrooms/dm/memory?roomId=${encodeURIComponent(rid)}`);
      if (crState.activeRoomId !== rid) return;
      if (res && res.dmCache) {
        crState.dmCache = res.dmCache;
        if (crState.activeRoom) crState.activeRoom.dmCache = res.dmCache;
        renderDmCacheBadge();
        ensureDmCacheTicker();
        if (crState.dmCacheOpen) renderDmCachePopover();
      }
    } catch (err) {
      crState.dmCacheNotice = `載入快取狀態失敗：${err.message}`;
      crState.dmCacheNoticeTone = "warn";
      if (crState.dmCacheOpen) renderDmCachePopover();
    }
  }

  function renderDmCachePopover() {
    const pop = $id("crDmCachePopover");
    const r = crState.activeRoom;
    if (!pop || !r || r.kind !== "dm") return;
    const dc = crState.dmCache || r.dmCache || {};
    const isLocal = dc.mode === "local_zero_quota";
    const isApi = dc.mode === "api_direct";
    const usesHot = Boolean(dc.usesHotSession);
    const isHot = Boolean(dc.isHot && Number(dc.ttlLeftSec || 0) > 0);
    const ttlPct = dc.ttlSec > 0 ? Math.min(100, Math.round((Number(dc.ttlLeftSec || 0) / Number(dc.ttlSec)) * 100)) : 0;
    const turnPct = dc.maxTurns > 0 ? Math.min(100, Math.round((Number(dc.turns || 0) / Number(dc.maxTurns)) * 100)) : 0;

    let statusTitle = "";
    let statusSub = "";
    if (isLocal) {
      statusTitle = "🏠 本地 GPU 執行 · 0 額度";
      statusSub = "永遠不消耗 Google 雲端額度，搭配滾動記憶膠囊避免長聊忘事";
    } else if (isApi) {
      statusTitle = "✨ AI Studio 直連模式";
      statusSub = "使用精簡近期正文＋滾動記憶膠囊控制每次輸入長度";
    } else if (dc.enabled === false) {
      statusTitle = "🔄 已暫停熱快取復用";
      statusSub = "每次回覆都獨立開新短會話（連聊時建議開啟以吃熱快取折扣）";
    } else if (isHot) {
      statusTitle = `⚡ 熱快取連聊中 · 剩 ${formatTtlClock(dc.ttlLeftSec)}`;
      statusSub = `本短會話已聊 ${dc.turns || 1} / ${dc.maxTurns || 10} 輪，超時或滿輪自動拋棄換新`;
    } else {
      statusTitle = "💤 待機中 · 下句自動開新短聊";
      statusSub = "超過 4 分多鐘不重用舊會話，避免被過期冷快取反咬一大口額度";
    }

    const presets = Array.isArray(dc.presets) && dc.presets.length
      ? dc.presets
      : [
          { id: "ultra", label: "極省偷啃", desc: "4 分鐘連聊熱快取 · 最多 8 輪 · 近 8 則精簡正文", recentMaxMsgs: 8, recentChars: 1400 },
          { id: "balanced", label: "標準平衡", desc: "4 分 10 秒連聊熱快取 · 最多 10 輪 · 近 12 則純正文", recentMaxMsgs: 12, recentChars: 2200 },
          { id: "deep", label: "多留脈絡", desc: "4 分 30 秒連聊熱快取 · 最多 14 輪 · 近 18 則正文", recentMaxMsgs: 18, recentChars: 3600 },
        ];
    const activePreset = presets.find((p) => p.id === (dc.preset || "balanced")) || presets[1];
    const presetDescText = usesHot
      ? activePreset.desc
      : `近期保留約 ${activePreset.recentMaxMsgs || 12} 則雙方純正文（約 ${activePreset.recentChars || 2200} 字預算），超出自動收進記憶膠囊`;
    const presetsHtml = presets
      .map(
        (p) =>
          `<button type="button" class="cr-dmc-preset${p.id === activePreset.id ? " is-active" : ""}" data-dmc-preset="${esc(p.id)}" ${crState.dmCacheBusy ? "disabled" : ""}>${esc(p.label)}</button>`
      )
      .join("");

    const capCnt = Number(dc.capsuleCoveredCount || 0);
    const capText = String(dc.capsuleText || "").trim();
    const pendingCnt = Number(dc.pendingUncompressed || 0);
    const strataOk = Boolean(dc.strataAvailable);
    const rightMetricTitle = usesHot
      ? `已省 ~${formatCompactTokens(dc.estSavedTokens || 0)} 偷啃`
      : `近視窗 ${dc.recentWindowCount ?? "-"} / 共 ${dc.totalPlainMessages ?? r.messageCount ?? 0} 則`;
    const rightMetricSub = usesHot
      ? `熱快取命中 ${dc.hotHits || 0} 次 · 新開短聊 ${dc.coldBoots || 0} 次`
      : `僅傳雙方純正文，不混入思考鏈與工具雜訊`;

    const noticeHtml = crState.dmCacheNotice
      ? `<div class="cr-dmc-notice is-${esc(crState.dmCacheNoticeTone || "info")}">${esc(crState.dmCacheNotice)}</div>`
      : "";

    const barHtml = isHot
      ? `<div class="cr-dmc-bars">` +
        `<div class="cr-dmc-bar-row"><span>連聊保溫</span><div class="cr-dmc-track"><div class="cr-dmc-fill is-ttl" style="width:${ttlPct}%"></div></div><span>${formatTtlClock(dc.ttlLeftSec)}</span></div>` +
        `<div class="cr-dmc-bar-row"><span>短聊輪數</span><div class="cr-dmc-track"><div class="cr-dmc-fill is-turn" style="width:${turnPct}%"></div></div><span>${dc.turns || 1}/${dc.maxTurns || 10}</span></div>` +
        `</div>`
      : "";

    const pendingHint = pendingCnt > 0
      ? `<div class="cr-dmc-pending">✨ 有 ${pendingCnt} 則滑出視窗的較早私訊待收錄${strataOk ? "（可點下方由本地模型 免費濃縮）" : "（本機 Strata 離線中，暫維持滑動正文）"}</div>`
      : "";

    const capsuleBody = capText
      ? `<div class="cr-dmc-cap-text">${esc(capText)}</div>`
      : `<div class="cr-dmc-cap-empty">目前對話都還在近期正文視窗內；聊更長時，滑出視窗的舊對話會由本地模型 在背景免費濃縮成記憶膠囊（0 雲端額度）。</div>`;

    const hotToggleHtml = usesHot
      ? `<button type="button" class="cr-dmc-btn" data-dmc-act="toggle" ${crState.dmCacheBusy ? "disabled" : ""}>${dc.enabled === false ? "⚡ 開啟熱快取" : "⏸ 暫停熱快取"}</button>` +
        `<button type="button" class="cr-dmc-btn" data-dmc-act="retire" ${crState.dmCacheBusy || !isHot ? "disabled" : ""} title="立刻丟棄目前短會話，下一句將重新輕量開局">🔄 換新短會話</button>`
      : "";

    const clearCapBtn = capText
      ? `<button type="button" class="cr-dmc-link" data-dmc-act="clear" ${crState.dmCacheBusy ? "disabled" : ""} title="只清空壓縮膠囊，不會刪除聊天紀錄">清空膠囊</button>`
      : "";

    pop.innerHTML =
      `<div class="cr-dmc-head">` +
      `<strong>⚡ 1對1 私訊省額度短聊</strong>` +
      `<button type="button" class="cr-dmc-close" data-dmc-act="close" title="關閉">✕</button>` +
      `</div>` +
      `<div class="cr-dmc-grid">` +
      `<div class="cr-dmc-card"><div class="cr-dmc-card-t">${esc(statusTitle)}</div><div class="cr-dmc-card-s">${esc(statusSub)}</div></div>` +
      `<div class="cr-dmc-card"><div class="cr-dmc-card-t">${esc(rightMetricTitle)}</div><div class="cr-dmc-card-s">${esc(rightMetricSub)}</div></div>` +
      `</div>` +
      barHtml +
      `<div class="cr-dmc-sec">` +
      `<div class="cr-dmc-sec-head"><span>記憶長度與省額度檔位</span><span class="cr-dmc-sec-meta">${esc(activePreset.label)}</span></div>` +
      `<div class="cr-dmc-presets">${presetsHtml}</div>` +
      `<div class="cr-dmc-preset-desc">${esc(presetDescText)}</div>` +
      `</div>` +
      `<div class="cr-dmc-sec">` +
      `<div class="cr-dmc-sec-head">` +
      `<span>🧠 滾動記憶膠囊${capCnt > 0 ? ` · 已收錄 ${capCnt} 則` : ""}</span>` +
      `${clearCapBtn}` +
      `</div>` +
      pendingHint +
      capsuleBody +
      `</div>` +
      noticeHtml +
      `<div class="cr-dmc-foot">` +
      hotToggleHtml +
      `<button type="button" class="cr-dmc-btn is-primary" data-dmc-act="compress" ${crState.dmCacheBusy || dc.compressing || !strataOk ? "disabled" : ""} title="${strataOk ? "呼叫本地 GPU Strata 免費濃縮早期私訊（0 Google 額度）" : "本機 本地 GPU Strata 離線時自動停用，絕不消耗雲端額度"}">${dc.compressing ? "🧠 整理中…" : strataOk ? "🧠 整理記憶膠囊 (0額度)" : "🏠 需本地模型 在線"}</button>` +
      `</div>`;
  }

  async function toggleDmCachePopover() {
    const pop = $id("crDmCachePopover");
    const btn = $id("crDmCacheBtn");
    if (!pop || !btn || crState.activeRoom?.kind !== "dm") return;
    if (crState.dmCacheOpen) {
      closeDmCachePopover();
      return;
    }
    crState.dmCacheOpen = true;
    crState.dmCacheNotice = "";
    pop.classList.add("show");
    pop.setAttribute("aria-hidden", "false");
    btn.classList.add("is-open");
    renderDmCachePopover();
    await refreshDmCacheDetail(crState.activeRoomId);
  }

  async function handleDmCachePopoverClick(e) {
    const rid = crState.activeRoomId;
    if (!rid) return;
    const presetBtn = e.target.closest("[data-dmc-preset]");
    if (presetBtn) {
      const preset = presetBtn.dataset.dmcPreset;
      crState.dmCacheBusy = true;
      crState.dmCacheNotice = "";
      renderDmCachePopover();
      try {
        const res = await window.api("/api/chatrooms/dm/memory/config", { roomId: rid, preset });
        if (res.dmCache) {
          crState.dmCache = res.dmCache;
          if (crState.activeRoom) crState.activeRoom.dmCache = res.dmCache;
        }
        crState.dmCacheNotice = `已切換為「${res.dmCache?.presetLabel || preset}」檔位`;
        crState.dmCacheNoticeTone = "ok";
      } catch (err) {
        crState.dmCacheNotice = err.message || "切換失敗";
        crState.dmCacheNoticeTone = "warn";
      } finally {
        crState.dmCacheBusy = false;
        renderDmCacheBadge();
        ensureDmCacheTicker();
        renderDmCachePopover();
      }
      return;
    }

    const actBtn = e.target.closest("[data-dmc-act]");
    if (!actBtn) return;
    const act = actBtn.dataset.dmcAct;
    if (act === "close") {
      closeDmCachePopover();
      return;
    }
    crState.dmCacheBusy = true;
    crState.dmCacheNotice = "";
    renderDmCachePopover();
    try {
      let res = null;
      if (act === "toggle") {
        const curEnabled = crState.dmCache?.enabled !== false;
        res = await window.api("/api/chatrooms/dm/memory/config", { roomId: rid, enabled: !curEnabled });
        crState.dmCacheNotice = !curEnabled ? "已開啟 1 對 1 熱快取短會話" : "已暫停熱快取復用（改為每次新短聊）";
        crState.dmCacheNoticeTone = "ok";
      } else if (act === "retire") {
        res = await window.api("/api/chatrooms/dm/memory/retire", { roomId: rid });
        crState.dmCacheNotice = "已換新待命，下一句將開全新輕量短會話";
        crState.dmCacheNoticeTone = "ok";
      } else if (act === "compress") {
        crState.dmCacheNotice = "正在請本地模型 免費濃縮早期私訊…";
        crState.dmCacheNoticeTone = "info";
        renderDmCachePopover();
        res = await window.api("/api/chatrooms/dm/memory/compress", { roomId: rid });
        crState.dmCacheNotice = res.message || (res.ok ? "整理完成" : "暫時無法整理");
        crState.dmCacheNoticeTone = res.ok ? "ok" : "warn";
      } else if (act === "clear") {
        if (!window.confirm("確定清空此私訊的「滾動記憶膠囊」嗎？（放心，聊天室完整歷史紀錄不會被刪除）")) {
          crState.dmCacheBusy = false;
          renderDmCachePopover();
          return;
        }
        res = await window.api("/api/chatrooms/dm/memory/clear", { roomId: rid, alsoRetire: true });
        crState.dmCacheNotice = "已清空記憶膠囊並重置短會話";
        crState.dmCacheNoticeTone = "ok";
      }
      if (res && res.dmCache) {
        crState.dmCache = res.dmCache;
        if (crState.activeRoom) crState.activeRoom.dmCache = res.dmCache;
      }
    } catch (err) {
      crState.dmCacheNotice = err.message || "操作失敗";
      crState.dmCacheNoticeTone = "warn";
    } finally {
      crState.dmCacheBusy = false;
      renderDmCacheBadge();
      ensureDmCacheTicker();
      renderDmCachePopover();
    }
  }

  function renderMentionBar() {
    const bar = $id("crMentionBar");
    const r = crState.activeRoom;
    if (!bar || !r) return;
    if (r.kind === "dm" || r.kind === "p2p") {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }
    bar.style.display = "flex";
    const members = (r.memberDetails || []).filter((m) => !isMemberDormant(m));
    let html = `<span class="cr-mbar-lbl">點名：</span>`;
    html += `<button type="button" class="cr-mchip is-all" data-tok="@全員 ">@全員</button>`;
    for (const m of members) {
      const tok = m.id === "38f" ? "@3.8F " : m.id === "strata" ? "@Strata " : `@${m.id.toUpperCase()} `;
      html += `<button type="button" class="cr-mchip" style="--p-color:${esc(m.color)}" data-tok="${esc(tok)}">${esc(m.emoji)} ${esc(m.name.replace(/\s*(姊姊|姐姐|醬)$/g, ""))}</button>`;
    }
    bar.innerHTML = html;
    bar.querySelectorAll(".cr-mchip").forEach((btn) => {
      btn.onclick = () => insertMentionToken(btn.dataset.tok || "");
    });
  }

  function insertMentionToken(tok) {
    const inp = $id("crInput");
    if (!inp || !tok) return;
    const start = inp.selectionStart ?? inp.value.length;
    const end = inp.selectionEnd ?? inp.value.length;
    const before = inp.value.slice(0, start);
    const after = inp.value.slice(end);
    const pad = before && !/\s$/.test(before) ? " " : "";
    inp.value = before + pad + tok + after;
    const pos = before.length + pad.length + tok.length;
    inp.focus();
    inp.setSelectionRange(pos, pos);
  }

  function formatInlineForwardBlocks(rawText) {
    const src = String(rawText || "");
    const re = /\[↪ 轉發自 ([^\n\]]+)\]\n([\s\S]*?)\n\[\/↪\]/g;
    const forwards = [];
    const stripped = src.replace(re, (_m, header, body) => {
      const cleanBody = String(body || "")
        .split("\n")
        .map((ln) => ln.replace(/^>\s?/, ""))
        .join("\n")
        .trim();
      forwards.push({ header: String(header || "").trim(), body: cleanBody });
      return "";
    }).trim();
    return { forwards, body: stripped };
  }

  function openLightboxUrl(url) {
    const lb = $id("lightbox");
    const img = $id("lightboxImg");
    const safe = window.AgyCommon.safeUrl(url, true);
    if (lb && img && safe) {
      img.src = safe;
      lb.classList.add("show");
    }
  }

  function buildAttachmentsHtml(atts) {
    if (!Array.isArray(atts) || !atts.length) return "";
    const imgs = atts.filter((a) => a && a.isImage && !isVideoAttachment(a) && a.url);
    const videos = atts.filter((a) => a && isVideoAttachment(a) && a.url);
    const files = atts.filter((a) => a && !a.isImage && !isVideoAttachment(a));
    let html = "";
    if (imgs.length) {
      html += `<div class="cr-att-img-grid">`;
      for (const im of imgs) {
        const imUrl = window.AgyCommon.safeUrl(im.url, true);
        if (!imUrl) continue;
        html +=
          `<button type="button" class="cr-att-thumb" data-img-url="${esc(imUrl)}" title="點擊放大檢視 ${esc(im.name || "圖片")}">` +
          `<img src="${esc(imUrl)}" alt="${esc(im.name || "圖片")}" loading="lazy" />` +
          `</button>`;
      }
      html += `</div>`;
    }
    if (videos.length) {
      html += `<div class="cr-att-video-grid">`;
      for (const v of videos) {
        const vUrl = window.AgyCommon.safeUrl(v.url, true);
        if (!vUrl) continue;
        const metaParts = [];
        const dur = formatDuration(v.durationSec);
        if (dur) metaParts.push(dur);
        const sz = formatBytes(v.size);
        if (sz) metaParts.push(sz);
        if (v.hasSubtitles) metaParts.push("軟字幕");
        const metaText = metaParts.join(" · ");
        html +=
          `<div class="cr-att-video-card" data-video-url="${esc(vUrl)}">` +
          `<div class="cr-att-video-stage">` +
          `<video class="cr-att-video-player" controls preload="metadata" playsinline src="${esc(vUrl)}"></video>` +
          `<div class="cr-att-video-fallback" style="display:none">` +
          `<span class="cr-att-vf-ico">🎞️</span>` +
          `<div class="cr-att-vf-txt">` +
          `<strong>瀏覽器暫時無法直接播放此影片格式</strong>` +
          `<span>AI 助手已順利收到影片，仍會自動看畫面並聽內容（可點右下「開啟 ↗」下載觀看）</span>` +
          `</div>` +
          `</div>` +
          `</div>` +
          `<div class="cr-att-video-foot">` +
          `<span class="cr-att-video-name" title="${esc(v.name || "影片")}">🎬 ${esc(v.name || "影片")}</span>` +
          `<span class="cr-att-video-meta">${esc(metaText)}</span>` +
          `<a class="cr-att-video-open" href="${esc(vUrl)}" target="_blank" rel="noopener noreferrer" title="在新分頁開啟或下載原片">開啟 ↗</a>` +
          `</div>` +
          `</div>`;
      }
      html += `</div>`;
    }
    if (files.length) {
      html += `<div class="cr-att-file-row">`;
      for (const f of files) {
        const sz = formatBytes(f.size);
        const suffix = sz ? ` (${sz})` : "";
        const fUrl = window.AgyCommon.safeUrl(f.url, true) || "#";
        html += `<a class="cr-att-file-pill" href="${esc(fUrl)}" target="_blank" rel="noopener noreferrer">📄 ${esc(f.name || "附件")}${esc(suffix)}</a>`;
      }
      html += `</div>`;
    }
    return html;
  }

  function bindAttachmentMediaEvents(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll(".cr-att-thumb").forEach((btn) => {
      btn.onclick = () => openLightboxUrl(btn.dataset.imgUrl);
    });
    rootEl.querySelectorAll(".cr-att-video-card").forEach((card) => {
      const vid = card.querySelector("video.cr-att-video-player");
      const fb = card.querySelector(".cr-att-video-fallback");
      const metaEl = card.querySelector(".cr-att-video-meta");
      if (!vid) return;
      vid.addEventListener("loadedmetadata", () => {
        if (metaEl && !/^\d+:\d{2}/.test(metaEl.textContent || "") && Number.isFinite(vid.duration) && vid.duration > 0) {
          const dur = formatDuration(vid.duration);
          if (dur) metaEl.textContent = metaEl.textContent ? `${dur} · ${metaEl.textContent}` : dur;
        }
      });
      vid.addEventListener("error", () => {
        vid.style.display = "none";
        if (fb) fb.style.display = "flex";
      });
    });
  }

  function buildMessageEl(m) {
    // Centered system / P2P topic banner
    if (m.senderType === "system") {
      const sysWrap = document.createElement("div");
      sysWrap.className = "cr-sys-banner";
      sysWrap.dataset.msgId = m.id || "";
      const attsHtml = buildAttachmentsHtml(m.attachments);
      sysWrap.innerHTML =
        `<div class="cr-sys-pill">` +
        `<div class="cr-sys-head">${esc(m.senderEmoji || "🎬")} <strong>${esc(m.senderName || "系統")}</strong> · ${esc(m.timeStr || "")}</div>` +
        `${m.text ? `<div class="cr-sys-body">${md(m.text)}</div>` : ""}` +
        `${attsHtml}` +
        `</div>`;
      bindAttachmentMediaEvents(sysWrap);
      return sysWrap;
    }

    const isMaster = m.senderType === "master";
    const isP2pRoom = crState.activeRoom?.kind === "p2p";
    const isSecondP2pCat = isP2pRoom && !isMaster && crState.activeRoom?.members?.[1] === m.senderId;
    const wrap = document.createElement("div");
    wrap.className = "cr-msg " + (isMaster ? "is-master" : "is-cat") + (isSecondP2pCat ? " is-p2p-right" : "");
    wrap.dataset.msgId = m.id || "";
    if (!isMaster) wrap.style.setProperty("--p-color", m.senderColor || "#a855f7");

    const parsed = formatInlineForwardBlocks(m.text || "");
    const replyHtml = m.replyTo?.snippet
      ? `<div class="cr-reply-quote">↩ 回覆 <strong>${esc(m.replyTo.author || "")}</strong>：${esc(m.replyTo.snippet)}</div>`
      : "";

    const fwdCardsHtml = parsed.forwards
      .map((f) => {
        const snip = f.body.replace(/\s+/g, " ").trim();
        const short = snip.length > 120 ? snip.slice(0, 120) + "…" : snip;
        return (
          `<div class="cr-fwd-card" title="點擊展開／收合轉發全文">` +
          `<div class="cr-fwd-head">↪ 轉發自 <strong>${esc(f.header)}</strong></div>` +
          `<div class="cr-fwd-snip">${esc(short)}</div>` +
          `<div class="cr-fwd-full">${esc(f.body)}</div>` +
          `</div>`
        );
      })
      .join("");

    const attsHtml = buildAttachmentsHtml(m.attachments);
    const bodyHtml = parsed.body ? `<div class="cr-bubble-body">${md(parsed.body)}</div>` : "";
    const dmOriginBadge = m.dmMeta?.originRoomName
      ? `<span class="cr-dm-origin-tag" title="由其他房間發起的跨房私訊">${m.dmMeta.quiet ? "📝 靜默備忘" : "💌 跨房私訊"} · 來自 ${esc(m.dmMeta.originRoomName)}</span>`
      : m.dmMeta?.quiet
      ? `<span class="cr-dm-origin-tag">📝 靜默備忘（0 額度）</span>`
      : "";

    const dmDispatchHtml = Array.isArray(m.dmDispatches) && m.dmDispatches.length
      ? `<div class="cr-dm-dispatch-list">` +
        m.dmDispatches
          .map(
            (d) =>
              `<button type="button" class="cr-dm-dispatch-pill" data-p2p-room="${esc(d.roomId)}" title="點擊用上帝視角偷看她們的私訊：${esc(d.preview || "")}">` +
              `${d.quiet ? "📝 靜默留紙條給" : "💌 偷偷私訊了"} <strong>${esc(d.toEmoji || "")} ${esc(d.toName || d.toId)}</strong>` +
              `<span class="cr-dm-peek">偷看 →</span>` +
              `</button>`
          )
          .join("") +
        `</div>`
      : "";

    const timeStr = m.timeStr || String(m.createdAt || "").slice(11, 16);
    const metaExtra = !isMaster && m.elapsedMs ? ` · ${(m.elapsedMs / 1000).toFixed(1)}s` : "";
    const dmCacheTag = !isMaster && m.dmCacheMode === "hot"
      ? `<span class="cr-cache-tag is-hot" title="本則回覆命中 1 對 1 熱快取短會話，省下冷啟動偷啃">⚡熱快取</span>`
      : !isMaster && m.dmCacheMode === "fresh"
      ? `<span class="cr-cache-tag" title="本輪新開輕量短會話（僅帶精簡純正文＋記憶膠囊）">🌱新短聊</span>`
      : "";

    const avaHtml = isMaster
      ? `<div class="cr-ava is-master-ava"><span>👑</span></div>`
      : buildAvaHtml(m.senderAvatar, m.senderEmoji, m.senderColor, "cr-ava");

    wrap.innerHTML =
      avaHtml +
      `<div class="cr-msg-col">` +
      `<div class="cr-msg-head">` +
      `<span class="cr-sender">${isMaster ? "使用者" : esc((m.senderEmoji ? m.senderEmoji + " " : "") + (m.senderName || m.senderId))}</span>` +
      `${dmOriginBadge}` +
      `<span class="cr-time">${esc(timeStr + metaExtra)}</span>` +
      `${dmCacheTag}` +
      `<span class="cr-msg-acts">` +
      `<button type="button" class="cr-act-btn" data-act="reply" title="回覆這則訊息">↩ 回覆</button>` +
      `<button type="button" class="cr-act-btn" data-act="forward" title="轉發到工作對話或其他群組">↪ 轉發</button>` +
      `<button type="button" class="cr-act-btn" data-act="copy" title="複製純正文">複製</button>` +
      `</span>` +
      `</div>` +
      `<div class="cr-bubble">${replyHtml}${fwdCardsHtml}${attsHtml}${bodyHtml}${dmDispatchHtml}</div>` +
      `</div>`;

    wrap.querySelectorAll(".cr-fwd-card").forEach((c) => {
      c.onclick = () => c.classList.toggle("is-expanded");
    });
    bindAttachmentMediaEvents(wrap);
    wrap.querySelectorAll(".cr-dm-dispatch-pill").forEach((btn) => {
      btn.onclick = () => {
        const rid = btn.dataset.p2pRoom;
        if (rid) openRoom(rid);
      };
    });

    wrap.querySelector('[data-act="reply"]')?.addEventListener("click", () => {
      const author = isMaster ? "使用者" : (m.senderName || m.senderId);
      const cleanSnip = (parsed.body || m.text || "").replace(/\s+/g, " ").trim().slice(0, 100);
      crState.pendingReply = { id: m.id, author, snippet: cleanSnip };
      renderDraftChips();
      $id("crInput")?.focus();
    });

    wrap.querySelector('[data-act="forward"]')?.addEventListener("click", () => {
      const author = isMaster ? "使用者" : `${m.senderEmoji || ""} ${m.senderName || m.senderId}`.trim();
      const r = crState.activeRoom;
      const roomLabel = r ? `${r.emoji || ""} ${r.name}`.trim() : "助手空間";
      const headerParts = [roomLabel, author];
      if (timeStr) headerParts.push(timeStr);
      const pureText = (parsed.body || m.text || "").trim();
      if (window.openForwardModalWithPayload) {
        window.openForwardModalWithPayload({
          sourceSessionId: crState.activeRoomId,
          sourceRoomTitle: roomLabel,
          role: isMaster ? "user" : "ai",
          author,
          time: timeStr,
          headerTag: headerParts.join(" · "),
          fullQuote: pureText.slice(0, 4000),
          preview: pureText.replace(/\s+/g, " ").trim(),
          isSelection: false,
        });
      }
    });

    wrap.querySelector('[data-act="copy"]')?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      navigator.clipboard.writeText((parsed.body || m.text || "").trim());
      btn.textContent = "已複製";
      setTimeout(() => { btn.textContent = "複製"; }, 1100);
    });

    return wrap;
  }

  function renderMessages(scrollBottom = false) {
    const feed = $id("crMessages");
    if (!feed) return;
    if (!crState.messages.length) {
      const r = crState.activeRoom;
      const tip = r?.kind === "p2p"
        ? `這裡是 <strong>${esc(r.name)}</strong> 的 1 對 1 悄悄話私訊房！在下方丟個悄悄話主題，或點右上「💬 讓她們聊 1 回合」就能上帝視角看她們互聊喔～`
        : r?.kind === "dm"
        ? `這裡是妳和 ${esc(r.name)} 的專屬私訊空間，支援 Ctrl+V 貼圖與拖放檔案，想聊什麼都可以直接敲她喔！`
        : `直接打字或貼截圖就會有 <strong>2 位成員</strong> 自然出來一搭一唱回妳；也可以用下方 <code>@點名</code> 找特定成員！`;
      let icoHtml = `<div class="cr-ew-ico">${esc(r?.emoji || "☕")}</div>`;
      if (r?.kind === "p2p" && (r.memberDetails || []).length >= 2) {
        const m0 = r.memberDetails[0];
        const m1 = r.memberDetails[1];
        icoHtml =
          `<div class="cr-ew-p2p-pair">` +
          buildAvaHtml(m0.avatar, m0.emoji, m0.color, "cr-ew-ava") +
          `<span class="cr-ew-heart">💌</span>` +
          buildAvaHtml(m1.avatar, m1.emoji, m1.color, "cr-ew-ava") +
          `</div>`;
      } else if (r?.kind === "dm" && r.avatar) {
        icoHtml = buildAvaHtml(r.avatar, r.emoji, r.color, "cr-ew-ava");
      }
      feed.innerHTML =
        `<div class="cr-empty-welcome">` +
        icoHtml +
        `<div class="cr-ew-title">${esc(r?.name || "助手空間聊天室")}</div>` +
        `<div class="cr-ew-sub">${tip}</div>` +
        `</div>`;
      return;
    }
    feed.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const m of crState.messages) frag.appendChild(buildMessageEl(m));
    feed.appendChild(frag);
    if (scrollBottom) feed.scrollTop = feed.scrollHeight;
  }

  function appendMessageLive(m) {
    const feed = $id("crMessages");
    if (!feed) return;
    if (crState.messages.some((x) => x.id === m.id)) return;
    if (crState.messages.length === 0) feed.innerHTML = "";
    crState.messages.push(m);
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
    feed.appendChild(buildMessageEl(m));
    if (nearBottom || m.senderType === "master") {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function renderTypingBar() {
    const bar = $id("crTypingBar");
    const txt = $id("crTypingText");
    if (!bar || !txt) return;
    const t = crState.typing;
    if (t && t.active) {
      const qNames = (t.queue || []).slice(1).map((cid) => {
        const c = (crState.roomsData?.roster || []).find((x) => x.id === cid);
        return c ? c.name : cid.toUpperCase();
      });
      const nextHint = qNames.length ? `（下一位：${qNames.join(" → ")}）` : "";
      txt.innerHTML =
        `<span class="cr-typing-dot" style="background:${esc(t.catColor || "#a855f7")}"></span>` +
        `<strong>${esc(t.catEmoji || "")} ${esc(t.catName || "")}</strong> 正在輸入中…` +
        `<span class="cr-typing-next">${esc(nextHint)}</span>`;
      bar.classList.add("show");
    } else {
      bar.classList.remove("show");
    }
  }

  function renderDraftChips() {
    const box = $id("crDraftChips");
    if (!box) return;
    const items = [];
    if (crState.pendingReply) {
      items.push(
        `<div class="cr-draft-chip">` +
        `<span>↩ 回覆 <strong>${esc(crState.pendingReply.author)}</strong>：${esc(crState.pendingReply.snippet.slice(0, 56))}</span>` +
        `<button type="button" data-clear-reply="1" title="取消回覆">✕</button>` +
        `</div>`
      );
    }
    crState.pendingForwards.forEach((f, idx) => {
      items.push(
        `<div class="cr-draft-chip is-fwd">` +
        `<span>↪ 轉發自 <strong>${esc(f.headerTag)}</strong>：${esc((f.preview || "").slice(0, 56))}</span>` +
        `<button type="button" data-clear-fwd="${idx}" title="移除轉發">✕</button>` +
        `</div>`
      );
    });
    crState.pendingAttachments.forEach((att, idx) => {
      if (isVideoAttachment(att) && att.url) {
        const metaParts = ["影片"];
        const dur = formatDuration(att.durationSec);
        if (dur) metaParts.push(dur);
        const sz = formatBytes(att.size);
        if (sz) metaParts.push(sz);
        items.push(
          `<div class="cr-draft-chip is-att-video" data-draft-vid-idx="${idx}" title="待發送影片：送出後AI 助手會自動看畫面並聽內容">` +
          `<div class="cr-draft-vthumb-wrap">` +
          `<video class="cr-draft-vthumb" muted playsinline preload="metadata" src="${esc(att.url)}#t=0.1"></video>` +
          `<span class="cr-draft-vbadge">🎬</span>` +
          `</div>` +
          `<div class="cr-draft-vmeta">` +
          `<span class="cr-draft-att-name" title="${esc(att.name)}">${esc(att.name)}</span>` +
          `<span class="cr-draft-vsub">${esc(metaParts.join(" · "))}</span>` +
          `</div>` +
          `<button type="button" data-clear-att="${idx}" title="移除影片">✕</button>` +
          `</div>`
        );
      } else if (att.isImage && att.url) {
        const sz = formatBytes(att.size);
        const imgSub = sz ? `圖片 · ${sz}` : "圖片";
        items.push(
          `<div class="cr-draft-chip is-att-img" title="待發送圖片">` +
          `<img src="${esc(att.url)}" alt="${esc(att.name)}" class="cr-draft-thumb" />` +
          `<div class="cr-draft-vmeta">` +
          `<span class="cr-draft-att-name" title="${esc(att.name)}">${esc(att.name)}</span>` +
          `<span class="cr-draft-isub">${esc(imgSub)}</span>` +
          `</div>` +
          `<button type="button" data-clear-att="${idx}" title="移除圖片">✕</button>` +
          `</div>`
        );
      } else {
        const sz = formatBytes(att.size);
        const suffix = sz ? ` (${sz})` : "";
        items.push(
          `<div class="cr-draft-chip is-att-file" title="待發送檔案">` +
          `<span>📄 <strong>${esc(att.name)}</strong>${esc(suffix)}</span>` +
          `<button type="button" data-clear-att="${idx}" title="移除附件">✕</button>` +
          `</div>`
        );
      }
    });
    if (crState.uploadingCount > 0) {
      const lbl = crState.uploadingLabel
        ? `⏳ 正在上傳 ${esc(crState.uploadingLabel)}…`
        : `⏳ 正在上傳附件 (${crState.uploadingCount})…`;
      items.push(`<div class="cr-draft-chip is-uploading">${lbl}</div>`);
    }
    if (!items.length) {
      box.style.display = "none";
      box.innerHTML = "";
      return;
    }
    box.style.display = "flex";
    box.innerHTML = items.join("");
    box.querySelectorAll(".cr-draft-chip.is-att-video").forEach((chip) => {
      const idx = Number(chip.dataset.draftVidIdx);
      const vid = chip.querySelector("video.cr-draft-vthumb");
      const sub = chip.querySelector(".cr-draft-vsub");
      if (!vid) return;
      vid.addEventListener("loadedmetadata", () => {
        const att = crState.pendingAttachments[idx];
        if (att && !att.durationSec && Number.isFinite(vid.duration) && vid.duration > 0) {
          att.durationSec = Math.round(vid.duration * 10) / 10;
          if (sub && !/^\d+:\d{2}/.test(sub.textContent || "")) {
            const dur = formatDuration(att.durationSec);
            if (dur) sub.textContent = `${dur} · ${sub.textContent}`;
          }
        }
      });
      vid.addEventListener("error", () => {
        vid.style.display = "none";
      });
    });
    box.querySelector("[data-clear-reply]")?.addEventListener("click", () => {
      crState.pendingReply = null;
      renderDraftChips();
    });
    box.querySelectorAll("[data-clear-fwd]").forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.clearFwd);
        crState.pendingForwards.splice(idx, 1);
        renderDraftChips();
      };
    });
    box.querySelectorAll("[data-clear-att]").forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.clearAtt);
        crState.pendingAttachments.splice(idx, 1);
        renderDraftChips();
      };
    });
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error("讀取檔案失敗"));
      reader.readAsDataURL(file);
    });
  }

  async function uploadSingleChatroomFile(file, roomId) {
    const fname =
      file.name ||
      (file.type?.startsWith("image/")
        ? `pasted_${Date.now()}.png`
        : file.type?.startsWith("video/")
        ? `video_${Date.now()}.mp4`
        : `file_${Date.now()}.bin`);
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Room-Id": encodeURIComponent(roomId),
      "X-File-Name": encodeURIComponent(fname),
      "X-File-Mime": encodeURIComponent(file.type || "application/octet-stream"),
    };
    const csrf = getCsrfToken();
    if (csrf) headers["X-AGY-Token"] = csrf;
    const rawRes = await fetch("/api/chatrooms/upload_raw", { method: "POST", headers, body: file });
    if (rawRes.status === 404) {
      // Graceful fallback if running server hasn't restarted yet
      if (file.size > MAX_FILE_BYTES) {
        throw new Error("超過 15MB 的影片串流上傳需要重啟 WebUI 才能啟用（或先直接貼本機影片路徑讓AI 助手看片喔！）");
      }
      const b64 = await fileToBase64(file);
      return window.api("/api/chatrooms/upload", {
        roomId,
        name: fname,
        mimeType: file.type || "",
        dataBase64: b64,
      });
    }
    const data = await rawRes.json();
    if (!rawRes.ok || data.ok === false) throw new Error(data.error || `HTTP ${rawRes.status}`);
    return data;
  }

  async function uploadChatroomFiles(fileList) {
    if (!crState.activeRoomId) return;
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    for (const file of files) {
      if (crState.pendingAttachments.length >= 6) {
        alert("單則訊息最多附加 6 個檔案／圖片／影片喔！");
        break;
      }
      const vid = isVideoFile(file);
      const limit = vid ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
      if (file.size > limit) {
        const limMb = Math.round(limit / (1024 * 1024));
        alert(`「${file.name}」超過 ${limMb}MB 上限（目前 ${formatBytes(file.size)}）！`);
        continue;
      }
      crState.uploadingCount += 1;
      crState.uploadingLabel = file.name || (vid ? "影片" : "附件");
      renderDraftChips();
      try {
        const res = await uploadSingleChatroomFile(file, crState.activeRoomId);
        if (res?.attachment) {
          crState.pendingAttachments.push(res.attachment);
        }
      } catch (err) {
        window.log?.("[chatroom upload] " + err.message);
        alert("上傳附件失敗：" + err.message);
      } finally {
        crState.uploadingCount = Math.max(0, crState.uploadingCount - 1);
        if (crState.uploadingCount === 0) crState.uploadingLabel = "";
        renderDraftChips();
      }
    }
  }

  async function sendCurrentMessage() {
    const inp = $id("crInput");
    if (!inp || !crState.activeRoomId) return;
    let body = inp.value.trim();
    if (!body && !crState.pendingForwards.length && !crState.pendingAttachments.length) return;

    if (crState.pendingForwards.length) {
      const fwdBlocks = crState.pendingForwards.map((f) => {
        const quoted = String(f.fullQuote || "")
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((ln) => `> ${ln}`)
          .join("\n");
        return `[↪ 轉發自 ${f.headerTag}]\n${quoted}\n[/↪]`;
      });
      body = body ? `${fwdBlocks.join("\n\n")}\n\n${body}` : fwdBlocks.join("\n\n");
    }

    const replyTo = crState.pendingReply ? { ...crState.pendingReply } : null;
    const attachments = crState.pendingAttachments.slice();
    const p2pMode = crState.activeRoom?.kind === "p2p" ? crState.p2pMode : "topic";
    inp.value = "";
    crState.pendingReply = null;
    crState.pendingForwards = [];
    crState.pendingAttachments = [];
    renderDraftChips();

    try {
      const res = await window.api("/api/chatrooms/send", {
        roomId: crState.activeRoomId,
        text: body,
        replyTo,
        attachments,
        p2pMode,
      });
      if (res?.message) appendMessageLive(res.message);
    } catch (err) {
      window.log?.("[chatroom] " + err.message);
      alert("送出失敗：" + err.message);
    }
  }

  async function triggerNudge(catId = "") {
    if (!crState.activeRoomId) return;
    try {
      await window.api("/api/chatrooms/nudge", {
        roomId: crState.activeRoomId,
        catId: catId || "",
      });
    } catch (err) {
      window.log?.("[chatroom nudge] " + err.message);
    }
  }

  async function cancelCurrentRoom() {
    if (!crState.activeRoomId) return;
    try {
      await window.api("/api/chatrooms/cancel", { roomId: crState.activeRoomId });
    } catch (err) {
      window.log?.("[chatroom cancel] " + err.message);
    }
  }

  /* =========================================================
   * 3. Create / Edit Custom Group Modal
   * ========================================================= */
  function openGroupModal(roomId = "") {
    const modal = $id("chatroomGroupModal");
    if (!modal) return;
    crState.editingGroupId = roomId || "";
    const existing = roomId ? findRoom(roomId) : null;
    const roster = crState.roomsData?.roster || [];

    $id("crGrpModalTitle").textContent = existing ? "⚙️ 編輯自訂群組" : "👥 建立助手空間新群組";
    $id("crGrpName").value = existing ? existing.name : "";
    $id("crGrpEmoji").value = existing ? (existing.emoji || "💬") : "💬";
    $id("crGrpStyle").value = existing ? (existing.style || "life") : "life";
    $id("crGrpDesc").value = existing ? (existing.description || "") : "";
    $id("crGrpDeleteBtn").style.display = existing ? "inline-flex" : "none";

    // Emoji quick palette
    const pal = $id("crGrpEmojiPalette");
    if (pal) {
      pal.innerHTML = GROUP_EMOJIS.map((em) => `<button type="button" class="cr-em-pick" data-em="${esc(em)}">${esc(em)}</button>`).join("");
      pal.querySelectorAll(".cr-em-pick").forEach((b) => {
        b.onclick = () => { $id("crGrpEmoji").value = b.dataset.em; };
      });
    }

    // Member checkboxes
    const selectedSet = new Set(existing ? existing.members : ["4h", "4n", "strata"]);
    const mBox = $id("crGrpMembers");
    if (mBox) {
      mBox.innerHTML = roster
        .map((c) => {
          const checked = selectedSet.has(c.id) ? "checked" : "";
          return (
            `<label class="cr-mem-opt" style="--p-color:${esc(c.color)}">` +
            `<input type="checkbox" value="${esc(c.id)}" ${checked} />` +
            buildAvaHtml(c.avatar, c.emoji, c.color, "cr-dm-ava") +
            `<span>${esc(c.emoji)} ${esc(c.name)}</span>` +
            `</label>`
          );
        })
        .join("");
    }
    modal.classList.add("show");
    setTimeout(() => $id("crGrpName")?.focus(), 30);
  }

  function closeGroupModal() {
    $id("chatroomGroupModal")?.classList.remove("show");
    crState.editingGroupId = "";
  }

  async function saveGroupModal() {
    const name = ($id("crGrpName")?.value || "").trim();
    const emoji = ($id("crGrpEmoji")?.value || "💬").trim();
    const style = $id("crGrpStyle")?.value || "life";
    const description = ($id("crGrpDesc")?.value || "").trim();
    const members = [...document.querySelectorAll("#crGrpMembers input:checked")].map((el) => el.value);
    if (!name) {
      alert("請輸入群組名稱喔！");
      return;
    }
    if (members.length < 2) {
      alert("群組至少要勾選 2 位成員喔！");
      return;
    }
    try {
      let res;
      if (crState.editingGroupId) {
        res = await window.api("/api/chatrooms/update", {
          roomId: crState.editingGroupId,
          name,
          emoji,
          style,
          description,
          members,
        });
      } else {
        res = await window.api("/api/chatrooms/create", { name, emoji, style, description, members });
      }
      closeGroupModal();
      await window.V05?.loadSessionsTree?.();
      if (res?.room?.id) openRoom(res.room.id);
    } catch (err) {
      alert("儲存群組失敗：" + err.message);
    }
  }

  async function deleteEditingGroup() {
    const rid = crState.editingGroupId;
    if (!rid) return;
    const r = findRoom(rid);
    if (!confirm(`確定要刪除群組「${r?.name || rid}」與其聊天紀錄嗎？`)) return;
    try {
      await window.api("/api/chatrooms/delete", { roomId: rid });
      closeGroupModal();
      if (crState.activeRoomId === rid) {
        openRoom("pub_lounge");
      }
      await window.V05?.loadSessionsTree?.();
    } catch (err) {
      alert("刪除失敗：" + err.message);
    }
  }

  /* =========================================================
   * 3B. Open Cat-to-Cat P2P DM Modal (dsh-dm Spectator Picker)
   * ========================================================= */
  function openP2pModal() {
    const modal = $id("chatroomP2pModal");
    if (!modal) return;
    const roster = crState.roomsData?.roster || [];
    const selA = $id("crP2pCatA");
    const selB = $id("crP2pCatB");
    if (selA && selB && roster.length) {
      const optsHtml = roster
        .map((c) => `<option value="${esc(c.id)}">${esc(c.emoji)} ${esc(c.name)}</option>`)
        .join("");
      selA.innerHTML = optsHtml;
      selB.innerHTML = optsHtml;
      selA.value = roster.some((c) => c.id === "4h") ? "4h" : roster[0].id;
      selB.value = roster.some((c) => c.id === "4n") ? "4n" : (roster[1]?.id || roster[0].id);
    }
    modal.classList.add("show");
  }

  function closeP2pModal() {
    $id("chatroomP2pModal")?.classList.remove("show");
  }

  async function openP2pPair(catA, catB) {
    if (!catA || !catB || catA === catB) {
      alert("請選擇兩位不同的成員配對喔！");
      return;
    }
    try {
      const res = await window.api("/api/chatrooms/dm/open", { catA, catB });
      closeP2pModal();
      await window.V05?.loadSessionsTree?.();
      if (res?.room?.id) openRoom(res.room.id);
    } catch (err) {
      alert("開啟貓對貓私訊失敗：" + err.message);
    }
  }

  /* =========================================================
   * 4. One-Click Clean Plain-Text Handoff to Work Session
   * ========================================================= */
  async function loadHandoffPreview(count) {
    const pv = $id("crHandoffPreview");
    if (!pv || !crState.activeRoomId) return;
    pv.textContent = "打包純正文中…";
    try {
      const res = await window.api("/api/chatrooms/handoff", {
        roomId: crState.activeRoomId,
        count: Number(count || 8),
      });
      crState.handoffDraft = res;
      pv.textContent = res.fullQuote || "";
    } catch (err) {
      crState.handoffDraft = null;
      pv.textContent = "無法打包：" + err.message;
    }
  }

  function renderHandoffTargets(filter = "") {
    const box = $id("crHandoffTargetList");
    if (!box) return;
    const q = String(filter || "").trim().toLowerCase();
    const list = crState.handoffRooms.filter((r) => !q || (r.title || "").toLowerCase().includes(q) || (r.meta || "").toLowerCase().includes(q));
    if (!list.length) {
      box.innerHTML = `<div class="fwd-empty">找不到符合的工作對話</div>`;
      return;
    }
    box.innerHTML = list
      .slice(0, 30)
      .map(
        (r) =>
          `<button type="button" class="fwd-room-item" data-sid="${esc(r.sessionId)}">` +
          `<div class="fwd-room-main">` +
          `<div class="fwd-room-title">${esc(r.title)}</div>` +
          `${r.meta ? `<div class="fwd-room-meta">${esc(r.meta)}</div>` : ""}` +
          `</div><span class="fwd-room-go">切過去嵌入 →</span>` +
          `</button>`
      )
      .join("");
  }

  async function openHandoffModal() {
    const modal = $id("chatroomHandoffModal");
    if (!modal || !crState.activeRoomId) return;
    if (!crState.messages.length) {
      alert("這個聊天室目前還沒有討論內容可以帶去開工喔！");
      return;
    }
    modal.classList.add("show");
    const cntSel = $id("crHandoffCount");
    const count = Number(cntSel?.value || 8);
    if ($id("crHandoffSearch")) $id("crHandoffSearch").value = "";
    loadHandoffPreview(count);

    try {
      const cwd = ($id("cwdInput")?.value || "").trim();
      const data = await window.api(`/api/sessions/tree?cwd=${encodeURIComponent(cwd)}&archived=0`);
      const rooms = [];
      const seen = new Set();
      const push = (sid, title, meta) => {
        if (!sid || seen.has(sid)) return;
        seen.add(sid);
        rooms.push({ sessionId: sid, title: title || sid.slice(0, 8), meta: meta || "" });
      };
      for (const s of data.pinned || []) push(s.sessionId, "📌 " + s.title, s.model || "");
      for (const s of data.sessions || []) push(s.sessionId, s.title, s.model || "");
      for (const lr of data.localRooms || []) push(lr.sessionId, "🏠 " + lr.title, lr.model || "Strata");
      crState.handoffRooms = rooms;
      renderHandoffTargets("");
    } catch (err) {
      if ($id("crHandoffTargetList")) {
        $id("crHandoffTargetList").innerHTML = `<div class="fwd-empty">讀取工作清單失敗：${esc(err.message)}</div>`;
      }
    }
  }

  function closeHandoffModal() {
    $id("chatroomHandoffModal")?.classList.remove("show");
  }

  async function executeHandoff(targetSessionId) {
    if (!crState.handoffDraft) return;
    const payload = {
      sourceSessionId: crState.activeRoomId,
      sourceRoomTitle: crState.handoffDraft.roomName,
      role: "ai",
      author: crState.handoffDraft.roomName,
      time: "",
      headerTag: crState.handoffDraft.headerTag,
      fullQuote: crState.handoffDraft.fullQuote,
      preview: crState.handoffDraft.preview,
      isSelection: false,
    };
    closeHandoffModal();
    showChatroomContainer(false);
    if (window.V05?.switchView) window.V05.switchView("chat");
    try {
      if (targetSessionId === "__NEW__") {
        await window.newWorkSession?.();
      } else if (targetSessionId && targetSessionId !== window.state?.sessionId) {
        await window.attachSession?.(targetSessionId, { keepPendingForward: true });
      }
      window.insertForwardChipPayload?.(payload);
    } catch (err) {
      window.log?.("[handoff] " + err.message);
    }
  }

  /* =========================================================
   * 5. Bidirectional Forward Receiver & SSE Handler
   * ========================================================= */
  async function receiveForward(roomId, payload) {
    if (!roomId || !payload) return;
    if (crState.activeRoomId !== roomId || !isChatroomOpen()) {
      await openRoom(roomId, { keepPending: true });
    }
    crState.pendingForwards.push({
      headerTag: payload.headerTag || "原對話",
      fullQuote: payload.fullQuote || "",
      preview: payload.preview || "",
    });
    renderDraftChips();
    setTimeout(() => $id("crInput")?.focus(), 40);
  }

  function showProactiveDmToast(roomId, msg) {
    if (!msg) return;
    let host = document.getElementById("proactiveDmToastHost");
    if (!host) {
      host = document.createElement("div");
      host.id = "proactiveDmToastHost";
      host.className = "dm-toast-host";
      document.body.appendChild(host);
    }
    const toast = document.createElement("div");
    toast.className = "dm-toast";
    const sender = `${msg.senderEmoji || "💬"} ${msg.senderName || "AI 助手"} 私訊了你`;
    const preview = String(msg.text || "").replace(/[*_`#>\[\]()]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 72);
    toast.innerHTML =
      `<div class="dm-toast-head"><span>${escapeHtml(sender)}</span><button type="button" class="dm-toast-close" title="關閉">✕</button></div>` +
      `<div class="dm-toast-body">${escapeHtml(preview || "收到一則新私訊")}</div>` +
      `<div class="dm-toast-foot">點擊開啟私訊查看 ↗</div>`;
    const dismiss = () => {
      toast.classList.add("is-hiding");
      setTimeout(() => toast.remove(), 220);
    };
    toast.querySelector(".dm-toast-close")?.addEventListener("click", (e) => {
      e.stopPropagation();
      dismiss();
    });
    toast.addEventListener("click", () => {
      dismiss();
      if (window.ChatDockUI?.openDock) window.ChatDockUI.openDock(roomId);
      else openRoom(roomId);
    });
    host.appendChild(toast);
    setTimeout(dismiss, 14000);
  }

  function handleSse(msg) {
    if (!msg || !msg.type) return false;
    if (msg.type === "chatroom_message") {
      const p = msg.payload || {};
      if (p.roomId && p.message && p.roomId === crState.activeRoomId && isChatroomOpen()) {
        appendMessageLive(p.message);
      } else if (p.roomId && p.message && p.message.proactiveMeta && p.message.senderType === "cat") {
        showProactiveDmToast(p.roomId, p.message);
      }
      return true;
    }
    if (msg.type === "chatroom_typing") {
      const p = msg.payload || {};
      if (p.roomId === crState.activeRoomId) {
        crState.typing = p.active ? p : null;
        renderTypingBar();
      }
      // Update sidebar busy badge softly
      document.querySelectorAll(`#sessionList [data-room-id="${CSS.escape(p.roomId || "")}"]`).forEach((el) => {
        el.classList.toggle("is-running", Boolean(p.active));
        el.classList.toggle("is-busy", Boolean(p.active));
        const pill = el.querySelector(".sess-running-pill");
        if (pill) pill.style.display = p.active ? "" : "none";
      });
      return true;
    }
    if (msg.type === "chatroom_dm_memory_update") {
      const p = msg.payload || {};
      if (p.roomId && p.dmCache && p.roomId === crState.activeRoomId) {
        crState.dmCache = p.dmCache;
        if (crState.activeRoom) crState.activeRoom.dmCache = p.dmCache;
        renderDmCacheBadge();
        ensureDmCacheTicker();
        if (crState.dmCacheOpen) renderDmCachePopover();
      }
      return true;
    }
    if (msg.type === "chatroom_rooms_update") {
      if (msg.payload) {
        crState.roomsData = msg.payload;
        if (crState.activeRoomId) {
          const fresh = findRoom(crState.activeRoomId);
          if (fresh) {
            crState.activeRoom = fresh;
            if (fresh.dmCache && (!crState.dmCache || !crState.dmCache.presets)) {
              crState.dmCache = fresh.dmCache;
            }
            renderHeader();
            ensureDmCacheTicker();
          }
        }
        window.V05?.loadSessionsTree?.();
      }
      return true;
    }
    return false;
  }

  /* =========================================================
   * 6. Bind DOM Events
   * ========================================================= */
  function bindUi() {
    $id("crSendBtn")?.addEventListener("click", sendCurrentMessage);
    $id("crNudgeBtn")?.addEventListener("click", () => triggerNudge(""));
    $id("crCancelBtn")?.addEventListener("click", cancelCurrentRoom);
    $id("crHandoffBtn")?.addEventListener("click", openHandoffModal);
    $id("crEditGroupBtn")?.addEventListener("click", () => openGroupModal(crState.activeRoomId));
    $id("crDmCacheBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleDmCachePopover();
    });
    $id("crDmCachePopover")?.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDmCachePopoverClick(e);
    });
    document.addEventListener("click", (e) => {
      if (!crState.dmCacheOpen) return;
      const wrap = $id("crDmCacheWrap");
      if (wrap && !wrap.contains(e.target)) closeDmCachePopover();
    });

    // Multimodal attachment button, paste (Ctrl+V screenshots) & drag-drop
    $id("crAttachBtn")?.addEventListener("click", () => $id("crFileInput")?.click());
    $id("crFileInput")?.addEventListener("change", (e) => {
      if (e.target.files?.length) uploadChatroomFiles(e.target.files);
      e.target.value = "";
    });
    $id("crInput")?.addEventListener("paste", (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const files = [];
      for (const it of items) {
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) {
        e.preventDefault();
        uploadChatroomFiles(files);
      }
    });
    const crView = $id("chatroomView");
    if (crView) {
      let crDragDepth = 0;
      const setDropUi = (active) => {
        crView.classList.toggle("is-drop-active", Boolean(active));
        $id("crDropOverlay")?.setAttribute("aria-hidden", active ? "false" : "true");
      };
      crView.addEventListener("dragenter", (e) => {
        if (e.dataTransfer?.types?.includes("Files") && isChatroomOpen()) {
          e.preventDefault();
          e.stopPropagation();
          crDragDepth += 1;
          setDropUi(true);
        }
      });
      crView.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files") && isChatroomOpen()) {
          e.preventDefault();
          e.stopPropagation();
          setDropUi(true);
        }
      });
      crView.addEventListener("dragleave", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          crDragDepth = Math.max(0, crDragDepth - 1);
          if (crDragDepth === 0) setDropUi(false);
        }
      });
      crView.addEventListener("drop", (e) => {
        crDragDepth = 0;
        setDropUi(false);
        const files = e.dataTransfer?.files;
        if (files && files.length && isChatroomOpen()) {
          e.preventDefault();
          e.stopPropagation();
          uploadChatroomFiles(files);
        }
      });
    }

    // P2P Spectator mode toggle (Topic vs Master Interject)
    $id("crP2pModeBar")?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-p2p-mode]");
      if (!btn) return;
      crState.p2pMode = btn.dataset.p2pMode === "interject" ? "interject" : "topic";
      renderHeader();
    });

    // P2P Pair picker modal
    $id("crP2pCloseBtn")?.addEventListener("click", closeP2pModal);
    $id("crP2pCancelBtn")?.addEventListener("click", closeP2pModal);
    $id("crP2pOpenBtn")?.addEventListener("click", () => {
      openP2pPair($id("crP2pCatA")?.value, $id("crP2pCatB")?.value);
    });
    $id("chatroomP2pModal")?.addEventListener("click", (e) => {
      if (e.target === $id("chatroomP2pModal")) closeP2pModal();
      const qbtn = e.target.closest("button.cr-p2p-qbtn[data-pair]");
      if (qbtn) {
        const [a, b] = String(qbtn.dataset.pair || "").split(",");
        openP2pPair(a, b);
      }
    });

    $id("crInput")?.addEventListener("keydown", (e) => {
      const enterNewline = Boolean($id("enterMode")?.checked);
      if (e.key === "Enter") {
        if ((enterNewline && (e.ctrlKey || e.metaKey)) || (!enterNewline && !e.shiftKey)) {
          e.preventDefault();
          sendCurrentMessage();
        }
      }
    });

    // Group modal bindings
    $id("crGrpCloseBtn")?.addEventListener("click", closeGroupModal);
    $id("crGrpCancelBtn")?.addEventListener("click", closeGroupModal);
    $id("crGrpSaveBtn")?.addEventListener("click", saveGroupModal);
    $id("crGrpDeleteBtn")?.addEventListener("click", deleteEditingGroup);
    $id("chatroomGroupModal")?.addEventListener("click", (e) => {
      if (e.target === $id("chatroomGroupModal")) closeGroupModal();
    });

    // Handoff modal bindings
    $id("crHandoffCloseBtn")?.addEventListener("click", closeHandoffModal);
    $id("chatroomHandoffModal")?.addEventListener("click", (e) => {
      if (e.target === $id("chatroomHandoffModal")) closeHandoffModal();
    });
    $id("crHandoffCount")?.addEventListener("change", (e) => loadHandoffPreview(e.target.value));
    $id("crHandoffSearch")?.addEventListener("input", (e) => renderHandoffTargets(e.target.value));
    $id("crHandoffNewBtn")?.addEventListener("click", () => executeHandoff("__NEW__"));
    $id("crHandoffTargetList")?.addEventListener("click", (e) => {
      const btn = e.target.closest("button.fwd-room-item[data-sid]");
      if (btn) executeHandoff(btn.dataset.sid);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (crState.dmCacheOpen) closeDmCachePopover();
        if ($id("chatroomGroupModal")?.classList.contains("show")) closeGroupModal();
        if ($id("chatroomHandoffModal")?.classList.contains("show")) closeHandoffModal();
        if ($id("chatroomP2pModal")?.classList.contains("show")) closeP2pModal();
      }
    });
  }

  window.ChatroomsUI = {
    bindUi,
    openRoom,
    closeRoomView: () => showChatroomContainer(false),
    isOpen: isChatroomOpen,
    renderSidebarSection,
    getRoomsList,
    receiveForward,
    handleSse,
    openGroupModal,
    openP2pModal,
  };
})();
