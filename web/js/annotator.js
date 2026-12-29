/* Cross-Zone Text Selection Floating Toolbar & Dual-Cell Inline Quote Annotator */
import { $, bus, escHtml, state } from "./api.js";

let selBar = null;
let lastSelectedText = "";
let lastSelectedSource = "對話片段";

export function buildQuoteChip(quoteText, initialNote = "") {
  const clean = String(quoteText || "").trim();
  const chip = document.createElement("div");
  chip.className = "inline-quote-chip";
  chip.contentEditable = "false";
  chip.dataset.quote = clean;

  const forwarded = clean.match(/^【轉發(?:對話片段|訊息) · 來源：([^\n]+)】\n+/);
  const snippet = forwarded ? clean.slice(forwarded[0].length).replace(/^使用者：\s*/, "").replace(/\n+助手回覆：\s*/, " ／ ") : clean;
  const preview = (clean.length > 2400 ? `全文 ${clean.length} 字元 · ` : "") + snippet.replace(/\s+/g, " ").slice(0, 140) + (snippet.length > 140 ? "…" : "");
  chip.innerHTML = `
    <div class="iqc-quote">
      <span class="iqc-mark">❝</span>
      <span class="iqc-snippet" title="${escHtml(clean.slice(0, 600))}">${escHtml(preview)}</span>
      <button type="button" class="iqc-del" title="移除這段批註" aria-label="移除批註">&times;</button>
    </div>
    <div class="iqc-note-row">
      <span class="iqc-note-lbl">批註</span>
      <input type="text" class="iqc-note-input" placeholder="寫批註，留空直接引用" />
    </div>
  `;

  if (forwarded) {
    const mark=chip.querySelector(".iqc-mark");
    mark.textContent="↪ "+forwarded[1];
    mark.classList.add("iqc-source");
    mark.title=forwarded[1];
  }
  const noteInput = chip.querySelector(".iqc-note-input");
  noteInput.value = initialNote || "";
  noteInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      if (!$("promptInput").contains(chip)) return;
      if (e.ctrlKey || e.metaKey) {
        bus.emit("composer:submit");
      } else {
        const ed = $("promptInput");
        ed?.focus();
        const sel = window.getSelection();
        if (sel && chip.nextSibling) {
          const r = document.createRange();
          r.setStartAfter(chip);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
        }
      }
    }
  });
  chip.querySelector(".iqc-del").onclick = (e) => {
    e.stopPropagation();
    chip.remove();
    bus.emit("composer:normalize");
    $("promptInput")?.focus();
  };
  return chip;
}

export function serializeQuoteChip(node) {
  if (!node?.classList?.contains("inline-quote-chip")) return null;
  const q = (node.dataset.quote || "").trim();
  const note = (node.querySelector(".iqc-note-input")?.value || "").trim();
  if (!q && !note) return "";
  const quotedLines = q.split("\n").map((l) => `> ${l}`).join("\n");
  return note ? `\n${quotedLines}\n批註：${note}\n` : `\n${quotedLines}\n`;
}

export function insertQuoteAnnotation(quoteText, initialNote = "") {
  const clean = String(quoteText || "").trim();
  if (!clean) return;
  const chip = buildQuoteChip(clean, initialNote);
  bus.emit("composer:insertNode", { node: chip, addAnchor: true });
  requestAnimationFrame(() => {
    chip.querySelector(".iqc-note-input")?.focus();
  });
}

function hideToolbar() {
  if (selBar) selBar.classList.add("hidden");
}

function detectSource(node) {
  const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  if (!el) return "對話片段";
  if (el.closest(".live-thought, details.fold-box")) return "思考／工具輸出";
  if (el.closest(".msg.user")) return "使用者訊息";
  if (el.closest(".msg.assistant")) return "助手回覆";
  if (el.closest("#wsPreviewView")) return "工作區預覽";
  return "對話片段";
}

function updateSelectionToolbar() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) {
    hideToolbar();
    return;
  }
  const text = sel.toString().trim();
  if (text.length < 2) {
    hideToolbar();
    return;
  }
  const range = sel.getRangeAt(0);
  const anc = range.commonAncestorContainer;
  const hostEl = anc.nodeType === Node.ELEMENT_NODE ? anc : anc.parentElement;
  if (!hostEl) { hideToolbar(); return; }
  // Only activate inside #messages or #wsPreviewView, never inside inputs/composer/explain-panel
  if (hostEl.closest("#promptInput, input, textarea, .explain-panel, .sel-floating-bar")) {
    hideToolbar();
    return;
  }
  if (!hostEl.closest("#messages, #wsPreviewView")) {
    hideToolbar();
    return;
  }

  const rect = range.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) {
    hideToolbar();
    return;
  }

  lastSelectedText = text;
  lastSelectedSource = detectSource(hostEl);
  selBar.classList.remove("hidden");
  const bw = selBar.offsetWidth || 230;
  const bh = selBar.offsetHeight || 36;
  const left = Math.max(8, Math.min(window.innerWidth - bw - 8, rect.left + rect.width / 2 - bw / 2));
  const top = rect.top > bh + 16 ? rect.top - bh - 8 : Math.min(window.innerHeight - bh - 8, rect.bottom + 8);
  selBar.style.left = `${Math.round(left)}px`;
  selBar.style.top = `${Math.round(top)}px`;
}

export function initAnnotator() {
  selBar = document.createElement("div");
  selBar.className = "sel-floating-bar hidden";
  selBar.innerHTML = `
    <button type="button" class="sel-pill annot" data-act="annot">↩ 加入批註</button>
    <button type="button" class="sel-pill" data-act="forward">↪ 轉發</button>
    <button type="button" class="sel-pill btw" data-act="btw">✨ 隨堂解惑</button>
  `;
  selBar.addEventListener("mousedown", (e) => e.preventDefault());
  selBar.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset?.act;
    if (!act || !lastSelectedText) return;
    const picked = lastSelectedText;
    const src = lastSelectedSource;
    window.getSelection()?.removeAllRanges();
    hideToolbar();
    if (act === "annot") {
      insertQuoteAnnotation(picked);
    } else if (act === "forward") {
      if(!state.activeSession) return alert("請先開啟對話");
      bus.emit("forward:selection",{text:picked});
    } else if (act === "btw") {
      bus.emit("local:explain", { text: picked, source: src, autoMode: "explain" });
    }
  });
  document.body.appendChild(selBar);

  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(updateSelectionToolbar, 60);
  };
  document.addEventListener("mouseup", schedule);
  document.addEventListener("keyup", schedule);
  $("messages")?.addEventListener("scroll", hideToolbar, { passive: true });
  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest(".sel-floating-bar")) hideToolbar();
  });

  bus.on("composer:quote", ({ text, note }) => insertQuoteAnnotation(text, note || ""));
}
