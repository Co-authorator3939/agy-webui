/* The server owns dispatch. A tab can detach, recover its cursor, or retry the same ID. */
import { apiGet, apiPost, bus, getRun, sessKey, state } from "./api.js";

const path = s => "/api/sessions/" + s.provider + "/" + encodeURIComponent(s.id) + "/";
const visible = s => sessKey(state.activeSession) === sessKey(s);
const pendingKey = s => "agy.pending." + sessKey(s);
const update = s => bus.emit("delivery:controls", s);

function remember(s, payload) {
  const run = getRun(sessKey(s));
  run.pending = payload;
  try {
    if (payload) sessionStorage.setItem(pendingKey(s), JSON.stringify(payload));
    else sessionStorage.removeItem(pendingKey(s));
    run.volatile = false;
  } catch { run.volatile = true; }
}

export function detach(run) {
  clearTimeout(run.timer);
  run.reader?.abort();
  run.reader = null;
}

function changeKey(run) {
  return JSON.stringify([run.active, run.queue, run.draftIds, run.last, run.hold, run.stopError, run.offline, run.pending?.messageId, run.previews,
    run.permissions?.map(p => p.requestId)]);
}

// Only the selected chat holds a long poll. Background turns use brief, infrequent reads.
export async function sync(s, initial = false, poll = false) {
  const key = sessKey(s), run = getRun(key);
  detach(run);
  if (initial) {
    run.cursor = "";
    if (!run.pending) {
      try { run.pending = JSON.parse(sessionStorage.getItem(pendingKey(s))); } catch {}
    }
  }
  const reader = run.reader = new AbortController();
  const timeout = setTimeout(() => reader.abort(), 15000);
  const before = changeKey(run);
  const url = path(s) + "turns";
  try {
    const wait = poll && visible(s) && run.cursor && !run.offline && !run.pending ? 8 : 0;
    const d = await apiGet(url + "?cursor=" + encodeURIComponent(run.cursor) + "&wait=" + wait, reader.signal);
    if (reader !== run.reader) return;
    if (!d.cursor) throw Error("服務未支援訊息確認");
    const missed = !initial && d.reset && run.cursor && !d.active && !d.hold &&
      d.last && (run.last?.id !== d.last.id || run.last?.status !== d.last.status);
    run.offline = "";
    run.active = d.active;
    run.streaming = !!d.active;
    run.last = d.last;
    run.queue = d.queue;
    run.draftIds = d.draftIds || [];
    if (run.editingId && !run.draftIds.includes(run.editingId)) run.editingId = null;
    run.previews = d.previews;
    run.hold = d.hold;
    if (!d.hold || d.unsent) run.unsent = d.unsent;
    run.stopError = d.stopError;
    if (JSON.stringify(run.permissions) !== JSON.stringify(d.permissions)) run.permissions = d.permissions;
    if (initial && d.events.length) run.pageBytes += d.pageBytes;
    if (d.reset || d.events.length) bus.emit("delivery:events", {s, events:d.events, reset:d.reset, initial});
    run.cursor = d.cursor;
    if (missed && visible(s) && !run.sending && !run.pending && !run.loading) {
      bus.emit("delivery:reloadHistory", s);
      return;
    }
    if (run.pending && !run.sending) {
      const pending = run.pending;
      const receipt = await apiGet(url + "?messageId=" + pending.messageId, reader.signal);
      if (reader !== run.reader || run.pending !== pending || run.sending) return;
      if (receipt.turn) {
        remember(s, null);
        run.error = "";
        bus.emit("delivery:accepted", {s, payload:pending});
      }
    }
  } catch (err) {
    if (reader !== run.reader) return;
    run.offline = "連線中斷，正在核對送達狀態";
  } finally {
    clearTimeout(timeout);
    if (reader === run.reader) {
      run.reader = null;
      if (initial || changeKey(run) !== before || run.pending) update(s);
      if (visible(s) || run.streaming || run.queue.length || run.pending) {
        run.timer = setTimeout(() => sync(s, false, true), run.offline || run.pending ? 1800 : visible(s) ? 70 : 1500);
      }
    }
  }
}

export async function submit(s, payload, interrupt = false) {
  const run = getRun(sessKey(s));
  if (run.sending || run.loading || run.historyError || run.configuring || run.hold || s.workspaceError || run.control) return;
  if (run.pending && run.pending !== payload) return;
  if (!run.pending) {
    if (interrupt && (!run.active || run.active.status === "stopping" || s.provider === "strata")) return;
    remember(s, { ...payload, messageId: crypto.randomUUID(), cwd:s.cwd,
      interruptId:interrupt ? run.active.id : "" });
  }
  const body = run.pending;
  run.error = "";
  run.sending = true;
  update(s);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const {reactionBlock, reactionIds, ...wire} = body;
    if (reactionBlock) wire.text = reactionBlock + wire.text;
    const ack = await apiPost(path(s) + "prompt", wire, abort.signal);
    if (ack.id !== body.messageId) throw Error("收件編號不符");
    remember(s, null);
    bus.emit("delivery:accepted", {s, payload:body});
    if (ack.status === "queued" && ack.id !== run.active?.id && ack.id !== run.last?.id && !run.queue.includes(ack.id)) {
      run.queue = body.interruptId ? [ack.id, ...run.queue] : [...run.queue, ack.id];
      run.previews = [];
    }
  } catch (err) {
    if (err.status === 400 || err.status === 403) {
      remember(s, null);
      bus.emit("delivery:rejected", {s, payload:body});
      run.error = "未送出 · " + err.message;
    } else {
      run.error = "尚未收到收件確認";
    }
  } finally {
    clearTimeout(timer);
    run.sending = false;
    update(s);
    if (!run.loading) await sync(s);
  }
}

export async function control(s, action, body) {
  const run = getRun(sessKey(s));
  if (run.control) return;
  run.control = true;
  run.error = "";
  update(s);
  try {
    await apiPost(path(s) + action, body, AbortSignal.timeout(12000));
  } catch (err) { run.error = "操作未確認 · " + err.message; }
  finally {
    run.control = false;
    update(s);
    await sync(s);
  }
}
