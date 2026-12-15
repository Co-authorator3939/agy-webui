/* ============================================================================
 * AGY WebUI · System Ops, Environment Topology & 24h Blackout Timeline (0-Token)
 * ============================================================================ */
(function () {
  "use strict";

  const $id = (id) => document.getElementById(id);

  const esc = window.AgyCommon.escHtml;

  function fmtTok(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(n);
  }

  let lastOverview = null;
  let loading = false;

  async function load(forceMsg, forceProbe = false) {
    if (loading) return;
    loading = true;
    const statusEl = $id("opsStatusSub");
    if (statusEl) statusEl.textContent = forceMsg || "正在即時探測 5 大環境節點與排程時間軸（0 雲端 Token）…";
    try {
      const data = await window.api(forceProbe ? "/api/ops/overview?force=1" : "/api/ops/overview");
      lastOverview = data;
      render(data);
    } catch (err) {
      if (statusEl) statusEl.textContent = "載入失敗：" + (err.message || err);
    } finally {
      loading = false;
    }
  }

  async function runAuditNow() {
    const btn = $id("opsAuditBtn");
    const statusEl = $id("opsStatusSub");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 巡檢中…";
    }
    if (statusEl) statusEl.textContent = "正在執行 0-Token 完整系統審查與安全維護…";
    try {
      const res = await window.api("/api/ops/audit", { autoRotate: true });
      if (res && res.overview) {
        lastOverview = res.overview;
        render(res.overview);
      } else {
        await load();
      }
      if (res && res.file) {
        await openAuditReport(res.file);
      }
      if (statusEl && res && res.status) {
        statusEl.textContent = "✅ " + res.status;
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = "❌ 巡檢失敗：" + (err.message || err);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "🔧 立即 0-Token 巡檢";
      }
    }
  }

  async function openAuditReport(filename) {
    const box = $id("opsReportPreview");
    const titleEl = $id("opsReportTitle");
    if (!box) return;
    if (titleEl) titleEl.textContent = "📄 " + filename;
    box.textContent = "讀取報告中…";
    try {
      const res = await window.api("/api/reports/read?file=" + encodeURIComponent(filename));
      box.textContent = res.content || "(空白報告)";
    } catch (err) {
      box.textContent = "無法讀取報告：" + (err.message || err);
    }
  }

  function render(data) {
    if (!data || !data.ok) return;

    // 1. Header badge & blackout countdown
    const badge = $id("opsOverallBadge");
    const statusEl = $id("opsStatusSub");
    const blkPill = $id("opsBlackoutPill");
    const overallMap = {
      ok: ["✅ 全系統綠燈健康", "ops-badge-ok"],
      warn: ["⚠️ 有待關注項目", "ops-badge-warn"],
      degraded: ["❌ 部分節點離線", "ops-badge-down"],
    };
    const [bText, bCls] = overallMap[data.overall] || overallMap.warn;
    if (badge) {
      badge.textContent = bText;
      badge.className = "ops-badge " + bCls;
    }
    if (statusEl) {
      statusEl.textContent = `更新時間：${data.generatedAt} ｜ 偵測提醒：${(data.issues || []).length} 項 ｜ 0 雲端 Token`;
    }
    if (blkPill) {
      const blk = data.blackout || {};
      const nextQuiet = blk.nextQuietWindow || blk.quietWindow || blk.nextDsh;
      if (blk.active) {
        blkPill.className = "ops-blk-pill active";
        blkPill.textContent = `🔒 避讓時段中：${blk.active.label}（剩 ${blk.active.remainingMins} 分鐘）`;
      } else if (nextQuiet) {
        const hrs = Math.floor(nextQuiet.inMins / 60);
        const mins = nextQuiet.inMins % 60;
        const eta = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
        blkPill.className = "ops-blk-pill clear";
        blkPill.textContent = `✅ 本地 GPU 開放中 · 距下段避讓時段 (${nextQuiet.range}) 還有 ${eta}`;
      }
    }

    // 2. 5 Environment Topology Cards
    const nodesEl = $id("opsNodesGrid");
    if (nodesEl) {
      const stLabel = { ok: "在線", warn: "注意", down: "離線", idle: "待機" };
      nodesEl.innerHTML = (data.nodes || [])
        .map((n) => {
          const ms = n.latencyMs > 0 ? `${n.latencyMs}ms` : "local";
          return `
            <div class="ops-node-card state-${esc(n.state)}">
              <div class="ops-node-top">
                <span class="ops-dot dot-${esc(n.state)}"></span>
                <span class="ops-node-name">${esc(n.name)}</span>
                <span class="ops-node-pill state-${esc(n.state)}">${esc(stLabel[n.state] || n.state)} · ${esc(ms)}</span>
              </div>
              <div class="ops-node-ep">${esc(n.endpoint)}</div>
              <div class="ops-node-detail">${esc(n.detail)}</div>
            </div>
          `;
        })
        .join("");
    }

    // 3. Issues Banner (if any)
    const issuesEl = $id("opsIssuesBox");
    if (issuesEl) {
      const iss = data.issues || [];
      if (!iss.length) {
        issuesEl.style.display = "none";
      } else {
        issuesEl.style.display = "block";
        issuesEl.innerHTML =
          `<div class="ops-issues-title">⚠️ 目前偵測到 ${iss.length} 項提醒</div>` +
          iss.map((x) => `<div class="ops-issue-row">• ${esc(x)}</div>`).join("");
      }
    }

    // 4. 24h Schedule × Blackout Timeline
    renderTimeline(data.timeline || {});

    // 5. Token Savings & Quota Panel
    renderSavings(data.savings || {}, data.timeline || {});

    // 6. Storage & Process Guard
    renderStorage(data.storage || []);
    renderProcesses(data.processes || {});

    // 7. Audit Reports List
    const repList = $id("opsAuditList");
    if (repList) {
      const audits = data.recentAudits || [];
      if (!audits.length) {
        repList.innerHTML = `<div class="ops-empty">尚無巡檢報告，點擊上方「🔧 立即 0-Token 巡檢」即可生成第一份。</div>`;
      } else {
        repList.innerHTML = audits
          .map(
            (r) => `
            <button type="button" class="ops-report-item" data-file="${esc(r.file)}">
              <span>📄 ${esc(r.file)}</span>
              <span class="ops-report-meta">${esc(r.modifiedAt)} · ${esc(r.humanSize)}</span>
            </button>
          `
          )
          .join("");
        repList.querySelectorAll(".ops-report-item").forEach((btn) => {
          btn.onclick = () => openAuditReport(btn.dataset.file);
        });
      }
    }
  }

  function renderTimeline(tl) {
    const bar = $id("opsTimelineTrack");
    const list = $id("opsTimelineList");
    const sub = $id("opsTimelineSub");
    if (sub) {
      const cf = (tl.conflicts || []).length;
      sub.textContent = `啟用 ${tl.enabledCount || 0} 條排程（${tl.zeroQuotaCount || 0} 條 0 雲端額度）· 避讓時段衝突：${cf} 條 · 現在 ${tl.nowStr || ""}`;
    }
    if (bar) {
      const segs = (tl.blackouts || [])
        .map((b) => {
          const left = (b.startMins / 1440) * 100;
          const width = Math.max(0.6, ((b.endMins - b.startMins) / 1440) * 100);
          const cls = (b.kind === "dsh" || b.kind === "quiet") ? "ops-tl-blk-dsh" : "ops-tl-blk-agy";
          return `<div class="${cls}" style="left:${left.toFixed(2)}%; width:${width.toFixed(2)}%" title="${esc(b.range + " " + b.label)}"></div>`;
        })
        .join("");

      const markers = (tl.tasks || [])
        .filter((t) => t.enabled)
        .map((t) => {
          const left = (t.mins / 1440) * 100;
          const cls = t.conflict
            ? "ops-tl-dot conflict"
            : t.zeroCloudQuota
            ? "ops-tl-dot zero"
            : "ops-tl-dot cloud";
          const tip = `${t.time} ${t.name} [${t.model}]${t.conflict ? " — " + t.conflict : ""}`;
          return `<div class="${cls}" style="left:${left.toFixed(2)}%" title="${esc(tip)}"></div>`;
        })
        .join("");

      const nowPct = ((tl.nowMins || 0) / 1440) * 100;
      const nowLine = `<div class="ops-tl-now" style="left:${nowPct.toFixed(2)}%" title="現在時間 ${esc(tl.nowStr || "")}"></div>`;
      bar.innerHTML = segs + markers + nowLine;
    }

    if (list) {
      list.innerHTML = (tl.tasks || [])
        .map((t) => {
          const cls = !t.enabled ? "disabled" : t.conflict ? "conflict" : t.zeroCloudQuota ? "zero" : "cloud";
          const tag = !t.enabled
            ? "已停用"
            : t.conflict
            ? "⚠️ 撞避讓時段"
            : t.zeroCloudQuota
            ? "🏠 0 雲端額度"
            : "☁️ 雲端池";
          return `
            <div class="ops-tl-row ${cls}">
              <span class="ops-tl-time">${esc(t.time)}</span>
              <span class="ops-tl-name">${esc(t.name)}</span>
              <span class="ops-tl-model">${esc(t.model || "-")}</span>
              <span class="ops-tl-tag ${cls}">${esc(tag)}</span>
            </div>
          `;
        })
        .join("");
    }
  }

  function renderSavings(sav, tl) {
    const box = $id("opsSavingsBox");
    if (!box) return;
    const poolsHtml = (sav.quotaPools || [])
      .map((p) => {
        const wk = typeof p.remainingPct === "number" ? p.remainingPct : (typeof p.weeklyPct === "number" ? p.weeklyPct : null);
        const pct = wk !== null ? Math.max(0, Math.min(100, wk)) : 0;
        const barCls = wk !== null && wk < 40 ? "warn" : "ok";
        const name = (p.emoji ? p.emoji + " " : "") + (p.title || p.label || p.pool || "");
        const bl = p.baseline || {};
        const blTag = bl.status === "shrink_alert"
          ? ` · 🚨 ${bl.deltaPct}%`
          : bl.status === "early_watch"
          ? ` · 👀 觀察(${bl.deltaPct}%)`
          : "";
        return `
          <div class="ops-quota-row">
            <div class="ops-quota-head">
              <span>${esc(name)}</span>
              <span>${wk !== null ? `週剩 ${wk.toFixed(1)}%${esc(blTag)}` : "—"}</span>
            </div>
            <div class="ops-bar-track"><div class="ops-bar-fill ${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
          </div>
        `;
      })
      .join("");

    const tipsHtml = (sav.tips || []).map((t) => `<div class="ops-tip-item">${esc(t)}</div>`).join("");

    box.innerHTML = `
      <div class="ops-kpi-mini-grid">
        <div class="ops-kpi-mini">
          <div class="ops-kpi-lbl">7天快取命中</div>
          <div class="ops-kpi-val">${esc(sav.cacheHitPct ?? 0)}%</div>
        </div>
        <div class="ops-kpi-mini">
          <div class="ops-kpi-lbl">本地模型 0額度扛量</div>
          <div class="ops-kpi-val">${esc(fmtTok(sav.localTotalTokens || 0))}</div>
        </div>
        <div class="ops-kpi-mini">
          <div class="ops-kpi-lbl">0額度排程比</div>
          <div class="ops-kpi-val">${esc(tl.zeroQuotaCount || 0)} / ${esc(tl.enabledCount || 0)}</div>
        </div>
      </div>
      ${poolsHtml ? `<div class="ops-quota-list">${poolsHtml}</div>` : ""}
      <div class="ops-tips-list">${tipsHtml}</div>
    `;
  }

  function renderStorage(rows) {
    const tbody = $id("opsStorageBody");
    if (!tbody) return;
    const friendlyMap = {
      "auto_approve_log.jsonl": "自動放行紀錄",
      "MEMORY.md": "長期記憶索引",
      "data/uploads": "對話圖片與附件",
      "data/reports": "早報與巡檢報告",
      "strata_benchmark": "本地 GPU 壓測歸檔",
    };
    tbody.innerHTML = rows
      .map((r) => {
        const st = r.status === "ok" ? "✅ 正常" : r.status === "warn" ? "⚠️ 偏大" : "—";
        const cn = friendlyMap[r.label] ? `<div style="font-size:11.5px;color:#e2e8f0;font-weight:600">${esc(friendlyMap[r.label])}</div>` : "";
        return `
          <tr>
            <td>${cn}<code style="font-size:10.5px;color:#94a3b8">${esc(r.label)}</code></td>
            <td style="text-align:right; font-family:Consolas,monospace">${esc(r.humanSize)}</td>
            <td style="text-align:right">${esc(r.files)}</td>
            <td>${esc(st)}</td>
            <td class="ops-muted">${esc(r.note)}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderProcesses(pinfo) {
    const box = $id("opsProcBox");
    if (!box) return;
    const procs = pinfo.processes || [];
    const warns = pinfo.warnings || [];
    const warnHtml = warns.map((w) => `<div class="ops-proc-warn">⚠️ ${esc(w)}</div>`).join("");
    const rowsHtml = procs.length
      ? procs
          .map(
            (p) => `
            <div class="ops-proc-row">
              <span class="ops-proc-pid">PID ${esc(p.pid)}</span>
              <span class="ops-proc-role">${esc(p.role)}</span>
            </div>
          `
          )
          .join("")
      : `<div class="ops-empty">未偵測到背景 Python 行程</div>`;
    box.innerHTML = warnHtml + rowsHtml;
  }

  function init() {
    $id("opsRefreshBtn")?.addEventListener("click", () => load("正在重新探測 5 大節點…", true));
    $id("opsAuditBtn")?.addEventListener("click", runAuditNow);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.OpsUI = { load, runAuditNow, openAuditReport };
})();
