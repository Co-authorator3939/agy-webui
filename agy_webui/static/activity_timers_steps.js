/* ============================================================================
 * AGY WebUI — Activity Timers & Live Execution Steps Engine
 * Extracted from agy_webui/index.html (L1894-L2850)
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const TURN_TIMER_STORE_KEY = "agy_turn_timers_v1";
  let _uiBound = false;

  const escHtml = window.AgyCommon.escHtml;

  function fmtDur(ms) {
    if (typeof window.fmtDurCompact === "function") return window.fmtDurCompact(ms);
    const n = Math.max(0, Number(ms || 0));
    if (n < 1000) return `${Math.round(n)}ms`;
    const s = n / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return `${m}m${r}s`;
  }

  function parseToolWaitInfo(tc) {
    let inp = tc?.rawInput ?? tc?.input ?? tc?.arguments ?? null;
    if (typeof inp === "string") {
      try { inp = JSON.parse(inp); } catch { inp = { _raw: inp }; }
    }
    const obj = inp && typeof inp === "object" ? inp : {};
    const rawTitle = String(tc?.title || tc?.name || tc?.toolName || "").replace(/\s+/g, " ").trim();
    const titleLow = rawTitle.toLowerCase();
    const outText = tc && typeof window.extractToolOutputText === "function" ? window.extractToolOutputText(tc) : "";

    let maxWaitMs = 0;
    let notifyTimeoutMs = 0;
    let isSchedule = false;
    let isDaemon = Boolean(obj.IsDaemon);
    let kind = "tool";
    let icon = "🔧";
    let kindLabel = "工具執行";
    let summary = rawTitle || "工具執行";
    let command = "";
    const detailLines = [];

    const cleanOneLine = (v, lim = 160) => {
      const s = String(v || "").replace(/\s+/g, " ").trim();
      return s.length > lim ? s.slice(0, lim) + "…" : s;
    };
    const baseName = (p) => {
      const s = String(p || "").trim();
      if (!s) return "";
      const parts = s.split(/[\\/]/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : s;
    };

    if (obj.DurationSeconds && Number(obj.DurationSeconds) > 0) {
      maxWaitMs = Number(obj.DurationSeconds) * 1000;
      isSchedule = true;
      kind = "schedule";
      icon = "⏰";
      kindLabel = "排程計時";
      summary = cleanOneLine(obj.Prompt || rawTitle || "排程計時", 120);
      detailLines.push({ k: "倒數時間", v: fmtSec(maxWaitMs) });
      if (obj.TimerCondition && obj.TimerCondition !== "never") {
        detailLines.push({ k: "提前喚醒", v: String(obj.TimerCondition) });
      }
      if (obj.Prompt) detailLines.push({ k: "喚醒任務", v: cleanOneLine(obj.Prompt, 240) });
    } else if (obj.CronExpression) {
      isSchedule = true;
      kind = "schedule";
      icon = "🗓️";
      kindLabel = "週期排程";
      summary = cleanOneLine(obj.Prompt || rawTitle || `Cron: ${obj.CronExpression}`, 120);
      detailLines.push({ k: "排程規則", v: String(obj.CronExpression) });
      if (obj.IsDaemon) detailLines.push({ k: "模式", v: "常駐排程" });
      if (obj.Prompt) detailLines.push({ k: "喚醒任務", v: cleanOneLine(obj.Prompt, 240) });
    } else if (obj.CommandLine) {
      kind = "cmd";
      icon = "💻";
      kindLabel = "終端指令";
      command = String(obj.CommandLine).trim();
      summary = cleanOneLine(obj.toolSummary || rawTitle || command, 120);
      if (obj.WaitMsBeforeAsync && Number(obj.WaitMsBeforeAsync) > 0) {
        maxWaitMs = Number(obj.WaitMsBeforeAsync);
      } else {
        const tm = command.match(/--timeout\s+(\d+)/i);
        if (tm) maxWaitMs = Number(tm[1]) * 1000;
      }
      if (obj.NotificationTimeoutSeconds && Number(obj.NotificationTimeoutSeconds) > 0) {
        notifyTimeoutMs = Number(obj.NotificationTimeoutSeconds) * 1000;
        detailLines.push({ k: "逾時通知", v: fmtSec(notifyTimeoutMs) });
      }
      if (isDaemon) detailLines.push({ k: "背景模式", v: "常駐背景服務 (IsDaemon)" });
    } else if (obj.Role || obj.TypeName || titleLow.includes("subagent")) {
      kind = "subagent";
      icon = "🤖";
      kindLabel = "子代理任務";
      const roleStr = [obj.Role, obj.TypeName].filter(Boolean).join(" · ");
      summary = cleanOneLine(roleStr || rawTitle || "背景子代理", 120);
      if (obj.Role) detailLines.push({ k: "角色", v: String(obj.Role) });
      if (obj.TypeName) detailLines.push({ k: "類型", v: String(obj.TypeName) });
      if (obj.Model && obj.Model !== "inherit") detailLines.push({ k: "模型", v: String(obj.Model) });
      if (obj.Prompt) detailLines.push({ k: "指派目標", v: cleanOneLine(obj.Prompt, 240) });
    } else if (obj.Action && (obj.TaskId || titleLow.includes("manage_task"))) {
      kind = "task";
      icon = "🗂️";
      kindLabel = "背景任務";
      summary = cleanOneLine(`${obj.Action}${obj.TaskId ? ` (${obj.TaskId})` : ""}`, 120);
      detailLines.push({ k: "動作", v: String(obj.Action) });
      if (obj.TaskId) detailLines.push({ k: "任務 ID", v: String(obj.TaskId) });
    } else if (obj.ServerName || obj.ToolName || titleLow.includes("mcp")) {
      kind = "mcp";
      icon = "🔌";
      kindLabel = "MCP 工具";
      summary = cleanOneLine([obj.ServerName, obj.ToolName].filter(Boolean).join(" / ") || rawTitle || "MCP 工具", 120);
      if (obj.ServerName) detailLines.push({ k: "服務", v: String(obj.ServerName) });
      if (obj.ToolName) detailLines.push({ k: "工具", v: String(obj.ToolName) });
      if (obj.Arguments && typeof obj.Arguments === "object") {
        const argHint = obj.Arguments.question || obj.Arguments.path || obj.Arguments.prompt || "";
        if (argHint) detailLines.push({ k: "內容", v: cleanOneLine(argHint, 220) });
      }
    } else if (obj.Script || obj.ScriptPath || titleLow.includes("workflow")) {
      kind = "workflow";
      icon = "⚙️";
      kindLabel = "工作流腳本";
      summary = cleanOneLine(obj.Description || baseName(obj.ScriptPath) || rawTitle || "工作流執行", 120);
      if (obj.WaitMsBeforeAsync && Number(obj.WaitMsBeforeAsync) > 0) maxWaitMs = Number(obj.WaitMsBeforeAsync);
      if (obj.ScriptPath) detailLines.push({ k: "腳本", v: String(obj.ScriptPath) });
      if (obj.Cwd) detailLines.push({ k: "目錄", v: String(obj.Cwd) });
    } else if (obj.Path) {
      kind = "file";
      icon = "📄";
      kindLabel = titleLow.includes("edit") ? "編輯檔案" : titleLow.includes("write") ? "寫入檔案" : "讀取檔案";
      const bn = baseName(obj.Path);
      const range = (obj.StartLine || obj.EndLine) ? ` (L${obj.StartLine || 1}–${obj.EndLine || "end"})` : "";
      summary = cleanOneLine(`${bn}${range}` || rawTitle, 120);
      detailLines.push({ k: "路徑", v: String(obj.Path) });
      if (range) detailLines.push({ k: "行號", v: range.trim() });
    } else if (obj.query) {
      kind = "web";
      icon = "🌐";
      kindLabel = "網路搜尋";
      summary = cleanOneLine(obj.query, 120);
      detailLines.push({ k: "查詢", v: cleanOneLine(obj.query, 220) });
      if (obj.domain) detailLines.push({ k: "優先網域", v: String(obj.domain) });
    } else {
      if (obj.WaitMsBeforeAsync && Number(obj.WaitMsBeforeAsync) > 0) {
        maxWaitMs = Number(obj.WaitMsBeforeAsync);
      } else if (obj.timeout && Number(obj.timeout) > 0 && Number(obj.timeout) <= 3600) {
        maxWaitMs = Number(obj.timeout) * 1000;
      }
      summary = cleanOneLine(obj.toolSummary || obj.Description || rawTitle || "工具執行", 120);
      if (obj._raw) {
        detailLines.push({ k: "參數", v: cleanOneLine(obj._raw, 220) });
      } else {
        const keys = Object.keys(obj).filter((k) => !k.startsWith("_")).slice(0, 4);
        for (const k of keys) {
          const val = typeof obj[k] === "string" ? obj[k] : JSON.stringify(obj[k]);
          if (val) detailLines.push({ k, v: cleanOneLine(val, 160) });
        }
      }
    }

    let outputPreview = "";
    if (outText) {
      const trimmed = outText.trim();
      if (trimmed) {
        const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
        const tail = lines.slice(-4).join("\n");
        outputPreview = tail.length > 360 ? "…" + tail.slice(-360) : tail;
      }
    }

    return {
      kind,
      icon,
      kindLabel,
      title: rawTitle || summary,
      summary,
      command,
      detailLines,
      maxWaitMs,
      notifyTimeoutMs,
      isSchedule,
      isDaemon,
      outputPreview,
      rawOutFull: outText || "",
      rawInputObj: obj,
    };
  }

  function upsertActivityBgTaskFromDoneTool(tid, info, status, startedAt, now = Date.now()) {
    const act = window.state?.activity;
    if (!act || !info) return;
    const out = String(info.rawOutFull || "");
    const outLow = out.toLowerCase();

    // If manage_task killed a background task, mark/remove it from bgTasks
    if (info.kind === "task" && String(info.rawInputObj?.Action || "").toLowerCase() === "kill" && info.rawInputObj?.TaskId) {
      const killedId = String(info.rawInputObj.TaskId).toLowerCase();
      const mShort = killedId.match(/task-\d+/i);
      const shortId = mShort ? mShort[0].toLowerCase() : "";
      for (const [k, bt] of act.bgTasks.entries()) {
        const btTid = String(bt.taskId || "").toLowerCase();
        const kLow = String(k || "").toLowerCase();
        if (
          btTid === killedId ||
          kLow === `task:${killedId}` ||
          (shortId && (btTid.includes(shortId) || kLow.includes(shortId)))
        ) {
          act.bgTasks.delete(k);
        }
      }
      return;
    }

    if (status === "failed" || status === "cancelled" || status === "canceled") {
      for (const [k, bt] of act.bgTasks.entries()) {
        if (bt.toolCallId && bt.toolCallId === tid) {
          act.bgTasks.delete(k);
        }
      }
      return;
    }

    if (status !== "completed") return;

    // 1) Schedule timer / cron started in background
    if (info.isSchedule && (info.maxWaitMs > 0 || info.rawInputObj?.CronExpression)) {
      const key = `sched:${tid}`;
      act.bgTasks.set(key, {
        key,
        toolCallId: tid,
        kind: "schedule",
        icon: info.icon || "⏰",
        kindLabel: info.kindLabel || "背景排程",
        title: info.title || info.summary,
        summary: info.summary,
        command: "",
        detailLines: info.detailLines || [],
        taskId: "",
        startedAt: startedAt || now,
        endsAt: info.maxWaitMs > 0 ? (now + info.maxWaitMs) : 0,
        totalMs: info.maxWaitMs || 0,
        isDaemon: Boolean(info.isDaemon),
        status: "running",
        reason: info.maxWaitMs > 0 ? "背景倒數計時中，時間到將自動喚醒處理" : "背景週期排程已啟動",
        outputPreview: info.outputPreview || "",
      });
      return;
    }

    // 2) Command moved to background (WaitMsBeforeAsync exceeded or daemon)
    const alreadyExited = /command exited with code\s+-?\d+/i.test(out);
    const looksBgCmd =
      info.kind === "cmd" &&
      !alreadyExited &&
      (info.isDaemon ||
        outLow.includes("running in the background") ||
        outLow.includes("running in background") ||
        outLow.includes("running as a background task") ||
        outLow.includes("continued running") ||
        /tool is running as a background task with task id\s*[:=]\s*[\w\/-]+/i.test(out));
    if (looksBgCmd) {
      const tm = out.match(/task[\s_-]?id\s*[:=]\s*([a-zA-Z0-9._\/-]+)/i);
      const taskId = tm ? tm[1] : "";
      const key = taskId ? `task:${taskId}` : `cmd:${tid}`;
      act.bgTasks.set(key, {
        key,
        toolCallId: tid,
        kind: "cmd",
        icon: "💻",
        kindLabel: info.isDaemon ? "常駐背景服務" : "背景終端指令",
        title: info.title || info.summary,
        summary: info.summary,
        command: info.command || "",
        detailLines: [
          ...(taskId ? [{ k: "任務 ID", v: taskId }] : []),
          ...(info.detailLines || []),
        ],
        taskId,
        startedAt: startedAt || now,
        endsAt: 0,
        totalMs: 0,
        isDaemon: Boolean(info.isDaemon),
        status: "running",
        reason: info.isDaemon
          ? "已於背景常駐執行（不阻塞主對話）"
          : `同步等待已滿，已轉為背景任務持續執行${taskId ? `（ID: ${taskId}）` : ""}`,
        outputPreview: info.outputPreview || "",
      });
      return;
    }

    // 3) Background subagent launched
    if (info.kind === "subagent") {
      const cm = out.match(/conversation[_ ]?id\s*[:=]\s*([a-zA-Z0-9._-]+)/i);
      const convId = cm ? cm[1] : "";
      const key = convId ? `sub:${convId}` : `sub:${tid}`;
      act.bgTasks.set(key, {
        key,
        toolCallId: tid,
        kind: "subagent",
        icon: "🤖",
        kindLabel: "背景子代理",
        title: info.title || info.summary,
        summary: info.summary,
        command: "",
        detailLines: [
          ...(convId ? [{ k: "子代理對話", v: convId.slice(0, 12) + "…" }] : []),
          ...(info.detailLines || []),
        ],
        taskId: convId,
        startedAt: startedAt || now,
        endsAt: 0,
        totalMs: 0,
        isDaemon: false,
        status: "running",
        reason: "已於背景啟動子代理，完成後將自動回報主對話",
        outputPreview: info.outputPreview || "",
      });
    }
  }

  function recordRecentTool(tid, entry) {
    const act = window.state?.activity;
    if (!act) return;
    const idx = act.recentTools.findIndex((x) => x.id === tid);
    if (idx >= 0) act.recentTools[idx] = entry;
    else act.recentTools.push(entry);
    if (act.recentTools.length > 24) {
      act.recentTools = act.recentTools.slice(-24);
    }
  }

  function fmtSec(ms) {
    const s = Math.max(0, ms) / 1000;
    if (s < 60) return s.toFixed(1) + "s";
    const m = Math.floor(s / 60);
    const rem = Math.floor(s % 60);
    return `${m}m ${String(rem).padStart(2, "0")}s`;
  }

  function fmtSecShort(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${String(s).padStart(2, "0")}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m${String(rem).padStart(2, "0")}s`;
  }

  function persistTurnTimers(sid, force = false) {
    const appState = window.state;
    const targetSid = sid !== undefined ? sid : appState?.sessionId;
    if (!targetSid || !appState?.busy || !appState.activity) return;
    const act = appState.activity;
    const now = Date.now();
    if (!force && now - (act.lastPersistAt || 0) < 900) return;
    act.lastPersistAt = now;
    try {
      const raw = sessionStorage.getItem(TURN_TIMER_STORE_KEY);
      const map = raw ? JSON.parse(raw) : {};
      map[targetSid] = {
        turnStartAt: act.turnStartAt,
        firstSignalAt: act.firstSignalAt,
        lastEventAt: act.lastEventAt,
        phaseStartAt: act.phaseStartAt,
        phase: act.phase,
        initMs: Math.round(act.initMs),
        thoughtMs: Math.round(act.thoughtMs),
        toolMs: Math.round(act.toolMs),
        streamMs: Math.round(act.streamMs),
        otherMs: Math.round(act.otherMs),
        pendingOtherMs: Math.round(act.pendingOtherMs),
        savedAt: now,
      };
      const keys = Object.keys(map);
      if (keys.length > 20) {
        keys.sort((a, b) => (map[a]?.savedAt || 0) - (map[b]?.savedAt || 0));
        for (const k of keys.slice(0, keys.length - 20)) delete map[k];
      }
      sessionStorage.setItem(TURN_TIMER_STORE_KEY, JSON.stringify(map));
    } catch {}
  }

  function clearPersistedTurnTimers(sid) {
    const targetSid = sid !== undefined ? sid : window.state?.sessionId;
    if (!targetSid) return;
    try {
      const raw = sessionStorage.getItem(TURN_TIMER_STORE_KEY);
      if (!raw) return;
      const map = JSON.parse(raw);
      if (map && targetSid in map) {
        delete map[targetSid];
        sessionStorage.setItem(TURN_TIMER_STORE_KEY, JSON.stringify(map));
      }
    } catch {}
  }

  function restorePersistedTurnTimers(sid, expectedStartMs, now = Date.now()) {
    const act = window.state?.activity;
    if (!sid || !act) return false;
    try {
      const raw = sessionStorage.getItem(TURN_TIMER_STORE_KEY);
      if (!raw) return false;
      const map = JSON.parse(raw);
      const saved = map?.[sid];
      if (!saved || !saved.turnStartAt) return false;
      if (expectedStartMs > 0 && Math.abs(saved.turnStartAt - expectedStartMs) > 15000) return false;
      if (now - (saved.savedAt || 0) > 3600 * 1000) return false;
      act.turnStartAt = expectedStartMs > 0 ? Math.min(expectedStartMs, saved.turnStartAt) : saved.turnStartAt;
      act.firstSignalAt = saved.firstSignalAt || 0;
      act.lastEventAt = saved.lastEventAt || saved.savedAt || act.turnStartAt;
      act.phaseStartAt = saved.phaseStartAt || act.lastEventAt;
      act.initMs = Math.max(0, Number(saved.initMs || 0));
      act.thoughtMs = Math.max(0, Number(saved.thoughtMs || 0));
      act.toolMs = Math.max(0, Number(saved.toolMs || 0));
      act.streamMs = Math.max(0, Number(saved.streamMs || 0));
      act.otherMs = Math.max(0, Number(saved.otherMs || 0));
      act.pendingOtherMs = Math.max(0, Number(saved.pendingOtherMs || 0));
      act.phase = act.activeTools.size > 0 ? "tool" : (saved.phase || (act.firstSignalAt ? "waiting" : "init"));
      act.lastTickAt = saved.savedAt || now;
      tickActivityTimers(now);
      return true;
    } catch {
      return false;
    }
  }

  function hydrateActivityFromLiveTurn(sid, lt, ltStartMs, now = Date.now()) {
    const act = window.state?.activity;
    if (!act) return;
    if (restorePersistedTurnTimers(sid, ltStartMs, now)) return;
    const normMs = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
    };
    const startAt = ltStartMs > 0 ? ltStartMs : now;
    const totalElapsed = Math.max(0, now - startAt);
    act.turnStartAt = startAt;
    act.lastTickAt = now;

    // Merge overlapping tool intervals for exact wall-clock tool time
    const toolIntervals = [];
    let latestEventMs = startAt;
    let earliestToolMs = 0;
    for (const tc of lt.tools || []) {
      const sa = normMs(tc.startedAt);
      const st = String(tc.status || "").toLowerCase();
      const isDone = st === "completed" || st === "failed" || st === "cancelled";
      let ea = normMs(tc.endedAt);
      if (!ea && isDone && sa > 0 && typeof tc.durationMs === "number") ea = sa + tc.durationMs;
      if (!ea && !isDone) ea = now;
      if (sa > 0) {
        if (!earliestToolMs || sa < earliestToolMs) earliestToolMs = sa;
        if (sa > latestEventMs) latestEventMs = sa;
        const endTs = Math.max(sa, ea || sa);
        if (endTs > latestEventMs) latestEventMs = endTs;
        toolIntervals.push([Math.max(startAt, sa), Math.min(now, endTs)]);
      } else if (typeof tc.durationMs === "number" && tc.durationMs > 0) {
        toolIntervals.push([startAt, Math.min(now, startAt + tc.durationMs)]);
      }
    }
    toolIntervals.sort((a, b) => a[0] - b[0]);
    const mergedTools = [];
    for (const iv of toolIntervals) {
      if (!mergedTools.length || iv[0] > mergedTools[mergedTools.length - 1][1]) {
        mergedTools.push([iv[0], iv[1]]);
      } else {
        mergedTools[mergedTools.length - 1][1] = Math.max(mergedTools[mergedTools.length - 1][1], iv[1]);
      }
    }
    let toolMs = 0;
    for (const [a, b] of mergedTools) toolMs += Math.max(0, b - a);

    let thoughtMs = 0;
    const hasAnySignal = Boolean((lt.tools && lt.tools.length) || (lt.timeline && lt.timeline.length) || lt.thoughts || lt.text);
    const timeline = Array.isArray(lt.timeline) ? lt.timeline : [];
    for (const seg of timeline) {
      if (seg.kind === "thought") {
        const sa = normMs(seg.startedAt);
        const ea = normMs(seg.endedAt);
        if (ea > latestEventMs) latestEventMs = ea;
        else if (sa > latestEventMs) latestEventMs = sa;
        if (typeof seg.durationMs === "number" && seg.durationMs > 0) {
          thoughtMs += seg.durationMs;
        } else if (sa > 0) {
          thoughtMs += Math.max(0, (ea || now) - sa);
        }
      }
    }

    if (!hasAnySignal) {
      act.firstSignalAt = 0;
      act.initMs = totalElapsed;
      act.thoughtMs = 0;
      act.toolMs = 0;
      act.streamMs = 0;
      act.otherMs = 0;
      act.pendingOtherMs = 0;
      act.phase = "init";
      act.lastEventAt = startAt;
      return;
    }

    act.firstSignalAt = Math.max(startAt, earliestToolMs > 0 && !timeline.some((s) => s.kind === "thought") ? earliestToolMs : startAt + 1);
    // Clamp thought + tool to totalElapsed; if first segment was a tool, credit pre-tool gap to initMs
    let initMs = 0;
    if (timeline.length && timeline[0].kind === "tool" && earliestToolMs > startAt) {
      initMs = Math.min(totalElapsed, earliestToolMs - startAt);
    }
    toolMs = Math.min(totalElapsed - initMs, toolMs);
    thoughtMs = Math.min(Math.max(0, totalElapsed - initMs - toolMs), thoughtMs);
    const remMs = Math.max(0, totalElapsed - initMs - toolMs - thoughtMs);

    const lastSeg = timeline.length ? timeline[timeline.length - 1] : null;
    let streamMs = 0;
    let otherMs = remMs;
    if (act.activeTools.size > 0) {
      act.phase = "tool";
    } else if (lastSeg && lastSeg.kind === "text") {
      act.phase = "streaming";
      streamMs = Math.min(remMs, Math.max(1000, Math.round((lt.text || "").length * 18)));
      otherMs = Math.max(0, remMs - streamMs);
    } else if (lastSeg && lastSeg.kind === "thought" && !lastSeg.endedAt) {
      act.phase = "thinking";
    } else {
      act.phase = "waiting";
    }

    act.initMs = initMs;
    act.thoughtMs = thoughtMs;
    act.toolMs = toolMs;
    act.streamMs = streamMs;
    act.otherMs = otherMs;
    act.pendingOtherMs = act.phase === "waiting" ? Math.max(0, now - latestEventMs) : 0;
    act.lastEventAt = Math.min(now, Math.max(startAt, latestEventMs));
    act.phaseStartAt = act.lastEventAt;
  }

  function tickActivityTimers(now = Date.now()) {
    const appState = window.state;
    const act = appState?.activity;
    if (!act) return;
    if (!appState.busy) {
      act.lastTickAt = now;
      return;
    }
    const prev = act.lastTickAt || act.turnStartAt || now;
    const dt = Math.max(0, now - prev);
    act.lastTickAt = now;
    if (dt <= 0) return;
    if (act.activeTools.size > 0 || act.phase === "tool") {
      act.toolMs += dt;
    } else if (!act.firstSignalAt || act.phase === "init") {
      act.initMs += dt;
    } else if (act.phase === "thinking") {
      act.thoughtMs += dt;
    } else if (act.phase === "streaming") {
      act.streamMs += dt;
    } else {
      act.otherMs += dt;
      act.pendingOtherMs += dt;
    }
  }

  function updateActivityTimerPills() {
    const appState = window.state;
    const act = appState?.activity;
    if (!act) return;
    const initEl = $("actInitTimer");
    const thinkEl = $("actThinkTimer");
    const toolEl = $("actToolTimer");
    const streamEl = $("actStreamTimer");
    const otherEl = $("actOtherTimer");
    const isToolNow = appState.busy && (act.activeTools.size > 0 || act.phase === "tool");
    const isInitNow = appState.busy && !isToolNow && (!act.firstSignalAt || act.phase === "init");
    const isThinkNow = appState.busy && !isToolNow && !isInitNow && act.phase === "thinking";
    const isStreamNow = appState.busy && !isToolNow && !isInitNow && act.phase === "streaming";
    const isOtherNow = appState.busy && !isToolNow && !isInitNow && !isThinkNow && !isStreamNow;
    const totalMs = Math.max(1, act.initMs + act.thoughtMs + act.toolMs + act.streamMs + act.otherMs);
    const pct = (ms) => `${Math.round((ms / totalMs) * 100)}%`;

    if (initEl) {
      initEl.textContent = `🚀 啟動 ${fmtSecShort(act.initMs)}`;
      initEl.classList.toggle("is-active", isInitNow);
      initEl.classList.toggle("is-nonzero", act.initMs >= 500);
      initEl.title = `初始冷/熱啟動（發話至首個訊號）：${fmtSec(act.initMs)}（佔 ${pct(act.initMs)}）`;
    }
    if (thinkEl) {
      thinkEl.textContent = `🧠 思考 ${fmtSecShort(act.thoughtMs)}`;
      thinkEl.classList.toggle("is-active", isThinkNow);
      thinkEl.classList.toggle("is-nonzero", act.thoughtMs >= 500);
      thinkEl.title = `思考累計耗時（含思考緩衝與串流）：${fmtSec(act.thoughtMs)}（佔 ${pct(act.thoughtMs)}）`;
    }
    if (toolEl) {
      toolEl.textContent = `🔧 工具 ${fmtSecShort(act.toolMs)}`;
      toolEl.classList.toggle("is-active", isToolNow);
      toolEl.classList.toggle("is-nonzero", act.toolMs >= 500);
      toolEl.title = `工具與指令執行累計耗時：${fmtSec(act.toolMs)}（佔 ${pct(act.toolMs)}）`;
    }
    if (streamEl) {
      streamEl.textContent = `✍️ 輸出 ${fmtSecShort(act.streamMs)}`;
      streamEl.classList.toggle("is-active", isStreamNow);
      streamEl.classList.toggle("is-nonzero", act.streamMs >= 500);
      streamEl.title = `正文回覆輸出累計耗時：${fmtSec(act.streamMs)}（佔 ${pct(act.streamMs)}）`;
    }
    if (otherEl) {
      otherEl.textContent = `⏳ 準備中 ${fmtSecShort(act.otherMs)}`;
      otherEl.classList.toggle("is-active", isOtherNow);
      otherEl.classList.toggle("is-nonzero", act.otherMs >= 500);
      otherEl.title = `模型準備下一步（讀工具結果 / 撰寫下一個工具參數，這段不會串流顯示）：${fmtSec(act.otherMs)}（佔 ${pct(act.otherMs)}）\n若稍後收到思考回報，當前等待段會自動轉入「思考」`;
    }
  }

  function normalizeLiveSteps(rawEntries) {
    if (!Array.isArray(rawEntries)) return [];
    const out = [];
    for (const item of rawEntries) {
      if (!item || typeof item !== "object") continue;
      const title = String(item.title || item.content || item.text || item.label || "").trim();
      if (!title) continue;
      const rawSt = String(item.status || "pending").trim().toLowerCase();
      let status = "pending";
      if (rawSt === "done" || rawSt === "completed" || rawSt === "complete" || rawSt === "success") status = "done";
      else if (rawSt === "in_progress" || rawSt === "running" || rawSt === "active" || rawSt === "working") status = "in_progress";
      else if (rawSt === "skipped" || rawSt === "skip") status = "skipped";
      else if (rawSt === "failed" || rawSt === "error" || rawSt === "cancelled") status = "failed";
      const toMs = (v) => {
        const n = Number(v || 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      };
      const stepObj = { title, status };
      const sa = toMs(item.startedAt);
      const ea = toMs(item.endedAt);
      const dm = Number(item.durationMs);
      if (sa > 0) stepObj.startedAt = sa;
      if (ea > 0) stepObj.endedAt = ea;
      if (Number.isFinite(dm) && dm >= 0 && item.durationMs !== undefined && item.durationMs !== null) {
        stepObj.durationMs = Math.round(dm);
      }
      out.push(stepObj);
    }
    return out.slice(0, 16);
  }

  function extractStepsFromToolUpdate(upd) {
    if (!upd || typeof upd !== "object") return null;
    const nameHint = String(upd.title || upd.name || upd.toolName || "").toLowerCase();
    const candidates = [upd.rawInput, upd.input, upd.arguments, upd.params];
    for (let cand of candidates) {
      if (!cand) continue;
      if (typeof cand === "string") {
        if (!cand.includes("steps") && !nameHint.includes("update_steps")) continue;
        try { cand = JSON.parse(cand); } catch { continue; }
      }
      if (cand && typeof cand === "object" && Array.isArray(cand.steps) && cand.steps.length) {
        if (nameHint.includes("step") || cand.steps.every((s) => s && typeof s === "object" && (s.title || s.content))) {
          return normalizeLiveSteps(cand.steps);
        }
      }
    }
    return null;
  }

  function renderLiveSteps(sid) {
    const appState = window.state;
    const dock = $("liveStepsDock");
    const chatEl = $("chat");
    if (!dock || !appState?.sessionSteps) return;
    const targetSid = sid !== undefined ? sid : appState.sessionId;
    const key = targetSid || "__default";
    const rec = appState.sessionSteps.get(key);
    if (!rec || !rec.steps || !rec.steps.length || rec.hidden) {
      dock.classList.remove("show");
      if (chatEl) chatEl.classList.remove("has-live-steps", "has-live-steps-mini");
      if (typeof window.updateScrollBottomBtn === "function") window.updateScrollBottomBtn();
      return;
    }
    const steps = rec.steps;
    const total = steps.length;
    const doneCnt = steps.filter((s) => s.status === "done").length;
    const skipCnt = steps.filter((s) => s.status === "skipped").length;
    const failCnt = steps.filter((s) => s.status === "failed").length;
    const finishedCnt = doneCnt + skipCnt;
    const pct = total > 0 ? Math.round((finishedCnt / total) * 100) : 0;

    dock.classList.add("show");
    dock.classList.toggle("is-collapsed", Boolean(appState.stepsCollapsed));
    dock.classList.toggle("has-fail", failCnt > 0);
    dock.classList.toggle("all-done", failCnt === 0 && finishedCnt === total);
    if (chatEl) {
      chatEl.classList.toggle("has-live-steps", !appState.stepsCollapsed);
      chatEl.classList.toggle("has-live-steps-mini", Boolean(appState.stepsCollapsed));
    }
    if (typeof window.updateScrollBottomBtn === "function") window.updateScrollBottomBtn();
    if (appState.chatAutoFollow && typeof window.scheduleAutoScroll === "function") window.scheduleAutoScroll();

    const cntEl = $("liveStepsCount");
    if (cntEl) cntEl.textContent = `${doneCnt}/${total} steps`;
    const extraEl = $("liveStepsExtra");
    if (extraEl) {
      const parts = [];
      if (skipCnt > 0) parts.push(`${skipCnt} 跳過`);
      if (failCnt > 0) parts.push(`${failCnt} 失敗`);
      extraEl.textContent = parts.length ? `· ${parts.join(" · ")}` : "";
      extraEl.style.display = parts.length ? "inline" : "none";
    }
    const barEl = $("liveStepsBar");
    if (barEl) barEl.style.width = `${pct}%`;
    const togEl = $("liveStepsToggleBtn");
    if (togEl) togEl.textContent = appState.stepsCollapsed ? "▴" : "▾";

    const bodyEl = $("liveStepsBody");
    if (bodyEl) {
      const labelMap = {
        done: ["✓", "已完成"],
        in_progress: ["●", "執行中"],
        pending: ["○", "待執行"],
        skipped: ["−", "已跳過"],
        failed: ["×", "失敗"],
      };
      const now = Date.now();
      bodyEl.innerHTML = steps
        .map((s) => {
          const [ic, badge] = labelMap[s.status] || labelMap.pending;
          let durHtml = "";
          let startAttr = "";
          if (s.status === "in_progress" && s.startedAt) {
            startAttr = ` data-started-at="${s.startedAt}"`;
            durHtml = `<span class="lsd-st-dur">⏱ ${fmtDur(Math.max(0, now - s.startedAt))}</span>`;
          } else if (typeof s.durationMs === "number" && s.durationMs >= 100) {
            durHtml = `<span class="lsd-st-dur">⏱ ${fmtDur(s.durationMs)}</span>`;
          }
          return `<div class="lsd-row is-${s.status}"${startAttr}>`
            + `<span class="lsd-st-ico">${ic}</span>`
            + `<span class="lsd-st-title">${escHtml(s.title)}</span>`
            + durHtml
            + `<span class="lsd-st-badge">${badge}</span>`
            + `</div>`;
        })
        .join("");
    }
  }

  function updateLiveSteps(sid, rawEntries) {
    const appState = window.state;
    const incoming = normalizeLiveSteps(rawEntries);
    if (!incoming.length || !appState?.sessionSteps) return;
    const key = sid || appState.sessionId || "__default";
    const now = Date.now();
    const prevRec = appState.sessionSteps.get(key);
    const prevByTitle = new Map();
    if (prevRec && !prevRec.archived && Array.isArray(prevRec.steps)) {
      for (const ps of prevRec.steps) {
        if (ps && ps.title && !prevByTitle.has(ps.title)) prevByTitle.set(ps.title, ps);
      }
    }
    const steps = incoming.map((s) => {
      const prev = prevByTitle.get(s.title);
      let startedAt = s.startedAt || prev?.startedAt || 0;
      let endedAt = s.endedAt || 0;
      let durationMs = typeof s.durationMs === "number" ? s.durationMs : undefined;

      if (s.status === "in_progress") {
        if (!startedAt || (prev && prev.status !== "in_progress" && prev.status !== "pending")) {
          startedAt = s.startedAt || now;
        }
        endedAt = 0;
        durationMs = undefined;
      } else if (s.status === "done" || s.status === "failed" || s.status === "skipped") {
        if (prev && (prev.status === "done" || prev.status === "failed" || prev.status === "skipped")) {
          if (!endedAt && prev.endedAt) endedAt = prev.endedAt;
          if (durationMs === undefined && typeof prev.durationMs === "number") durationMs = prev.durationMs;
        } else {
          if (!endedAt) endedAt = now;
          if (durationMs === undefined && startedAt > 0) {
            durationMs = Math.max(0, endedAt - startedAt);
          }
        }
      } else {
        // pending: reset timers
        startedAt = 0;
        endedAt = 0;
        durationMs = undefined;
      }
      const merged = { title: s.title, status: s.status };
      if (startedAt > 0) merged.startedAt = startedAt;
      if (endedAt > 0) merged.endedAt = endedAt;
      if (typeof durationMs === "number") merged.durationMs = durationMs;
      return merged;
    });
    if (appState.stepsAutoHideTimer) {
      clearTimeout(appState.stepsAutoHideTimer);
      appState.stepsAutoHideTimer = null;
    }
    appState.sessionSteps.set(key, { steps, updatedAt: now, hidden: false });
    if (typeof window.upsertSessionStepsHistory === "function") {
      window.upsertSessionStepsHistory(key, {
        id: `live:${key}`,
        createdAt: new Date(now).toISOString(),
        sortTs: now,
        model: appState.lastContext?.model || "",
        steps,
        isLive: true,
        msgEl: appState.activeAiMsg?.wrap || appState.activeAiMsg?.el || null,
      });
    }
    if (!sid || sid === appState.sessionId || key === "__default") {
      renderLiveSteps(key);
    }
  }

  function archiveSessionStepsToMsg(sid, aiMsg, opts = {}) {
    const appState = window.state;
    if (!appState?.sessionSteps) return false;
    const key = sid || appState.sessionId || "__default";
    const rec = appState.sessionSteps.get(key);
    if (!rec || rec.archived || !Array.isArray(rec.steps) || !rec.steps.length) return false;
    const now = Date.now();
    const finalized = rec.steps.map((s) => {
      const copy = { ...s };
      if (copy.status === "in_progress" && copy.startedAt && typeof copy.durationMs !== "number") {
        copy.durationMs = Math.max(0, now - copy.startedAt);
        if (opts.markInterruptedDone !== true) copy.endedAt = now;
      }
      return copy;
    });
    let archivedEl = null;
    if (aiMsg && typeof aiMsg.archiveSteps === "function") {
      archivedEl = aiMsg.archiveSteps(finalized, { collapsed: opts.collapsed !== false }) || null;
    }
    if (typeof window.finalizeLiveStepsInHistory === "function") {
      window.finalizeLiveStepsInHistory(key, finalized, {
        createdAt: new Date(now).toISOString(),
        sortTs: now,
        model: appState.lastContext?.model || "",
        msgEl: archivedEl || aiMsg?.wrap || aiMsg?.el || null,
      });
    }
    rec.steps = finalized;
    rec.archived = true;
    if (appState.stepsAutoHideTimer) {
      clearTimeout(appState.stepsAutoHideTimer);
      appState.stepsAutoHideTimer = null;
    }
    if (opts.hideNow) {
      rec.hidden = true;
      if (key === (appState.sessionId || "__default")) renderLiveSteps(key);
      return true;
    }
    const delayMs = finalized.every((s) => s.status === "done" || s.status === "skipped") ? 1800 : 2500;
    appState.stepsAutoHideTimer = setTimeout(() => {
      const cur = window.state?.sessionSteps?.get(key);
      if (cur && !window.state?.busy) {
        cur.hidden = true;
        if (key === (window.state?.sessionId || "__default")) renderLiveSteps(key);
      }
    }, delayMs);
    return true;
  }

  function scheduleLiveStepsAutoHide(sid) {
    const appState = window.state;
    if (!appState?.sessionSteps) return;
    const targetSid = sid !== undefined ? sid : appState.sessionId;
    const key = targetSid || "__default";
    const rec = appState.sessionSteps.get(key);
    if (!rec || !rec.steps || !rec.steps.length) return;
    const allClosed = rec.steps.every((s) => s.status === "done" || s.status === "skipped");
    if (!allClosed) return;
    if (appState.stepsAutoHideTimer) clearTimeout(appState.stepsAutoHideTimer);
    appState.stepsAutoHideTimer = setTimeout(() => {
      const cur = window.state?.sessionSteps?.get(key);
      if (cur && !window.state?.busy) {
        cur.hidden = true;
        if (key === (window.state?.sessionId || "__default")) renderLiveSteps(key);
      }
    }, 1800);
  }

  function bindUi() {
    if (_uiBound) return;
    _uiBound = true;

    $("liveStepsToggleBtn")?.addEventListener("click", () => {
      if (!window.state) return;
      window.state.stepsCollapsed = !window.state.stepsCollapsed;
      renderLiveSteps(window.state.sessionId);
    });
    $("liveStepsCloseBtn")?.addEventListener("click", () => {
      const appState = window.state;
      if (!appState?.sessionSteps) return;
      const key = appState.sessionId || "__default";
      const rec = appState.sessionSteps.get(key);
      if (rec) {
        if (!rec.archived && appState.activeAiMsg && typeof appState.activeAiMsg.archiveSteps === "function" && rec.steps?.length) {
          appState.activeAiMsg.archiveSteps(rec.steps, { collapsed: true });
          rec.archived = true;
        }
        rec.hidden = true;
      }
      renderLiveSteps(key);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindUi, { once: true });
  } else {
    bindUi();
  }

  const LiveProgress = {
    updateSteps: (entries) => updateLiveSteps(window.state?.sessionId || "__default", entries),
    renderLiveSteps,
    renderActivityBar: (...args) => window.renderActivityBar?.(...args),
    toggleActivityDetail: (force) => window.toggleActivityDetail?.(force),
    renderStepsHistoryUI: () => window.renderStepsHistoryUI?.(window.state?.sessionId),
    setDemoActivity: (opts = {}) => {
      const appState = window.state;
      if (!appState?.activity) return;
      appState.busy = true;
      const now = Date.now();
      const initMs = opts.initMs ?? 4200;
      const thoughtMs = opts.thoughtMs ?? 48500;
      const toolMs = opts.toolMs ?? 12300;
      const streamMs = opts.streamMs ?? 6000;
      const otherMs = opts.otherMs ?? 11000;
      const totalMs = opts.totalMs ?? (initMs + thoughtMs + toolMs + streamMs + otherMs);
      appState.activity.turnStartAt = now - totalMs;
      appState.activity.firstSignalAt = opts.phase === "init" ? 0 : (appState.activity.turnStartAt + initMs);
      appState.activity.lastEventAt = now - (opts.idleMs ?? 0);
      appState.activity.lastTickAt = now;
      appState.activity.phase = opts.phase || "tool";
      appState.activity.initMs = initMs;
      appState.activity.thoughtMs = thoughtMs;
      appState.activity.toolMs = toolMs;
      appState.activity.streamMs = streamMs;
      appState.activity.otherMs = otherMs;
      appState.activity.pendingOtherMs = 0;
      appState.activity.thoughtChars = opts.thoughtChars ?? 420;
      appState.activity.activeTools.clear();
      appState.activity.bgTasks.clear();
      appState.activity.recentTools = [];
      appState.activity._detailRenderSig = "";
      if (Array.isArray(opts.tools) && opts.tools.length) {
        for (const t of opts.tools) {
          const tid = t.id || ("demo_" + Math.random().toString(36).slice(2, 7));
          appState.activity.activeTools.set(tid, {
            id: tid,
            startedAt: now - (t.elapsedMs || 4000),
            maxWaitMs: t.maxWaitMs || 0,
            notifyTimeoutMs: t.notifyTimeoutMs || 0,
            isSchedule: Boolean(t.isSchedule),
            isDaemon: Boolean(t.isDaemon),
            kind: t.kind || "cmd",
            icon: t.icon || "💻",
            kindLabel: t.kindLabel || "終端指令",
            title: t.title || t.summary || "工具執行",
            summary: t.summary || t.title || "工具執行",
            command: t.command || "",
            detailLines: t.detailLines || [],
            outputPreview: t.outputPreview || "",
            status: t.status || "running",
          });
        }
      } else if (opts.toolSummary) {
        appState.activity.activeTools.set("demo", {
          id: "demo",
          startedAt: now - (opts.curToolMs || 4000),
          maxWaitMs: opts.maxWaitMs || 0,
          notifyTimeoutMs: opts.notifyTimeoutMs || 0,
          isSchedule: false,
          isDaemon: false,
          kind: "cmd",
          icon: "💻",
          kindLabel: "終端指令",
          title: opts.toolSummary,
          summary: opts.toolSummary,
          command: opts.command || "",
          detailLines: opts.detailLines || [],
          outputPreview: opts.outputPreview || "",
          status: "running",
        });
      }
      if (Array.isArray(opts.bgTasks)) {
        for (const bt of opts.bgTasks) {
          const k = bt.key || ("bg_" + Math.random().toString(36).slice(2, 7));
          appState.activity.bgTasks.set(k, {
            key: k,
            toolCallId: bt.toolCallId || "",
            kind: bt.kind || "cmd",
            icon: bt.icon || "💻",
            kindLabel: bt.kindLabel || "背景任務",
            title: bt.title || bt.summary || "背景任務",
            summary: bt.summary || bt.title || "背景任務",
            command: bt.command || "",
            detailLines: bt.detailLines || [],
            taskId: bt.taskId || "",
            startedAt: now - (bt.elapsedMs || 15000),
            endsAt: bt.remMs ? now + bt.remMs : 0,
            totalMs: bt.totalMs || 0,
            isDaemon: Boolean(bt.isDaemon),
            status: "running",
            reason: bt.reason || "背景持續執行中",
            outputPreview: bt.outputPreview || "",
          });
        }
      }
      if (Array.isArray(opts.recentTools)) {
        appState.activity.recentTools = opts.recentTools.map((rt, idx) => ({
          id: rt.id || ("done_" + idx),
          kind: rt.kind || "tool",
          icon: rt.icon || "🔧",
          kindLabel: rt.kindLabel || "工具執行",
          title: rt.title || rt.summary || "已完成工具",
          summary: rt.summary || rt.title || "已完成工具",
          command: rt.command || "",
          durationMs: rt.durationMs ?? 1200,
          status: rt.status || "completed",
        }));
      }
      if (typeof opts.detailOpen === "boolean") {
        appState.activity.detailOpen = opts.detailOpen;
      }
      if (typeof window.renderActivityBar === "function") window.renderActivityBar();
    },
  };

  // Expose constants, top-level API, debug hook & structured namespace
  window.TURN_TIMER_STORE_KEY = TURN_TIMER_STORE_KEY;
  window.parseToolWaitInfo = parseToolWaitInfo;
  window.upsertActivityBgTaskFromDoneTool = upsertActivityBgTaskFromDoneTool;
  window.recordRecentTool = recordRecentTool;
  window.fmtSec = fmtSec;
  window.fmtSecShort = fmtSecShort;
  window.persistTurnTimers = persistTurnTimers;
  window.clearPersistedTurnTimers = clearPersistedTurnTimers;
  window.restorePersistedTurnTimers = restorePersistedTurnTimers;
  window.hydrateActivityFromLiveTurn = hydrateActivityFromLiveTurn;
  window.tickActivityTimers = tickActivityTimers;
  window.updateActivityTimerPills = updateActivityTimerPills;
  window.normalizeLiveSteps = normalizeLiveSteps;
  window.extractStepsFromToolUpdate = extractStepsFromToolUpdate;
  window.renderLiveSteps = renderLiveSteps;
  window.updateLiveSteps = updateLiveSteps;
  window.archiveSessionStepsToMsg = archiveSessionStepsToMsg;
  window.scheduleLiveStepsAutoHide = scheduleLiveStepsAutoHide;
  window.LiveProgress = LiveProgress;
  window.ActivityTimersStepsUI = {
    bindUi,
    TURN_TIMER_STORE_KEY,
    parseToolWaitInfo,
    upsertActivityBgTaskFromDoneTool,
    recordRecentTool,
    fmtSec,
    fmtSecShort,
    persistTurnTimers,
    clearPersistedTurnTimers,
    restorePersistedTurnTimers,
    hydrateActivityFromLiveTurn,
    tickActivityTimers,
    updateActivityTimerPills,
    normalizeLiveSteps,
    extractStepsFromToolUpdate,
    renderLiveSteps,
    updateLiveSteps,
    archiveSessionStepsToMsg,
    scheduleLiveStepsAutoHide,
    LiveProgress,
  };
})();
