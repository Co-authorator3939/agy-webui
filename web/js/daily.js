import { emojiMenu } from "./emojis.js";
import { $, apiPost, bus, escHtml, sessKey, state } from "./api.js";
import { localOptions, saveLocal } from "./local.js";
import { renderMarkdown, wireMarkdownInteractions } from "./markdown.js";
import { openNewChatModal } from "./modals.js";

function dialog(title, html) {
  const d = document.createElement("dialog");
  d.className = "day-dialog";
  d.innerHTML = '<header class="modal-head"><strong></strong><button class="icon-btn" aria-label="關閉">×</button></header>' + html;
  d.querySelector("strong").textContent = title;
  d.querySelector("button").onclick = () => d.close();
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
  return d;
}

function parameters() {
  const s = state.activeSession;
  if (s?.provider !== "strata") {
    openNewChatModal("", "strata");
    return;
  }
  const key = sessKey(s), options = localOptions(key);
  const d = dialog("溫度與取樣 · 此對話", `
    <form class="modal-body">
      <small>溫度與 Top P 留空沿用模型預設。已排隊的訊息保留原設定。</small>
      <label>溫度 · Temperature<input class="input" type="number" min="0" max="2" step="any" name="temperature" placeholder="0 – 2"></label>
      <label>取樣範圍 · Top P<input class="input" type="number" min="0.01" max="1" step="any" name="top_p" placeholder="0.01 – 1"></label>
      <label>回覆上限 · Tokens<input class="input" type="number" min="1" max="32768" name="max_tokens" placeholder="預設 2048"></label>
      <small>思考強度請在上方 Thinking 選單調整。回覆上限包含思考與正文，若回覆被截斷，可調高上限或降低思考強度。</small>
      <div class="modal-foot"><button type="reset" class="btn">恢復預設</button><button class="btn primary">套用</button></div>
    </form>`);
  const f = d.querySelector("form");
  for (const el of f.querySelectorAll("[type=number]")) el.value = options[el.name] ?? "";
  f.onsubmit = e => {
    e.preventDefault();
    const settings = {...options};
    for (const el of f.querySelectorAll("[type=number]")) {
      if (el.value === "") delete settings[el.name];
      else settings[el.name] = el.valueAsNumber;
    }
    saveLocal(key, settings);
    d.close();
  };
}

function accounts() {
  const d = dialog("帳號登入與更換", `
    <div class="modal-body">
      <label>要管理的帳號<select class="input" name="provider"><option value="agy">AGY</option><option value="codex">Codex</option></select></label>
      <div>使用原生 CLI 登入，密碼與授權碼請只在官方登入流程中輸入。</div>
      <div class="notice">本機帳號與其他工作台共用。更換會先登出，可能影響日用版。請先等相關任務結束，並在原生視窗再次確認。</div>
      <div class="modal-foot"><button class="btn" data-action="status">查登入狀態</button>
      <button class="btn primary" data-action="login">登入</button><button class="btn warn" data-action="switch">更換帳號</button></div>
      <output role="status"></output>
    </div>`);
  const engine = d.querySelector("select");
  engine.value = state.activeSession?.provider === "codex" ? "codex" : "agy";
  const buttons = [engine, ...d.querySelectorAll("[data-action]")];
  for (const b of buttons.slice(1)) b.onclick = async () => {
    const provider = engine.value;
    buttons.forEach(x => x.disabled = true);
    const out = d.querySelector("output");
    try {
      await apiPost("/api/account/console",{provider,action:b.dataset.action});
      if (provider === "codex" && b.dataset.action !== "status") {
        bus.emit("codex:login", {});
        out.textContent = "完成登入後，按側欄 ↻ 核對 CLI 帳號。已開啟的對話可能仍使用舊帳號，請等任務結束後重啟工作台。";
      } else {
        out.textContent = "請到原生視窗查看結果。登入後請等任務結束再重啟新版，以免沿用舊帳號。";
      }
    } catch (err) { out.textContent = err.message; }
    finally { buttons.forEach(x => x.disabled = false); }
  };
}

function recentChatContext() {
  const s = state.activeSession;
  if (!s) return "";
  const msgs = state.messagesMap.get(sessKey(s)) || [];
  return msgs.slice(-4).map(m => `${m.role === "user" ? "使用者" : "助手"}：${String(m.text || "").slice(0, 450)}`).join("\n");
}

