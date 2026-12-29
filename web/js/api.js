/* Shared API helper, EventBus & per-session runtime state (extensible core) */
export const $ = (id) => document.getElementById(id);

export const csrf = () => document.querySelector('meta[name="agy-csrf"]')?.content || "";

export function escHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function jsonResponse(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error.name === "AbortError") throw error;
    const hint = response.status === 413 ? "請求過大，請縮小圖片或改用原檔路徑" : "未收到有效的 JSON 回應";
    throw Object.assign(new Error("HTTP " + response.status + " · " + hint), {status:response.status});
  }
}

export async function apiGet(url, signal) {
  const r = await fetch(url, { cache: "no-store", signal, credentials: "same-origin" });
  const d = await jsonResponse(r);
  if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
  if (Array.isArray(d.messages) || Array.isArray(d.events)) d.pageBytes = Number(r.headers?.get("Content-Length")) || Infinity;
  return d;
}

// Refresh only after an explicit CSRF rejection. Never replay a write automatically.
export async function mutationResult(r) {
  const d = await jsonResponse(r);
  if (r.status === 403 && d.error === "Invalid CSRF token") {
    d.error = "服務已重啟，請保留草稿並重新整理";
    try {
      const page = await fetch("/", {cache:"no-store", mode:"same-origin", redirect:"error",
        signal:AbortSignal.timeout(4000)});
      if (!page.ok) return d;
      const sel = 'meta[name="agy-csrf"]';
      const token = new DOMParser().parseFromString(await page.text(),"text/html").querySelector(sel)?.content;
      if (/^[a-f0-9]{48}$/.test(token)) {
        document.querySelector(sel).content = token;
        d.error = "已重新連線，請確認內容後再試一次";
      }
    } catch {}
  }
  return d;
}

export async function apiPost(url, body, signal) {
  const r = await fetch(url, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "X-AGY-Token": csrf() },
    body: JSON.stringify(body || {}),
    credentials: "same-origin",
  });
  const d = await mutationResult(r);
  if (!r.ok || d.ok === false) throw Object.assign(new Error(d.error || "HTTP " + r.status), {status:r.status});
  return d;
}

export async function apiDelete(url) {
  const r = await fetch(url, {
    method: "DELETE",
    headers: { "X-AGY-Token": csrf() },
    credentials: "same-origin",
  });
  const d = await mutationResult(r);
  if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// Lightweight EventBus so future plugins (memory / diary / schedule / analytics) never couple tightly
class EventBus {
  constructor() { this._map = new Map(); }
  on(ev, fn) {
    if (!this._map.has(ev)) this._map.set(ev, new Set());
    this._map.get(ev).add(fn);
    return () => this._map.get(ev)?.delete(fn);
  }
  emit(ev, payload) {
    for (const fn of this._map.get(ev) || []) {
      try { fn(payload); } catch (err) { console.error(`[bus:${ev}]`, err); }
    }
  }
}

export const bus = new EventBus();

function loadCollapsedSet() {
  try {
    if (location.protocol === "https:") {
      localStorage.removeItem("agy_v2_collapsed_ws");
      return new Set();
    }
    const raw = JSON.parse(localStorage.getItem("agy_v2_collapsed_ws") || "[]");
    return new Set(Array.isArray(raw) ? raw : []);
  } catch { return new Set(); }
}

export const state = {
  workspaces: [],
  collapsedWs: loadCollapsedSet(),
  activeSession: null, // { id, provider, title, cwd }
  activeWsCwd: "",
  activeRel: "",
  // Per-session isolated runtime maps so switching chats NEVER blocks or leaks state
  runs: new Map(),     // key -> { streaming, active, cursor, queue: [] }
  messagesMap: new Map(), // key -> Message[]
  statsMap: new Map(),    // key -> { model, ctxUsed, ctxMax, cacheHitPct }
  configMap: new Map(),   // key -> ConfigOption[]
  attachments: [],
};

export const sessKey = (s) => (s ? `${s.provider}:${s.id}` : "");

// AGY's legacy gauge used a working budget. Keep the native engine size intact.
export function contextGauge(stats, provider) {
  const model = stats.model || "";
  const budget = provider !== "agy" ? null : /claude|gpt/i.test(model) ? 200000 :
    /gemini|neon|carbon|hydrogen|argon|flash|helium|orchestrator/i.test(model) ? 512000 : null;
  const limit = budget && (!stats.ctxMax || budget < stats.ctxMax) ? budget : stats.ctxMax;
  const pct = limit && Number.isFinite(stats.ctxUsed) ? stats.ctxUsed*100/limit : null;
  return {limit, pct, legacy:!!budget && limit === budget};
}

export function getRun(key) {
  if (!state.runs.has(key)) state.runs.set(key, { streaming: false, active: null, cursor: "", queue: [], permissions: [] });
  return state.runs.get(key);
}

export function saveCollapsedWs() {
  if (location.protocol === "https:") return;
  try { localStorage.setItem("agy_v2_collapsed_ws", JSON.stringify([...state.collapsedWs])); } catch {}
}
