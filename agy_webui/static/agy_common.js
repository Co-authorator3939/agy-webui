/* AGY WebUI — Shared Frontend Utility Layer (loaded before all feature scripts) */
(() => {
  "use strict";

  const _ESC_MAP = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  const _ESC_RE = /[&<>"']/g;

  function escHtml(s) {
    return String(s == null ? "" : s).replace(_ESC_RE, (ch) => _ESC_MAP[ch]);
  }

  function safeUrl(url, allowRelative = false) {
    const s = String(url == null ? "" : url).trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "";
    if (/^https?:\/\//i.test(s)) return s;
    if (allowRelative && s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/\\")) return s;
    return "";
  }

  function safeColor(c, fallback = "#6366f1") {
    const s = String(c == null ? "" : c).trim();
    return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
  }

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="agy-csrf"]');
    return meta ? (meta.getAttribute("content") || "") : "";
  }

  async function apiJson(url, opts) {
    const cfg = Object.assign({ method: "GET" }, opts || {});
    const headers = Object.assign({}, cfg.headers || {});
    if (cfg.method && cfg.method.toUpperCase() !== "GET") {
      if (!headers["Content-Type"] && typeof cfg.body === "string") {
        headers["Content-Type"] = "application/json";
      }
      if (!headers["X-AGY-Token"]) {
        headers["X-AGY-Token"] = getCsrfToken();
      }
    }
    cfg.headers = headers;
    const res = await fetch(url, cfg);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function apiGet(url) {
    return apiJson(url, { method: "GET" });
  }

  function apiPost(url, body) {
    return apiJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AGY-Token": getCsrfToken() },
      body: JSON.stringify(body == null ? {} : body),
    });
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  window.AgyCommon = Object.freeze({
    escHtml,
    esc: escHtml,
    escapeHtml: escHtml,
    escAttr: escHtml,
    safeUrl,
    safeColor,
    getCsrfToken,
    apiJson,
    apiGet,
    apiPost,
    fmtBytes,
  });
})();