function scratchpad() {
  // Keep header structure so `document.querySelector(".explain-panel header button")` is the close button!
  const box = document.createElement("section");
  box.className = "explain-panel hidden";
  box.innerHTML = `
    <header class="modal-head btw-head">
      <div class="btw-title-group">
        <strong>✨ 隨堂解惑 · /btw</strong>
        <span class="btw-quota-pill" title="優先由本地模型回答，不消耗雲端對話額度">免扣雲端額度</span>
      </div>
      <div class="btw-head-right">
        <select class="btw-engine-select" aria-label="解惑引擎">
          <option value="auto">本地優先（離線時提示）</option>
          <option value="local">僅本地</option>
          <option value="cloud">雲端</option>
        </select>
        <button type="button" class="icon-btn" title="收起，保留本頁內容">×</button>
      </div>
    </header>
    <div class="btw-quote-bar hidden">
      <span class="btw-quote-text"></span>
      <button type="button" class="btw-quote-clear" title="清除引文，改為自由側問">×</button>
    </div>
    <div class="btw-presets">
      <button type="button" class="btw-preset active" data-mode="explain">💡 白話解釋</button>
      <button type="button" class="btw-preset" data-mode="translate">🌐 翻譯繁中</button>
      <button type="button" class="btw-preset" data-mode="terms">📖 名詞拆解</button>
    </div>
    <div class="btw-ask-row">
      <textarea rows="1" class="input btw-ask-input" placeholder="或直接追問一句（Enter 送出，不污染主線）…" maxlength="7000"></textarea>
      <button type="button" class="btn primary sm btw-ask-btn">問</button>
    </div>
    <div class="btw-scroll">
      <div class="btw-answer md-body" role="status">選取對話中的文字，或在上方直接輸入旁枝問題（預設優先走本地 0 額度模型）。</div>
      <div class="btw-verify-box hidden">
        <div class="btw-verify-head">
          <strong>🌐 聯網查證補正</strong>
          <span class="btw-verify-badge">0 額度</span>
        </div>
        <div class="btw-verify-queries"></div>
        <div class="btw-verify-body md-body"></div>
        <div class="btw-verify-sources"></div>
      </div>
    </div>
    <footer class="btw-foot">
      <span class="btw-meta-stat">獨立側問 · 不加入主對話</span>
      <div class="btw-foot-btns">
        <button type="button" class="btn sm btw-verify-btn">🌐 查證</button>
        <button type="button" class="btn sm btw-copy-btn">📋 複製</button>
        <button type="button" class="btn sm accent btw-annot-btn">↩ 加入批註</button>
        <button type="button" class="btn primary sm btw-submit-foot">提問</button>
      </div>
    </footer>
  `;
  document.body.append(box);

  const bar = box.querySelector("header");
  const closeBtn = bar.querySelector("button");
  const engineSel = box.querySelector(".btw-engine-select");
  const quotaPill = box.querySelector(".btw-quota-pill");
  const quoteBar = box.querySelector(".btw-quote-bar");
  const quoteTxtEl = box.querySelector(".btw-quote-text");
  const quoteClearBtn = box.querySelector(".btw-quote-clear");
  const presetBtns = Array.from(box.querySelectorAll(".btw-preset"));
  const askInput = box.querySelector(".btw-ask-input");
  const askBtn = box.querySelector(".btw-ask-btn");
  const answerEl = box.querySelector(".btw-answer");
  const verifyBox = box.querySelector(".btw-verify-box");
  const verifyBadge = box.querySelector(".btw-verify-badge");
  const verifyQueries = box.querySelector(".btw-verify-queries");
  const verifyBody = box.querySelector(".btw-verify-body");
  const verifySources = box.querySelector(".btw-verify-sources");
  const metaStat = box.querySelector(".btw-meta-stat");
  const verifyBtn = box.querySelector(".btw-verify-btn");
  const copyBtn = box.querySelector(".btw-copy-btn");
  const annotBtn = box.querySelector(".btw-annot-btn");
  const footAskBtn = box.querySelector(".btw-submit-foot");

  wireMarkdownInteractions(answerEl, (path) => bus.emit("workspace:openFilePath", path));
  wireMarkdownInteractions(verifyBody, (path) => bus.emit("workspace:openFilePath", path));

  let quotedText = "";
  let quotedSource = "";
  let activeMode = "explain";
  let lastAnswerPlain = "";
  let lastQuestion = "";
  let lastBasis = "";
  let lastHints = [];
  let busy = false;

  engineSel.value = localStorage.getItem("agy_v2_btw_engine") || "local";
  const syncEngineBadge = () => {
    const v = engineSel.value;
    quotaPill.textContent = v === "cloud" ? "雲端側問" : "免扣雲端額度";
    quotaPill.classList.toggle("cloud", v === "cloud");
    quotaPill.title = v === "cloud" ? "分享引文與對話至雲端，會使用額度" : "本地離線時停止";
  };
  syncEngineBadge();
  engineSel.onchange = () => {
    try { localStorage.setItem("agy_v2_btw_engine", engineSel.value); } catch {}
    syncEngineBadge();
  };

  function setQuote(txt, src = "") {
    quotedText = String(txt || "").trim().slice(0, 7000);
    quotedSource = src;
    if (quotedText) {
      const flat = quotedText.replace(/\s+/g, " ");
      quoteTxtEl.textContent = "「" + flat.slice(0, 88) + (flat.length > 88 ? "…" : "") + "」";
      quoteTxtEl.title = quotedText.slice(0, 800);
      quoteBar.classList.remove("hidden");
    } else {
      quoteTxtEl.removeAttribute("title");
      quoteTxtEl.textContent = "";
      quoteBar.classList.add("hidden");
    }
  }

  quoteClearBtn.onclick = () => {
    setQuote("", "");
    askInput.focus();
  };

  closeBtn.onclick = () => box.classList.add("hidden");

  const clamp = (x, y) => {
    box.style.left = Math.max(4, Math.min(innerWidth - box.offsetWidth - 4, x)) + "px";
    box.style.top = Math.max(4, Math.min(innerHeight - box.offsetHeight - 4, y)) + "px";
  };
  bar.onpointerdown = e => {
    if (e.target.closest("button, select")) return;
    const x = e.clientX - box.offsetLeft, y = e.clientY - box.offsetTop;
    bar.setPointerCapture(e.pointerId);
    bar.onpointermove = ev => clamp(ev.clientX - x, ev.clientY - y);
    bar.onlostpointercapture = () => { bar.onpointermove = null; };
  };
  window.addEventListener("resize", () => { if (box.offsetWidth) clamp(box.offsetLeft, box.offsetTop); });

  async function runVerify(hints = []) {
    const basis = lastBasis;
    if (busy || verifyBtn.disabled || !basis || !lastAnswerPlain) return;
    const preview = hints.length ? "建議搜尋詞：" + hints.join("、") : "將由本地模型從原文與回答提取搜尋詞。";
    if (!confirm(preview + "\n將把搜尋詞交給公開搜尋服務，模型可再產生一輪搜尋詞。若內容涉及隱私請取消。確定聯網查證？")) return;
    busy = true;
    verifyBtn.disabled = true;
    verifyBox.classList.remove("hidden");
    verifyBadge.textContent = "聯網查證中… · 0 額度";
    verifyBody.textContent = "正在檢索公開網頁並交叉核對…";
    verifyQueries.replaceChildren();
    verifySources.replaceChildren();
    try {
      const r = await apiPost("/api/btw/verify", {
        webConfirmed: true,
        text: basis,
        initialAnswer: lastAnswerPlain,
        question: lastQuestion,
        mode: activeMode,
        hints,
      });
      const sec = r.meta?.elapsedSec ? `${r.meta.elapsedSec}s` : "";
      verifyBadge.textContent = `追搜 ${r.rounds || 1} 輪${sec ? " · " + sec : ""} · 本地免額度`;
      verifyQueries.innerHTML = (r.queries || []).map(q => `<span class="btw-q-pill">🔎 ${escHtml(q)}</span>`).join("");
      verifyBody.innerHTML = renderMarkdown(r.verification || "（查證完成）");
      if (Array.isArray(r.sources) && r.sources.length) {
        verifySources.innerHTML = r.sources.map((s, i) =>
          `<a class="btw-src-link" href="${escHtml(s.url)}" target="_blank" rel="noopener">[${i + 1}] ${escHtml(s.title || s.url)}</a>`
        ).join("");
      }
      verifyBtn.textContent = "🌐 再查證";
    } catch (err) {
      verifyBadge.textContent = "查證未完成";
      verifyBody.textContent = err.message;
    } finally {
      busy = false;
      verifyBtn.disabled = false;
    }
  }

  async function runAsk(mode, customQ = "") {
    if (busy) return;
    const q = customQ.trim();
    if (!quotedText && !q) {
      askInput.focus();
      return;
    }
    if (engineSel.value === "cloud" && !confirm("將問題、引文或近期對話交給雲端 AGY，可能消耗雲端額度。確定送出？")) return;
    busy = true;
    activeMode = mode;
    lastQuestion = q;
    lastBasis = quotedText || q;
    lastAnswerPlain = "";
    lastHints = [];
    for (const b of presetBtns) b.classList.toggle("active", b.dataset.mode === mode && !q);
    askBtn.disabled = verifyBtn.disabled = true;
    verifyBox.classList.add("hidden");
    verifyBtn.textContent = "🌐 查證";
    answerEl.textContent = engineSel.value === "cloud" ? "雲端側問思考中…" : "本地模型解讀中（0 雲端額度）…";
    metaStat.textContent = "回答生成中…";
    try {
      const res = await apiPost("/api/btw/explain", {
        text: quotedText,
        question: q,
        source: quotedSource || "自由側問",
        mode: quotedText ? (q ? "custom" : mode) : "btw",
        engine: engineSel.value,
        chatContext: !quotedText ? recentChatContext() : "",
        cwd: state.activeSession?.cwd || state.activeWsCwd || "",
      });
      lastAnswerPlain = res.answer || "";
      lastHints = res.searchHints || [];
      answerEl.innerHTML = renderMarkdown(lastAnswerPlain);
      box.querySelector(".btw-scroll").scrollTop = 0;
      const m = res.meta || {};
      const quotaTag = res.backend === "cloud" ? (res.fallbackUsed ? "☁️ 本地離線自動轉雲端" : "☁️ 雲端側問") : "🏠 本地免額度";
      const speedTag = m.tps ? ` · ⚡ ${m.tps} t/s` : "";
      const timeTag = m.elapsedSec ? ` · ${m.elapsedSec}s` : "";
      metaStat.textContent = `${quotaTag}${speedTag}${timeTag}`;
      if (res.needsVerify) {
        verifyBtn.textContent = "🌐 建議查證";
      }
    } catch (err) {
      answerEl.textContent = err.message;
      metaStat.textContent = "提問未完成";
    } finally {
      busy = false;
      askBtn.disabled = verifyBtn.disabled = false;
    }
  }

  for (const b of presetBtns) {
    b.onclick = () => {
      if (!quotedText && askInput.value.trim()) {
        setQuote(askInput.value.trim(), "輸入文字");
        askInput.value = "";
      }
      runAsk(b.dataset.mode, "");
    };
  }

  askBtn.onclick = footAskBtn.onclick = () => runAsk(quotedText ? "custom" : "btw", askInput.value);
  askInput.onkeydown = e => {
    if (e.key === "Escape") { closeBtn.click(); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      askBtn.click();
    }
  };

  verifyBtn.onclick = () => runVerify(lastHints);
  copyBtn.onclick = async () => {
    if (!lastAnswerPlain) return;
    try {
      await navigator.clipboard.writeText(lastAnswerPlain);
      copyBtn.textContent = "✓ 已複製";
      setTimeout(() => { copyBtn.textContent = "📋 複製"; }, 1200);
    } catch {}
  };
  annotBtn.onclick = () => {
    const quote = quotedText || lastQuestion;
    const note = lastAnswerPlain ? `（解惑摘要：${lastAnswerPlain.replace(/\s+/g, " ").slice(0, 140)}）` : "";
    if (quote) {
      bus.emit("composer:quote", { text: quote, note });
      box.classList.add("hidden");
    }
  };

  function open() {
    box.classList.remove("hidden");
    clamp(box.offsetLeft || Math.round(innerWidth * 0.48), box.offsetTop || Math.round(innerHeight * 0.14));
    askInput.focus();
  }

  $("askLocal").onclick = $("btwBtn").onclick = () => open();
  bus.on("local:explain", ({ text, source, autoMode }) => {
    open();
    if (!text) return;
    setQuote(text, source || "選取片段");
    askInput.value = "";
    runAsk(autoMode || "explain", "");
  });
}

export function initDaily() {
  $("screenBtn").onclick = () => $("privacyScreen").showModal();
  $("privacyScreen").querySelector("button").onclick = () => $("privacyScreen").close();
  $("localSettings").onclick = parameters;
  $("accountBtn").onclick = accounts;
  $("enterMode").checked = localStorage.getItem("agy.enter") !== "send";
  const syncKeys = () => {
    const mode = $("enterMode").checked ? "Enter 換行 · Ctrl + Enter 送出" : "Enter 送出 · Shift + Enter 換行";
    $("enterMode").parentElement.title = mode;
    $("promptInput").dataset.placeholder = mode + "　可貼圖（直接插在游標處）、拖入 PDF、圖片或其他檔案，反白訊息可加入批註";
  };
  syncKeys();
  $("enterMode").onchange = e => {
    localStorage.setItem("agy.enter", e.target.checked ? "newline" : "send");
    syncKeys();
  };
  emojiMenu();
  scratchpad();
}
