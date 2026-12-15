/* AGY WebUI — Inline AI-Studio Auto-Preprocess Video Chips (Cursor-Interleaved in #input) */
(function () {
  const $id = (id) => document.getElementById(id);
  const esc = (s) => (window.escapeHtml ? window.escapeHtml(s) : String(s ?? ""));

  const items = new Map(); // id -> VideoItem
  let nextId = 1;
  let openPopoverItemId = 0;
  let elapsedTimer = null;
  let pollTimer = null;

  function isLocalMode() {
    const sid = String(window.state?.sessionId || "");
    return sid.startsWith("local:");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!n || n <= 0) return "";
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  function formatDur(sec) {
    const s = Number(sec || 0);
    if (!Number.isFinite(s) || s <= 0) return "";
    const total = Math.round(s);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const r = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatTok(n) {
    const v = Number(n || 0);
    if (!v || v <= 0) return "0";
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function formatEtaSec(sec) {
    const s = Math.max(1, Math.round(Number(sec || 0)));
    if (s < 60) return `~${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r > 0 ? `~${m}m${r}s` : `~${m}m`;
  }

  const OCR_STORAGE_KEY = "agy_vprep_ocr_mode";
  function loadSavedOcrMode() {
    try {
      const v = String(localStorage.getItem(OCR_STORAGE_KEY) || "fast").trim().toLowerCase();
      return v === "fast" || v === "balanced" || v === "none" ? v : "fast";
    } catch {
      return "fast";
    }
  }
  function saveOcrMode(mode) {
    try {
      localStorage.setItem(OCR_STORAGE_KEY, mode);
    } catch {}
  }

  function estimateTotalPrepSec(it) {
    const j = it.job || {};
    if (Number(j.estTotalSec || 0) > 0) return Number(j.estTotalSec);
    if (it.mode === "raw") return 0;
    const dur = Math.max(0, Number(it.durationSec || j.durationSec || 0));
    const longEdge = Math.max(Number(it.width || j.width || 0), Number(it.height || j.height || 0));
    const resMult = longEdge >= 3840 ? 1.45 : longEdge >= 1920 ? 1.15 : 1.0;
    const estSheet = dur > 0 ? (1.8 + dur * 0.012) * resMult : 3.0;
    let estAsr = 0;
    const hasSubs = Boolean(it.probe?.hasTextSubtitles || it.probe?.hasSubtitles || j.transcriptSource === "embedded");
    if (it.mode === "pack" && !hasSubs && it.asrModel !== "none") {
      if (dur <= 0) estAsr = it.asrModel === "firered2-aed" ? 6.0 : 4.0;
      else if (it.asrModel === "firered2-aed") estAsr = 3.5 + dur / 10.0;
      else if (it.asrModel === "sensevoice") estAsr = 2.5 + dur / 32.0;
      else estAsr = 3.0 + dur / 24.0;
    }
    let estOcr = 0;
    if (it.mode === "pack" && (it.ocrMode === "fast" || it.ocrMode === "balanced")) {
      estOcr = dur <= 0 ? (it.ocrMode === "balanced" ? 9.0 : 6.0) : 3.0 + Math.min(dur, 600) * (it.ocrMode === "balanced" ? 0.022 : 0.014);
    }
    const estStage2 = Math.max(estAsr, estOcr) + (estAsr > 0 && estOcr > 0 ? 1.5 : 0);
    const estT2p = it.mode === "pack" && it.enableTxt2png && !isLocalMode() && dur >= 600 ? 1.0 : 0.0;
    return Math.round((estSheet + estStage2 + estT2p) * 10) / 10;
  }

  function getLiveEtaInfo(it) {
    const elapsed = Math.max(0, Math.round((Date.now() - (it.jobStartedAt || Date.now())) / 1000));
    const total = estimateTotalPrepSec(it);
    const j = it.job || {};
    let remaining = 0;
    if (it.status === "queued") {
      remaining = total;
    } else if (it.status === "running") {
      if (typeof j.estRemainingSec === "number" && it.snapReceivedAt) {
        const sinceSnap = Math.max(0, (Date.now() - it.snapReceivedAt) / 1000);
        remaining = Math.max(0, j.estRemainingSec - sinceSnap);
      } else {
        remaining = Math.max(0, total - elapsed);
      }
    }
    return { elapsed, total, remaining };
  }

  function rawFileUrl(path) {
    if (!path) return "";
    return `/api/file/raw?path=${encodeURIComponent(path)}`;
  }

  function openLightbox(url) {
    const lb = $id("lightbox");
    const img = $id("lightboxImg");
    if (lb && img && url) {
      img.src = url;
      lb.classList.add("show");
    }
  }

  function captureVideoThumbDataUrl(file) {
    return new Promise((resolve) => {
      try {
        const objUrl = URL.createObjectURL(file);
        const vid = document.createElement("video");
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = "metadata";
        let settled = false;
        const finish = (dataUrl, meta) => {
          if (settled) return;
          settled = true;
          try {
            URL.revokeObjectURL(objUrl);
          } catch {}
          resolve({ dataUrl, meta });
        };
        const timer = setTimeout(() => finish("", {}), 2200);
        vid.onloadedmetadata = () => {
          const meta = {
            durationSec: Number.isFinite(vid.duration) ? Math.round(vid.duration * 10) / 10 : 0,
            width: vid.videoWidth || 0,
            height: vid.videoHeight || 0,
          };
          const targetT = vid.duration > 1.5 ? Math.min(1.0, vid.duration * 0.1) : 0.05;
          try {
            vid.currentTime = targetT;
          } catch {
            clearTimeout(timer);
            finish("", meta);
          }
          vid.onseeked = () => {
            clearTimeout(timer);
            try {
              const cw = 96;
              const ch = 96;
              const canvas = document.createElement("canvas");
              canvas.width = cw;
              canvas.height = ch;
              const ctx = canvas.getContext("2d");
              const vw = vid.videoWidth || 16;
              const vh = vid.videoHeight || 9;
              const scale = Math.max(cw / vw, ch / vh);
              const dw = vw * scale;
              const dh = vh * scale;
              ctx.drawImage(vid, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
              finish(canvas.toDataURL("image/jpeg", 0.78), meta);
            } catch {
              finish("", meta);
            }
          };
        };
        vid.onerror = () => {
          clearTimeout(timer);
          finish("", {});
        };
        vid.src = objUrl;
      } catch {
        resolve({ dataUrl: "", meta: {} });
      }
    });
  }

  function getChipEl(id) {
    return document.querySelector(`#input .rich-video-chip[data-vp-id="${id}"]`);
  }

  function cancelJobOnServer(jobId, { keepalive = false } = {}) {
    if (!jobId) return;
    if (keepalive && typeof window.apiKeepalive === "function") {
      window.apiKeepalive("/api/media/video_prep/cancel", { jobId });
      return;
    }
    window.api("/api/media/video_prep/cancel", { jobId }).catch(() => {});
  }

  // Reconcile if user deleted an inline video chip via Backspace / Delete inside #input
  function pruneDetachedChips() {
    for (const [id, it] of Array.from(items.entries())) {
      if (!getChipEl(id)) {
        if (it.jobId) {
          cancelJobOnServer(it.jobId);
          it.jobId = "";
        }
        items.delete(id);
        if (openPopoverItemId === id) closePopover();
      }
    }
  }

  function ensureTimers() {
    const anyActive = Array.from(items.values()).some((it) => it.status === "running" || it.status === "queued");
    if (anyActive && !elapsedTimer) {
      elapsedTimer = setInterval(() => {
        pruneDetachedChips();
        const active = Array.from(items.values()).filter((it) => it.status === "running" || it.status === "queued");
        if (!active.length) {
          clearInterval(elapsedTimer);
          elapsedTimer = null;
          return;
        }
        for (const it of active) updateChipDom(it);
        if (openPopoverItemId) renderPopover();
      }, 1000);
    }
    if (anyActive && !pollTimer) {
      pollTimer = setInterval(async () => {
        const active = Array.from(items.values()).filter((it) => (it.status === "running" || it.status === "queued") && it.jobId);
        if (!active.length) {
          clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
        for (const it of active) {
          try {
            const res = await window.api(`/api/media/video_prep/status?jobId=${encodeURIComponent(it.jobId)}`);
            if (res?.ok && res.job) applyJobSnapshot(res.job);
          } catch {}
        }
      }, 2200);
    }
  }

  function findItemByJobId(jobId) {
    if (!jobId) return null;
    for (const it of items.values()) {
      if (it.jobId === jobId) return it;
    }
    return null;
  }

  function applyJobSnapshot(snap) {
    if (!snap || !snap.jobId) return;
    const it = findItemByJobId(snap.jobId);
    if (!it || it.jobId !== snap.jobId) return;
    const prevStatus = it.status;
    it.job = snap;
    it.snapReceivedAt = Date.now();
    it.status = snap.status || it.status;
    it.stage = snap.stage || it.stage;
    it.stageLabel = snap.stageLabel || it.stageLabel;
    it.queuePos = Number(snap.queuePos || 0);
    it.progress = Number(snap.progress || 0);
    if (prevStatus !== "running" && it.status === "running") {
      it.jobStartedAt = Date.now() - Math.round((Number(snap.elapsedSec || 0)) * 1000);
    }
    if (snap.durationSec && !it.durationSec) it.durationSec = snap.durationSec;
    if (snap.width && !it.width) it.width = snap.width;
    if (snap.height && !it.height) it.height = snap.height;
    updateChipDom(it);
    if (openPopoverItemId === it.id) renderPopover();
    ensureTimers();
  }

  function buildCardStatusText(it) {
    if (it.status === "uploading") {
      return `上傳中… (${formatBytes(it.size)})`;
    }
    if (it.status === "queued") {
      const est = estimateTotalPrepSec(it);
      const etaTag = est >= 3 ? ` · 預估 ${formatEtaSec(est)}` : "";
      return it.queuePos > 0 ? `排隊中（第 ${it.queuePos} 順位${etaTag}）` : `排隊準備中…${etaTag}`;
    }
    if (it.status === "running") {
      const { elapsed, total, remaining } = getLiveEtaInfo(it);
      let timeTag = "";
      if (total >= 3) {
        timeTag = remaining >= 1
          ? ` ${elapsed}s / ${formatEtaSec(total)}`
          : ` ${elapsed}s（可隨時中斷）`;
      } else if (elapsed > 0) {
        timeTag = ` ${elapsed}s`;
      }
      if (it.stage === "sheet") return `切總覽圖中…${timeTag}`;
      if (it.stage === "asr") {
        const hasOcr = it.ocrMode && it.ocrMode !== "none";
        const hasAsr = it.asrModel !== "none" && !it.probe?.hasTextSubtitles;
        const tag = hasAsr && hasOcr
          ? "聽寫＋畫面OCR"
          : hasAsr
          ? (it.asrModel === "firered2-aed" ? "精準聽寫" : "極速聽寫")
          : "畫面OCR校正";
        return `${tag}中…${timeTag}`;
      }
      if (it.stage === "txt2png") return `壓縮文字圖中…`;
      return `預處理中…${timeTag}`;
    }
    if (it.status === "ready") {
      const j = it.job || {};
      if (it.mode === "raw" || j.stage === "raw_only") {
        return `僅原檔 · ${formatBytes(it.size)}`;
      }
      if (j.savedPct > 0 && j.estPrepTokens > 0) {
        return `就緒 · 省 ${j.savedPct}% (~${formatTok(j.estPrepTokens)} tok)`;
      }
      if (it.mode === "sheet_only") {
        return `就緒 · 總覽圖 (~1.1K tok)`;
      }
      if (j.transcriptChars > 0) {
        return `就緒 · 總覽圖＋${j.transcriptChars.toLocaleString()}字${j.ocrChars > 0 ? "＋OCR" : ""}`;
      }
      if (j.ocrChars > 0) {
        return `就緒 · 總覽圖＋畫面OCR`;
      }
      return `就緒 · 總覽圖已生成`;
    }
    if (it.status === "error") {
      return `預處理失敗（將附原檔）`;
    }
    return it.stageLabel || "準備中…";
  }

  function createInlineChipEl(it) {
    const chip = document.createElement("span");
    chip.className = "rich-video-chip vp-card is-busy";
    chip.contentEditable = "false";
    chip.dataset.vpId = String(it.id);

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "vp-card-main";
    mainBtn.title = "點擊展開預處理設定與成果檢視";
    mainBtn.innerHTML =
      `<span class="vp-thumb"><span class="vp-thumb-fallback">🎬</span><span class="vp-thumb-spin"></span></span>` +
      `<span class="vp-info">` +
      `<span class="vp-name"></span>` +
      `<span class="vp-sub"><span class="vp-dot-run"></span><span class="vp-sub-txt"></span></span>` +
      `</span>`;

    const gearBtn = document.createElement("button");
    gearBtn.type = "button";
    gearBtn.className = "vp-icon-btn vp-gear-btn";
    gearBtn.textContent = "⚙️";
    gearBtn.title = "調整預處理選項或檢視成果";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "vp-icon-btn vp-del-btn";
    delBtn.textContent = "✕";
    delBtn.title = "取消並移除這支影片";

    const prog = document.createElement("span");
    prog.className = "vp-prog";
    prog.innerHTML = `<span class="vp-prog-bar" style="width:12%"></span>`;

    const stopDown = (e) => {
      // Critical inside contentEditable: prevent selection/focus hijack before click fires!
      e.preventDefault();
      e.stopPropagation();
    };
    const onOpen = (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePopover(it.id);
    };
    mainBtn.addEventListener("mousedown", stopDown);
    gearBtn.addEventListener("mousedown", stopDown);
    delBtn.addEventListener("mousedown", stopDown);
    mainBtn.addEventListener("click", onOpen);
    gearBtn.addEventListener("click", onOpen);
    delBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeItem(it.id);
    });

    chip.append(mainBtn, gearBtn, delBtn, prog);
    return chip;
  }

  // Update chip IN-PLACE without replacing DOM nodes (preserves cursor, focus, and popover anchor!)
  function updateChipDom(it) {
    const chip = getChipEl(it.id);
    if (!chip) return;
    const isBusy = it.status === "uploading" || it.status === "running";
    const isQueued = it.status === "queued";
    const isReady = it.status === "ready";
    const isErr = it.status === "error";
    const isOpen = openPopoverItemId === it.id;

    chip.classList.toggle("is-busy", isBusy);
    chip.classList.toggle("is-queued", isQueued);
    chip.classList.toggle("is-ready", isReady);
    chip.classList.toggle("is-error", isErr);
    chip.classList.toggle("is-open", isOpen);

    const nameEl = chip.querySelector(".vp-name");
    if (nameEl) {
      nameEl.textContent = it.name;
      nameEl.title = it.name;
    }

    const subEl = chip.querySelector(".vp-sub");
    if (subEl) {
      const dotCls = isReady ? "vp-dot-ok" : isErr ? "vp-dot-err" : isQueued ? "vp-dot-queue" : "vp-dot-run";
      const dot = subEl.firstElementChild;
      if (dot) dot.className = dotCls;
      const txt = subEl.querySelector(".vp-sub-txt");
      if (txt) txt.textContent = buildCardStatusText(it);
    }

    const thumbWrap = chip.querySelector(".vp-thumb");
    if (thumbWrap) {
      const thumbSrc = it.thumbDataUrl || (it.job?.overviewPath ? rawFileUrl(it.job.overviewPath) : "");
      if (thumbSrc && thumbWrap.dataset.src !== thumbSrc) {
        thumbWrap.dataset.src = thumbSrc;
        let img = thumbWrap.querySelector("img.vp-thumb-img");
        if (!img) {
          thumbWrap.querySelector(".vp-thumb-fallback")?.remove();
          img = document.createElement("img");
          img.className = "vp-thumb-img";
          img.alt = "";
          thumbWrap.prepend(img);
        }
        img.src = thumbSrc;
      }
      let spin = thumbWrap.querySelector(".vp-thumb-spin");
      if (isBusy) {
        if (!spin) {
          spin = document.createElement("span");
          spin.className = "vp-thumb-spin";
          thumbWrap.appendChild(spin);
        }
      } else if (spin) {
        spin.remove();
      }
    }

    const bar = chip.querySelector(".vp-prog-bar");
    if (bar) {
      const pct = it.status === "uploading" ? 15 : isQueued ? 8 : isReady ? 100 : Math.max(12, Math.min(96, it.progress || 20));
      bar.style.width = `${pct}%`;
    }
  }

  function positionPopover(anchorChip) {
    const pop = $id("videoPrepPopover");
    if (!pop) return;
    const popW = Math.min(436, window.innerWidth - 24);
    pop.style.width = `${popW}px`;

    const rect = anchorChip ? anchorChip.getBoundingClientRect() : null;
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      // Safe centered fallback above composer
      pop.style.left = `${Math.max(12, Math.round((window.innerWidth - popW) / 2))}px`;
      pop.style.bottom = "110px";
      pop.style.top = "auto";
      return;
    }

    let left = rect.left;
    if (left + popW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popW - 12);
    }
    pop.style.left = `${Math.round(left)}px`;

    // Keep popover safely within viewport (never off the top!)
    const rawBottom = window.innerHeight - rect.top + 8;
    const maxBottom = Math.max(80, window.innerHeight - 180);
    const safeBottom = Math.max(16, Math.min(rawBottom, maxBottom));
    pop.style.bottom = `${Math.round(safeBottom)}px`;
    pop.style.top = "auto";
  }

  function closePopover() {
    const prevId = openPopoverItemId;
    openPopoverItemId = 0;
    const pop = $id("videoPrepPopover");
    if (pop) pop.classList.remove("show");
    if (prevId && items.has(prevId)) updateChipDom(items.get(prevId));
  }

  function togglePopover(id) {
    if (openPopoverItemId === id) {
      closePopover();
      return;
    }
    const prevId = openPopoverItemId;
    openPopoverItemId = id;
    if (prevId && items.has(prevId)) updateChipDom(items.get(prevId));
    const it = items.get(id);
    if (!it) {
      closePopover();
      return;
    }
    updateChipDom(it);
    renderPopover();
    const pop = $id("videoPrepPopover");
    // Always query the LIVE chip in DOM (never a detached reference!)
    const liveChip = getChipEl(id);
    if (pop) {
      positionPopover(liveChip);
      pop.classList.add("show");
    }
  }

  function renderPopover() {
    const pop = $id("videoPrepPopover");
    if (!pop) return;
    const it = items.get(openPopoverItemId);
    if (!it) {
      closePopover();
      return;
    }
    const j = it.job || {};
    const localSess = isLocalMode();
    const isActive = it.status === "uploading" || it.status === "running" || it.status === "queued";
    const specs = [];
    const dur = formatDur(it.durationSec || j.durationSec);
    if (dur) specs.push(dur);
    const w = it.width || j.width;
    const h = it.height || j.height;
    if (w && h) specs.push(`${w}×${h}`);
    if (it.size) specs.push(formatBytes(it.size));
    if (it.probe?.hasSubtitles) specs.push("含內嵌字幕");

    const modeBtn = (val, label, hint) =>
      `<button type="button" class="vp-seg-btn ${it.mode === val ? "active" : ""}" data-vp-mode="${val}" title="${esc(hint)}">${label}</button>`;
    const asrBtn = (val, label) =>
      `<button type="button" class="vp-seg-btn ${it.asrModel === val ? "active" : ""}" data-vp-asr="${val}">${label}</button>`;
    const ocrBtn = (val, label, hint) =>
      `<button type="button" class="vp-seg-btn ${(it.ocrMode || "fast") === val ? "active" : ""}" data-vp-ocr="${val}" title="${esc(hint)}">${label}</button>`;

    let previewHtml = "";
    if (it.status === "uploading") {
      previewHtml = `<div class="vp-pop-status is-run">⏳ 正在上傳影片到本機暫存，完成後將自動排入單併發預處理…</div>`;
    } else if (it.status === "queued") {
      const est = estimateTotalPrepSec(it);
      const etaNote = est >= 3 ? ` · 預估耗時 ${formatEtaSec(est)}` : "";
      previewHtml =
        `<div class="vp-pop-status is-queue">` +
        `<span>🕒 ${esc(it.stageLabel || "排隊等待前一支影片完成…")}（單併發保護 CPU${etaNote}）</span>` +
        `<button type="button" class="vp-mini-btn danger" data-vp-abort="1" title="取消排隊，改為只附原檔">⏹ 改用原檔</button>` +
        `</div>`;
    } else if (it.status === "running") {
      const { elapsed, total, remaining } = getLiveEtaInfo(it);
      const etaTxt = total >= 3
        ? (remaining >= 1
            ? `已耗時 ${elapsed}s · 預估共 ${formatEtaSec(total)}，約剩 ${formatEtaSec(remaining)}`
            : `已耗時 ${elapsed}s · 長片處理中，隨時可點右側中斷`)
        : `已耗時 ${elapsed}s`;
      previewHtml =
        `<div class="vp-pop-status is-run">` +
        `<span>⏳ ${esc(it.stageLabel || "預處理進行中…")}（${etaTxt}）</span>` +
        `<button type="button" class="vp-mini-btn danger" data-vp-abort="1" title="立刻打斷背景處理，改為只附原檔">⏹ 改用原檔</button>` +
        `</div>`;
    } else if (it.status === "error") {
      previewHtml =
        `<div class="vp-pop-status is-err">` +
        `<span>⚠️ ${esc(j.error || it.error || "預處理失敗")}（送出時仍會附上原檔）</span>` +
        `<button type="button" class="vp-mini-btn" data-vp-retry="1">↻ 重試</button>` +
        `</div>`;
    } else if (it.status === "ready") {
      if (it.mode === "raw") {
        previewHtml = `<div class="vp-pop-status is-ok">📄 已設為「僅附原檔」，送出後交由 AI 自行判斷如何處理。</div>`;
      } else {
        let tokHtml = "";
        if (j.estRawTokens > 0 && j.estPrepTokens > 0) {
          if (j.savedPct > 0) {
            tokHtml = `<div class="vp-tok-banner">直看約 <strong>${formatTok(j.estRawTokens)}</strong> tok → 預處理僅約 <strong>${formatTok(j.estPrepTokens)}</strong> tok <span class="vp-save-pill">省 ${j.savedPct}%</span></div>`;
          } else {
            tokHtml = `<div class="vp-tok-banner">短片直看僅約 <strong>${formatTok(j.estRawTokens)}</strong> tok（想最省可切「僅附原檔」，或保留總覽圖方便定位）</div>`;
          }
        }
        previewHtml = `<div class="vp-pop-status is-ok">✅ 預處理完成！送出時 AI 將直接使用以下成果</div>${tokHtml}`;
      }
    }

    const thumbs = [];
    if (j.overviewPath) {
      const u = rawFileUrl(j.overviewPath);
      thumbs.push(
        `<button type="button" class="vp-art-thumb" data-vp-zoom="${esc(u)}" title="點擊放大檢視總覽畫面">` +
        `<img src="${esc(u)}" alt="總覽畫面" />` +
        `<span>🔍 總覽畫面</span>` +
        `</button>`
      );
    }
    if (Array.isArray(j.txt2pngPages) && j.txt2pngPages.length) {
      j.txt2pngPages.slice(0, 3).forEach((p, idx) => {
        const u = rawFileUrl(p);
        thumbs.push(
          `<button type="button" class="vp-art-thumb" data-vp-zoom="${esc(u)}" title="點擊放大檢視省額度逐字稿圖第 ${idx + 1} 頁">` +
          `<img src="${esc(u)}" alt="逐字稿圖" />` +
          `<span>🔍 逐字稿圖 P${idx + 1}</span>` +
          `</button>`
        );
      });
    }
    const thumbsBlock = thumbs.length ? `<div class="vp-art-row">${thumbs.join("")}</div>` : "";

    let transcriptBlock = "";
    if (j.transcriptPath && j.transcriptChars > 0) {
      const srcMap = {
        embedded: "內嵌字幕",
        sensevoice: "極速聽寫 (SenseVoice)",
        "firered2-aed": "精準聽寫 (FireRed)",
      };
      const srcLabel = srcMap[j.transcriptSource] || j.transcriptSource || "語音聽寫";
      const timeTag = j.asrElapsedSec > 0 ? ` · ${j.asrElapsedSec}s` : "";
      const t2pNote = j.txt2pngCount > 0
        ? ` · 已壓成 ${j.txt2pngCount} 張圖`
        : j.txt2pngSkippedReason
        ? ` · ${j.txt2pngSkippedReason}`
        : "";
      transcriptBlock =
        `<div class="vp-tr-box">` +
        `<div class="vp-tr-head">` +
        `<span>📝 ${esc(srcLabel)} · ${j.transcriptChars.toLocaleString()} 字${esc(timeTag)}${esc(t2pNote)}</span>` +
        `<button type="button" class="vp-mini-btn" data-vp-openfile="${esc(j.transcriptPath)}">查看全文</button>` +
        `</div>` +
        `<pre class="vp-tr-snip">${esc(j.transcriptSnippet || "")}${j.transcriptChars > 500 ? "\n…" : ""}</pre>` +
        `</div>`;
    } else if (j.asrWarning) {
      transcriptBlock = `<div class="vp-warn-note">💡 ${esc(j.asrWarning)}</div>`;
    }

    let ocrBlock = "";
    if (j.ocrPath && j.ocrChars > 0) {
      const oTime = j.ocrElapsedSec > 0 ? ` · ${j.ocrElapsedSec}s` : "";
      const oBadge = j.ocrInImg && !localSess
        ? ` · 已併入壓縮圖（0 額外 tok）`
        : j.ocrEstTokens > 0
        ? ` · ~${j.ocrEstTokens} tok`
        : "";
      ocrBlock =
        `<div class="vp-tr-box">` +
        `<div class="vp-tr-head">` +
        `<span>🔤 畫面 OCR（${esc(j.ocrLabel || "PP-OCRv6")}）${esc(oTime)}${esc(oBadge)}</span>` +
        `<button type="button" class="vp-mini-btn" data-vp-openfile="${esc(j.ocrPath)}">查看全文</button>` +
        `</div>` +
        `<pre class="vp-tr-snip">${esc(j.ocrSnippet || "")}${j.ocrChars > 360 ? "\n…" : ""}</pre>` +
        `</div>`;
    } else if (j.ocrSkipped && it.ocrMode && it.ocrMode !== "none") {
      ocrBlock = `<div class="vp-warn-note">🔇 畫面 OCR：${esc(j.ocrSkippedReason || "低文字自動省略")}（0 額外 tok）</div>`;
    } else if (j.ocrWarning) {
      ocrBlock = `<div class="vp-warn-note">💡 ${esc(j.ocrWarning)}</div>`;
    }

    const packOptsBlock =
      it.mode === "pack"
        ? `<div class="vp-sec">` +
          `<div class="vp-sec-lbl">語音聽寫（若影片無內嵌字幕）</div>` +
          `<div class="vp-seg-row">` +
          asrBtn("sensevoice", "⚡ 極速聽寫") +
          asrBtn("firered2-aed", "🎯 精準專詞") +
          asrBtn("none", "🔇 不聽寫") +
          `</div>` +
          `<div class="vp-sec-lbl" style="margin-top:8px">畫面 OCR 校正（純 CPU · 0 顯存 · 與聽寫並跑）</div>` +
          `<div class="vp-seg-row">` +
          ocrBtn("fast", "⚡ 極速 (v6)", "PP-OCRv6 tiny+tiny：預設極速，專有名詞召回 93%，長片併壓縮圖 0 額外 tok") +
          ocrBtn("balanced", "🎯 細字加強", "PP-OCRv6 tiny+small：程式碼錄屏／模糊小字加強") +
          ocrBtn("none", "🔇 關閉", "不執行畫面 OCR") +
          `</div>` +
          `<label class="vp-chk-row ${localSess ? "is-disabled" : ""}">` +
          `<input type="checkbox" id="vpTxt2pngChk" ${it.enableTxt2png && !localSess ? "checked" : ""} ${localSess ? "disabled" : ""} />` +
          `<span>${localSess ? "🏠 本地模型 自動直讀純文字（不轉壓縮圖）" : "🖼️ 長逐字稿壓成省額度圖片（OCR 自動併入 · 0 額外 tok）"}</span>` +
          `</label>` +
          `</div>`
        : "";

    pop.innerHTML =
      `<div class="vp-pop-head">` +
      `<div class="vp-pop-title-wrap">` +
      `<div class="vp-pop-title" title="${esc(it.name)}">🎬 ${esc(it.name)}</div>` +
      `<div class="vp-pop-specs">${esc(specs.join(" · "))}</div>` +
      `</div>` +
      `<button type="button" class="vp-pop-close" data-vp-close="1" title="收合面板">✕</button>` +
      `</div>` +
      `<div class="vp-sec">` +
      `<div class="vp-sec-lbl">預處理模式${isActive ? "（切換會自動打斷並重跑）" : ""}</div>` +
      `<div class="vp-seg-row">` +
      modeBtn("pack", "⚡ 完整預處理", "切總覽畫面＋抽字幕或本地 CPU 語音轉文字") +
      modeBtn("sheet_only", "🎞️ 只切總覽圖", "僅切總覽畫面，約 2 秒完成") +
      modeBtn("raw", "📄 僅附原檔", "不做預處理，直接送出原檔路徑") +
      `</div>` +
      `</div>` +
      packOptsBlock +
      `<div class="vp-pop-body">${previewHtml}${thumbsBlock}${transcriptBlock}${ocrBlock}</div>`;

    pop.querySelector("[data-vp-close]")?.addEventListener("click", closePopover);
    pop.querySelectorAll("[data-vp-mode]").forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.dataset.vpMode;
        if (nextMode && nextMode !== it.mode) {
          it.mode = nextMode;
          restartPrep(it);
        }
      };
    });
    pop.querySelectorAll("[data-vp-asr]").forEach((btn) => {
      btn.onclick = () => {
        const nextAsr = btn.dataset.vpAsr;
        if (nextAsr && nextAsr !== it.asrModel) {
          it.asrModel = nextAsr;
          restartPrep(it);
        }
      };
    });
    pop.querySelectorAll("[data-vp-ocr]").forEach((btn) => {
      btn.onclick = () => {
        const nextOcr = btn.dataset.vpOcr;
        if (nextOcr && nextOcr !== (it.ocrMode || "fast")) {
          it.ocrMode = nextOcr;
          saveOcrMode(nextOcr);
          restartPrep(it);
        }
      };
    });
    pop.querySelector("#vpTxt2pngChk")?.addEventListener("change", (e) => {
      it.enableTxt2png = Boolean(e.target.checked);
      restartPrep(it);
    });
    pop.querySelector("[data-vp-abort]")?.addEventListener("click", () => {
      it.mode = "raw";
      restartPrep(it);
    });
    pop.querySelector("[data-vp-retry]")?.addEventListener("click", () => {
      restartPrep(it);
    });
    pop.querySelectorAll("[data-vp-zoom]").forEach((btn) => {
      btn.onclick = () => openLightbox(btn.dataset.vpZoom);
    });
    pop.querySelectorAll("[data-vp-openfile]").forEach((btn) => {
      btn.onclick = () => {
        const p = btn.dataset.vpOpenfile;
        if (p && window.V07?.openFilePreview) window.V07.openFilePreview(p);
      };
    });
  }

  async function restartPrep(it) {
    if (!it || !it.path) {
      if (it) updateChipDom(it);
      if (openPopoverItemId === it?.id) renderPopover();
      return;
    }
    const prevJobId = it.jobId || "";
    it.job = null;
    it.error = "";
    if (it.mode === "raw") {
      it.status = "ready";
      it.stage = "raw_only";
      it.stageLabel = "僅原檔落地";
      it.queuePos = 0;
      it.progress = 100;
      it.jobId = "";
      updateChipDom(it);
      if (openPopoverItemId === it.id) renderPopover();
      if (prevJobId) {
        window.api("/api/media/video_prep/cancel", { jobId: prevJobId }).catch(() => {});
      }
      return;
    }
    it.status = "queued";
    it.stage = "queued";
    it.stageLabel = "排入預處理佇列…";
    it.progress = 10;
    it.jobStartedAt = Date.now();
    updateChipDom(it);
    if (openPopoverItemId === it.id) renderPopover();

    try {
      const res = await window.api("/api/media/video_prep/start", {
        sessionId: window.state?.sessionId || "shared",
        videoPath: it.path,
        mode: it.mode,
        asrModel: it.asrModel,
        ocrMode: it.ocrMode || "fast",
        enableTxt2png: isLocalMode() ? false : Boolean(it.enableTxt2png),
        cancelJobId: prevJobId,
        durationSec: Number(it.durationSec || 0),
        width: Number(it.width || 0),
        height: Number(it.height || 0),
        hasSubtitles: Boolean(it.probe?.hasTextSubtitles || it.probe?.hasSubtitles),
      });
      if (!items.has(it.id) || !getChipEl(it.id)) {
        if (res?.job?.jobId) {
          window.api("/api/media/video_prep/cancel", { jobId: res.job.jobId }).catch(() => {});
        }
        return;
      }
      if (res?.ok && res.job) {
        it.jobId = res.job.jobId;
        applyJobSnapshot(res.job);
        ensureTimers();
      } else {
        throw new Error(res?.error || "無法啟動預處理");
      }
    } catch (err) {
      it.status = "error";
      it.error = err.message || "啟動預處理失敗";
      it.stageLabel = it.error;
      updateChipDom(it);
      if (openPopoverItemId === it.id) renderPopover();
    }
  }

  async function addVideoFile(file, clientMeta = {}) {
    if (!file) return;
    const id = nextId++;
    const it = {
      id,
      name: file.name || `video_${Date.now()}.mp4`,
      size: file.size || 0,
      mimeType: file.type || "video/mp4",
      path: "",
      probe: null,
      clientMeta: clientMeta || {},
      durationSec: Number(clientMeta?.durationSec || 0),
      width: Number(clientMeta?.width || 0),
      height: Number(clientMeta?.height || 0),
      thumbDataUrl: "",
      mode: "pack",
      asrModel: "sensevoice",
      ocrMode: loadSavedOcrMode(),
      enableTxt2png: !isLocalMode(),
      status: "uploading",
      stage: "uploading",
      stageLabel: "上傳中…",
      queuePos: 0,
      progress: 12,
      jobId: "",
      job: null,
      jobStartedAt: Date.now(),
      error: "",
    };
    items.set(id, it);

    // Insert inline directly at the text cursor inside #input (identical to image/file chips!)
    const chip = createInlineChipEl(it);
    if (typeof window.insertNodeAtRichCursor === "function") {
      window.insertNodeAtRichCursor(chip);
    } else {
      $id("input")?.appendChild(chip);
    }
    updateChipDom(it);
    window.syncRichEmpty?.();

    // Capture crisp first-frame thumbnail immediately in parallel with upload
    captureVideoThumbDataUrl(file).then(({ dataUrl, meta }) => {
      if (!items.has(id)) return;
      if (dataUrl) it.thumbDataUrl = dataUrl;
      if (meta?.durationSec && !it.durationSec) it.durationSec = meta.durationSec;
      if (meta?.width && !it.width) it.width = meta.width;
      if (meta?.height && !it.height) it.height = meta.height;
      updateChipDom(it);
    });

    try {
      const sid = window.state?.sessionId || "shared";
      const res = await window.uploadFileSmart(file, sid);
      if (!items.has(id) || !getChipEl(id)) return;
      it.path = res.path;
      it.name = res.name || it.name;
      it.size = res.size ?? it.size;
      it.probe = res.probe || null;
      if (res.probe?.durationSec) it.durationSec = res.probe.durationSec;
      if (res.probe?.width) it.width = res.probe.width;
      if (res.probe?.height) it.height = res.probe.height;
      await restartPrep(it);
    } catch (err) {
      if (!items.has(id)) return;
      it.status = "error";
      it.error = err.message || "上傳失敗";
      it.stageLabel = `上傳失敗：${it.error}`;
      updateChipDom(it);
      window.log?.(`[video-prep upload] ${it.name}: ${it.error}`);
    }
  }

  function removeItem(id) {
    const it = items.get(id);
    if (!it) return;
    if (it.jobId) {
      cancelJobOnServer(it.jobId);
      it.jobId = "";
    }
    getChipEl(id)?.remove();
    items.delete(id);
    if (openPopoverItemId === id) closePopover();
    window.syncRichEmpty?.();
    $id("input")?.focus();
  }

  function clearAll(cancelUnsent = false) {
    if (cancelUnsent) {
      for (const it of items.values()) {
        if (it.jobId) {
          cancelJobOnServer(it.jobId);
          it.jobId = "";
        }
      }
    }
    items.clear();
    closePopover();
  }

  function cancelAllRunning() {
    for (const it of items.values()) {
      if (it.jobId && (it.status === "running" || it.status === "queued")) {
        window.api("/api/media/video_prep/cancel", { jobId: it.jobId }).catch(() => {});
        it.mode = "raw";
        it.status = "ready";
        it.stage = "raw_only";
        it.queuePos = 0;
        it.jobId = "";
        updateChipDom(it);
      }
    }
    if (openPopoverItemId) renderPopover();
  }

  function serializeReadyVideoBlock(it) {
    const cleanOrig = String(it.path || "").replace(/\\/g, "/");
    const j = it.job || {};
    const m = { ...(it.clientMeta || {}), ...(it.probe || {}) };
    const specs = [it.mimeType || "video/mp4", formatBytes(it.size)];
    const dur = Number(j.durationSec || m.durationSec || it.durationSec || 0);
    const w = j.width || m.width || it.width;
    const h = j.height || m.height || it.height;
    if (w && h) specs.push(`${w} × ${h} px`);
    if (dur > 0) specs.push(`時長 ${formatDur(dur)} (${dur}s)`);
    if (j.estRawTokens > 0 && j.estPrepTokens > 0 && j.savedPct > 0) {
      specs.push(`直看約 ~${formatTok(j.estRawTokens)} → 預處理僅 ~${formatTok(j.estPrepTokens)} tok（省 ${j.savedPct}%）`);
    }

    if (it.mode === "raw" || it.status !== "ready" || !j.overviewPath) {
      if (typeof window.serializeFileAttachment === "function") {
        return window.serializeFileAttachment({
          name: it.name,
          size: it.size,
          mimeType: it.mimeType,
          path: it.path,
          probe: it.probe,
          clientMeta: it.clientMeta,
          guarded: false,
        });
      }
      return `[🛡️ 檔案防呆落地｜影片媒體]\n- 檔案：[🎬 ${it.name}](file:///${cleanOrig})\n- 規格：${specs.join(" · ")}\n[/🛡️]`;
    }

    const lines = [];
    const gridLabel = String(j.overviewGrid || ((h > w && w > 0) ? "6x2" : "4x3")).replace(/x/i, "×");
    lines.push(`- 原始影片：[🎬 ${it.name}](file:///${cleanOrig})`);
    lines.push(`- 規格：${specs.join(" · ")}`);
    lines.push(`- 總覽畫面 (${gridLabel} 帶時間戳 · 1,120 tok)：[🎞️ overview.png](file:///${j.overviewPath})`);

    if (Array.isArray(j.txt2pngPages) && j.txt2pngPages.length && !isLocalMode()) {
      const pageLinks = j.txt2pngPages
        .map((p, idx) => `[🖼️ 第${idx + 1}頁](file:///${p})`)
        .join("、");
      lines.push(`- 省額度視覺壓縮逐字稿 (${j.txt2pngPages.length} 頁 · 僅供雲端檢視)：${pageLinks}`);
      if (j.transcriptPath) {
        lines.push(`- 原始精簡逐字稿備份 (${(j.transcriptChars || 0).toLocaleString()} 字)：[📝 transcript.txt](file:///${j.transcriptPath})`);
      }
    } else if (j.transcriptPath) {
      const srcTag = j.transcriptSource === "embedded" ? "內嵌軟字幕" : `本地 CPU 聽寫 (${j.transcriptSource || "ASR"})`;
      lines.push(`- 精簡時間軸逐字稿 (${srcTag} · ${(j.transcriptChars || 0).toLocaleString()} 字)：[📝 transcript.txt](file:///${j.transcriptPath})`);
    }
    if (j.ocrPath && j.ocrChars > 0) {
      if (j.ocrInImg && !isLocalMode()) {
        lines.push(`- 畫面 OCR 校正表（${j.ocrLabel || "RapidOCR PP-OCRv6"}）：已直接併入上方逐字稿壓縮圖末尾（0 額外 tok），原始純文字備份：[🔤 ocr_glossary.txt](file:///${j.ocrPath})`);
      } else {
        lines.push(`- 畫面 OCR 校正表（${j.ocrLabel || "RapidOCR PP-OCRv6"} · ~${j.ocrEstTokens || 0} tok）：[🔤 ocr_glossary.txt](file:///${j.ocrPath})`);
      }
    }
    if (j.audioPath) {
      lines.push(`- 輕量單聲道音軌：[🔊 audio.m4a](file:///${j.audioPath})`);
    }
    const ocrHint = j.ocrPath && j.ocrChars > 0
      ? "凡專有名詞、工具名、版本號、路徑與畫面 OCR 衝突時，一律以畫面 OCR 拼字為準；"
      : "";
    lines.push(
      `- 處理提示：以上看片包已由前端預處理就緒，請直接以 \`read_file\` 檢視上方「總覽畫面」與「逐字稿${j.txt2pngPages?.length && !isLocalMode() ? "壓縮圖" : "純文字"}」${j.ocrPath && (!j.ocrInImg || isLocalMode()) ? "及「畫面 OCR 校正表」" : ""}，無須重跑 \`video-pack\`、\`video-asr\` 或 \`video-ocr\`；${ocrHint}若需辨識特定秒數細小文字，再對原始影片呼叫 \`agy_webui/media_prep.py video-frame --at <秒數> --crop <區域>\`。`
    );
    return `[🛡️ 影片預處理就緒｜${it.name}]\n${lines.join("\n")}\n[/🛡️]`;
  }

  function getItemState(id) {
    return items.get(Number(id)) || null;
  }

  function serializeItemById(id) {
    const it = items.get(Number(id));
    if (!it || !it.path) return "";
    return serializeReadyVideoBlock(it);
  }

  function handleSse(msg) {
    if (!msg || msg.type !== "video_prep_update") return false;
    if (msg.payload) applyJobSnapshot(msg.payload);
    return true;
  }

  // Close popover on outside click or Escape
  document.addEventListener("click", (e) => {
    if (!openPopoverItemId) return;
    if (!e.target.closest("#videoPrepPopover") && !e.target.closest(".rich-video-chip")) {
      closePopover();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openPopoverItemId) closePopover();
  });
  window.addEventListener("resize", () => {
    if (!openPopoverItemId) return;
    positionPopover(getChipEl(openPopoverItemId));
  });

  // Catch Backspace/Delete removal even after a video chip already reached "ready"
  $id("input")?.addEventListener("input", () => {
    if (items.size > 0) pruneDetachedChips();
  });

  // Clean up unsent _vprep temp dirs if the user closes or refreshes the tab before sending
  window.addEventListener("pagehide", () => {
    if (items.size === 0) return;
    for (const it of items.values()) {
      if (it.jobId) {
        cancelJobOnServer(it.jobId, { keepalive: true });
        it.jobId = "";
      }
    }
  });

  window.VideoPrepUI = {
    addVideoFile,
    getItemState,
    serializeItemById,
    hasItems: () => items.size > 0,
    cancelAllRunning,
    clearAll,
    handleSse,
    pruneDetachedChips,
    openPopoverForId: (id) => togglePopover(Number(id)),
    openPopoverForFirst: () => {
      const first = items.values().next().value;
      if (first) togglePopover(first.id);
    },
  };
})();
