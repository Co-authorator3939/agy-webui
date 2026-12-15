/* ============================================================================
 * AGY WebUI — Interactive ask_question Card Engine
 * Extracted from agy_webui/index.html (L3477-L3927)
 * F5 / Room Switch / History Aware
 * ============================================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const ASKQ_STORE_KEY = "agy_askq_state_v1";

  const escHtml = window.AgyCommon.escHtml;

  function fmtLocalTime(iso) {
    if (typeof window.formatLocalTime === "function") return window.formatLocalTime(iso);
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return "";
    }
  }

  function hashStr32(s) {
    let h = 5381;
    const str = String(s || "");
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) + h) ^ str.charCodeAt(i);
    }
    return (h >>> 0).toString(16);
  }

  function parseAskQuestionInput(tc) {
    if (!tc || typeof tc !== "object") return null;
    const titleHint = String(tc.title || tc.name || tc.toolName || "").toLowerCase();
    const candidates = [tc.rawInput, tc.input, tc.arguments, tc.params];
    for (let cand of candidates) {
      if (!cand) continue;
      if (typeof cand === "string") {
        if (!titleHint.includes("ask_question") && !cand.includes('"questions"')) continue;
        try { cand = JSON.parse(cand); } catch { continue; }
      }
      if (!cand || typeof cand !== "object") continue;
      let qs = cand.questions;
      if (typeof qs === "string") {
        try { qs = JSON.parse(qs); } catch { continue; }
      }
      if (!Array.isArray(qs) || !qs.length) continue;
      if (!titleHint.includes("ask_question") && !qs.every((q) => q && typeof q === "object" && q.question && Array.isArray(q.options))) {
        continue;
      }
      const norm = [];
      for (const q of qs) {
        if (!q || typeof q !== "object") continue;
        const qText = String(q.question || "").trim();
        const opts = Array.isArray(q.options)
          ? q.options
              .map((o) => {
                if (o && typeof o === "object") {
                  const lbl = String(o.label || o.text || o.title || o.value || "").trim();
                  const desc = String(o.description || "").trim();
                  return lbl && desc && !lbl.includes(desc) ? `${lbl}（${desc}）` : lbl;
                }
                let s = String(o || "").trim();
                // Clean up Python-stringified option dicts like "{'label': '...', 'is_multi_select': False}"
                const pyDict = s.match(/^\{\s*['"](?:label|text|title|value)['"]\s*:\s*(['"])([\s\S]*?)\1(?:\s*,[\s\S]*)?\}$/);
                if (pyDict && pyDict[2]) s = pyDict[2].trim();
                return s;
              })
              .filter(Boolean)
          : [];
        if (!qText || !opts.length) continue;
        norm.push({
          question: qText,
          isMulti: Boolean(q.is_multi_select || q.isMultiSelect),
          options: opts,
        });
      }
      if (norm.length) return norm;
    }
    return null;
  }

  function splitRecommendedOption(rawOpt) {
    const s = String(rawOpt || "").trim();
    const m = s.match(/^\(\s*Recommended\s*\)\s*|^（\s*推薦\s*）\s*|^\[推薦\]\s*/i);
    if (m) {
      return { label: s.slice(m[0].length).trim() || s, raw: s, recommended: true };
    }
    return { label: s, raw: s, recommended: false };
  }

  function loadAskQStore() {
    try {
      const raw = localStorage.getItem(ASKQ_STORE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === "object") ? parsed : {};
    } catch {
      return {};
    }
  }

  function loadAskQState(key) {
    if (!key) return null;
    const store = loadAskQStore();
    return store[key] || null;
  }

  function saveAskQState(key, data) {
    if (!key || !data) return;
    try {
      const store = loadAskQStore();
      store[key] = { ...data, updatedAt: Date.now() };
      const keys = Object.keys(store);
      if (keys.length > 150) {
        keys.sort((a, b) => (store[a]?.updatedAt || 0) - (store[b]?.updatedAt || 0));
        for (const k of keys.slice(0, keys.length - 150)) delete store[k];
      }
      localStorage.setItem(ASKQ_STORE_KEY, JSON.stringify(store));
    } catch {}
  }

  function computeAskQKey(sid, questions, cardEl) {
    const contentSig = hashStr32(JSON.stringify(questions.map((q) => [q.question, q.isMulti ? 1 : 0, q.options])));
    // Count prior cards in #chat with same contentSig so repeated identical questions never collide across F5/history
    let occ = 0;
    const all = document.querySelectorAll(`#chat .askq-card[data-askq-sig="${contentSig}"]`);
    for (const el of all) {
      if (el === cardEl) break;
      occ++;
    }
    return `${sid || "__"}:${contentSig}:${occ}`;
  }

  function formatAskQAnswerText(questions, st) {
    const lines = ["[互動選擇回覆]"];
    questions.forEach((q, qi) => {
      const picked = Array.isArray(st.selections?.[qi]) ? st.selections[qi] : [];
      const vals = [];
      for (const oi of picked) {
        if (q.options[oi] !== undefined) {
          vals.push(splitRecommendedOption(q.options[oi]).label);
        }
      }
      if (st.otherChecked?.[qi]) {
        const ot = String(st.otherTexts?.[qi] || "").trim();
        vals.push(ot ? `其他：${ot}` : "其他");
      }
      lines.push(`${qi + 1}. ${q.question}`);
      lines.push(`   → ${vals.length ? vals.join("；") : "（未選擇）"}`);
    });
    return lines.join("\n");
  }

  function renderAskQuestionCard(card, tc, questions, msgWrap) {
    const appState = window.state || {};
    const contentSig = hashStr32(JSON.stringify(questions.map((q) => [q.question, q.isMulti ? 1 : 0, q.options])));
    const sid = appState.sessionId || "__";
    // Do not wipe user's in-progress selection if tool_call_update arrives for the exact same ask_question card
    if (card.classList.contains("askq-card") && card.dataset.askqSig === contentSig) {
      if (typeof card._syncAskQ === "function") card._syncAskQ();
      return;
    }

    // Deduplicate: when user submits an ask_question reply, state.activeAiMsg advances to the new AI turn;
    // the completing tool_call_update for the SAME ask_question can arrive in the new AI bubble.
    // Reuse/sync the existing card instead of spawning a second "待回答" card!
    const existingDup = Array.from(document.querySelectorAll("#chat .askq-card")).find(
      (el) => el !== card && el.dataset.askqSig === contentSig
    );
    if (existingDup) {
      if (typeof existingDup._syncAskQ === "function") existingDup._syncAskQ();
      card.style.display = "none";
      if (card.parentElement) card.remove();
      return;
    }

    card.className = "tool-card askq-card";
    card.dataset.askqSig = contentSig;
    const askqKey = computeAskQKey(sid, questions, card);
    card.dataset.askqKey = askqKey;

    const saved = loadAskQState(askqKey);
    const localSt = {
      status: saved?.status === "submitted" ? "submitted" : "draft",
      selections: (saved?.selections && typeof saved.selections === "object") ? { ...saved.selections } : {},
      otherChecked: (saved?.otherChecked && typeof saved.otherChecked === "object") ? { ...saved.otherChecked } : {},
      otherTexts: (saved?.otherTexts && typeof saved.otherTexts === "object") ? { ...saved.otherTexts } : {},
      submittedAt: saved?.submittedAt || 0,
      submittedText: saved?.submittedText || "",
      unlockedForEdit: false,
    };

    const hasAnyRecommended = questions.some((q) => q.options.some((o) => splitRecommendedOption(o).recommended));
    const rawJsonText = (() => {
      try { return JSON.stringify(tc.rawInput ?? { questions }, null, 2); } catch { return String(tc.rawInput || ""); }
    })();

    const qHtml = questions.map((q, qi) => {
      const typeTag = q.isMulti ? "可複選" : "單選";
      const optsHtml = q.options.map((rawOpt, oi) => {
        const parsed = splitRecommendedOption(rawOpt);
        const recBadge = parsed.recommended ? `<span class="askq-rec-badge">✨ 推薦</span>` : "";
        const ctrlCls = q.isMulti ? "is-check" : "is-radio";
        return `<button type="button" class="askq-opt" data-qi="${qi}" data-oi="${oi}">`
          + `<span class="askq-ctrl ${ctrlCls}"><span class="askq-ctrl-mark"></span></span>`
          + `<span class="askq-opt-num">${oi + 1}.</span>`
          + `<span class="askq-opt-body">${recBadge}<span class="askq-opt-txt">${escHtml(parsed.label)}</span></span>`
          + `</button>`;
      }).join("");
      const otherNum = q.options.length + 1;
      const otherCtrlCls = q.isMulti ? "is-check" : "is-radio";
      return `<div class="askq-qblock" data-qi="${qi}">`
        + `<div class="askq-qhead">`
        + `<span class="askq-qtitle"><span class="askq-qidx">Q${qi + 1}</span>${escHtml(q.question)}</span>`
        + `<span class="askq-qtype">${typeTag}</span>`
        + `</div>`
        + `<div class="askq-opts">${optsHtml}`
        + `<div class="askq-other-wrap">`
        + `<button type="button" class="askq-opt askq-opt-other" data-qi="${qi}" data-other="1">`
        + `<span class="askq-ctrl ${otherCtrlCls}"><span class="askq-ctrl-mark"></span></span>`
        + `<span class="askq-opt-num">${otherNum}.</span>`
        + `<span class="askq-opt-body"><span class="askq-opt-txt">其他（自行補充說明）</span></span>`
        + `</button>`
        + `<input type="text" class="askq-other-input" data-qi="${qi}" placeholder="輸入自訂回覆內容…" />`
        + `</div>`
        + `</div>`
        + `</div>`;
    }).join("");

    card.innerHTML =
      `<div class="askq-head">` +
      `<span class="askq-head-left"><span class="askq-ico">❓</span><span class="askq-title">請選擇偏好</span><span class="askq-count">${questions.length} 題</span></span>` +
      `<span class="askq-head-right"><span class="askq-status-pill">待回答</span><button type="button" class="askq-raw-btn" title="檢視原始問卷 JSON">&lt;/&gt;</button></span>` +
      `</div>` +
      `<div class="askq-body">${qHtml}</div>` +
      `<div class="askq-foot">` +
      `<div class="askq-foot-left"><span class="askq-hint">點選選項後按下送出（草稿會自動保存，重整或切對話也不會遺失）</span></div>` +
      `<div class="askq-foot-actions">` +
      (hasAnyRecommended ? `<button type="button" class="askq-btn askq-btn-rec" title="一鍵套用所有推薦選項">✨ 套用推薦</button>` : "") +
      `<button type="button" class="askq-btn askq-btn-reset" title="清除目前選擇">↺ 清除</button>` +
      `<button type="button" class="askq-btn askq-btn-unlock" style="display:none">✎ 重新作答</button>` +
      `<button type="button" class="askq-btn primary askq-btn-submit">🚀 送出回覆</button>` +
      `</div></div>` +
      `<pre class="askq-raw-pre" style="display:none">${escHtml(rawJsonText)}</pre>`;

    const isFollowUpUserMsgAfter = () => {
      const hostMsg = msgWrap || card.closest(".msg");
      if (!hostMsg) return false;
      let sib = hostMsg.nextElementSibling;
      while (sib) {
        if (sib.classList && sib.classList.contains("msg") && sib.classList.contains("user")) return true;
        sib = sib.nextElementSibling;
      }
      return false;
    };

    const countAnswered = () => {
      let n = 0;
      questions.forEach((q, qi) => {
        const hasPick = Array.isArray(localSt.selections[qi]) && localSt.selections[qi].length > 0;
        const hasOther = Boolean(localSt.otherChecked[qi]) && String(localSt.otherTexts[qi] || "").trim().length > 0;
        if (hasPick || hasOther) n++;
      });
      return n;
    };

    const persistDraft = () => {
      saveAskQState(askqKey, {
        status: localSt.status,
        selections: localSt.selections,
        otherChecked: localSt.otherChecked,
        otherTexts: localSt.otherTexts,
        submittedAt: localSt.submittedAt,
        submittedText: localSt.submittedText,
      });
    };

    const hideDuplicateFallbackText = () => {
      const hostMsg = msgWrap || card.closest(".msg");
      if (!hostMsg || !questions.length) return;
      const q0 = String(questions[0].question || "").trim();
      if (!q0) return;
      const candidates = hostMsg.querySelectorAll(".msg-body, .text-seg, .body, .seg-text");
      candidates.forEach((el) => {
        if (!el || el.contains(card)) return;
        // Only inspect text blocks that follow the ask_question card in DOM order
        if (!(card.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
        const txt = (el.textContent || "").trim();
        if (!txt || !txt.includes(q0) || !txt.includes("[1]")) return;
        const allMatch = questions.every((q) => {
          const qt = String(q.question || "").trim();
          return !qt || txt.includes(qt);
        });
        if (allMatch) {
          el.style.display = "none";
          el.dataset.askqDupHidden = "1";
        }
      });
    };

    const obsTarget = msgWrap || card.closest(".msg") || card.parentElement;
    if (!card._askqObs && obsTarget && typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(() => hideDuplicateFallbackText());
      obs.observe(obsTarget, { childList: true, subtree: true, characterData: true });
      card._askqObs = obs;
      setTimeout(() => {
        try { hideDuplicateFallbackText(); } catch {}
      }, 400);
    }

    const syncUi = () => {
      hideDuplicateFallbackText();
      const curState = window.state || {};
      const hasPastFollowUp = isFollowUpUserMsgAfter();
      const isSubmitted = localSt.status === "submitted" && !localSt.unlockedForEdit;
      const isPastLocked = !isSubmitted && hasPastFollowUp && !localSt.unlockedForEdit;
      const isLocked = isSubmitted || isPastLocked;

      card.classList.toggle("is-submitted", isSubmitted);
      card.classList.toggle("is-past", isPastLocked);
      card.classList.toggle("is-active", !isLocked);

      const pill = card.querySelector(".askq-status-pill");
      if (pill) {
        if (isSubmitted) {
          const t = localSt.submittedAt ? fmtLocalTime(new Date(localSt.submittedAt).toISOString()) : "";
          pill.textContent = t ? `✅ 已回覆 · ${t}` : "✅ 已回覆";
        } else if (isPastLocked) {
          pill.textContent = "🕘 歷史問卷";
        } else {
          const ans = countAnswered();
          pill.textContent = ans > 0 ? `作答中 ${ans}/${questions.length}` : "待回答";
        }
      }

      // Update option states
      questions.forEach((q, qi) => {
        const picked = new Set(Array.isArray(localSt.selections[qi]) ? localSt.selections[qi] : []);
        card.querySelectorAll(`.askq-opt[data-qi="${qi}"][data-oi]`).forEach((btn) => {
          const oi = Number(btn.dataset.oi);
          btn.classList.toggle("is-selected", picked.has(oi));
          btn.disabled = isLocked;
        });
        const otherBtn = card.querySelector(`.askq-opt-other[data-qi="${qi}"]`);
        const otherInp = card.querySelector(`.askq-other-input[data-qi="${qi}"]`);
        const isOtherOn = Boolean(localSt.otherChecked[qi]);
        if (otherBtn) {
          otherBtn.classList.toggle("is-selected", isOtherOn);
          otherBtn.disabled = isLocked;
        }
        if (otherInp) {
          if (otherInp.value !== String(localSt.otherTexts[qi] || "")) {
            otherInp.value = String(localSt.otherTexts[qi] || "");
          }
          otherInp.classList.toggle("show", isOtherOn);
          otherInp.disabled = isLocked;
        }
      });

      const ansCnt = countAnswered();
      const hintEl = card.querySelector(".askq-hint");
      const submitBtn = card.querySelector(".askq-btn-submit");
      const recBtn = card.querySelector(".askq-btn-rec");
      const resetBtn = card.querySelector(".askq-btn-reset");
      const unlockBtn = card.querySelector(".askq-btn-unlock");

      if (isLocked) {
        if (hintEl) {
          hintEl.textContent = isSubmitted
            ? "✅ 已送出你的選擇回覆（如需補充或修改，可點右側重新作答）"
            : "🕘 已有後續對話，此問卷已自動收斂為唯讀（可點右側重新作答）";
        }
        if (submitBtn) submitBtn.style.display = "none";
        if (recBtn) recBtn.style.display = "none";
        if (resetBtn) resetBtn.style.display = "none";
        if (unlockBtn) unlockBtn.style.display = "inline-flex";
      } else {
        if (unlockBtn) unlockBtn.style.display = "none";
        if (recBtn) recBtn.style.display = "inline-flex";
        if (resetBtn) resetBtn.style.display = ansCnt > 0 ? "inline-flex" : "none";
        if (submitBtn) {
          submitBtn.style.display = "inline-flex";
          if (curState.peekOnly) {
            submitBtn.disabled = true;
            submitBtn.textContent = "🔒 唯讀瀏覽中";
          } else {
            submitBtn.disabled = ansCnt === 0;
            submitBtn.textContent = curState.busy ? "📥 排隊送出回覆" : "🚀 送出回覆";
          }
        }
        if (hintEl) {
          if (ansCnt === 0) hintEl.textContent = "點選選項後按下送出（草稿會自動保存，F5 重整或切房也不會不見）";
          else if (ansCnt < questions.length) hintEl.textContent = `已填 ${ansCnt}/${questions.length} 題（可直接送出或繼續完成其他題）`;
          else hintEl.textContent = `✨ 全部 ${questions.length} 題都選好了，按下送出即可回覆！`;
        }
      }
    };

    card._syncAskQ = syncUi;

    // Bind option clicks
    card.querySelectorAll(".askq-opt[data-oi]").forEach((btn) => {
      btn.onclick = () => {
        const qi = Number(btn.dataset.qi);
        const oi = Number(btn.dataset.oi);
        const q = questions[qi];
        if (!q) return;
        const cur = Array.isArray(localSt.selections[qi]) ? [...localSt.selections[qi]] : [];
        if (q.isMulti) {
          const pos = cur.indexOf(oi);
          if (pos >= 0) cur.splice(pos, 1);
          else cur.push(oi);
          localSt.selections[qi] = cur.sort((a, b) => a - b);
        } else {
          localSt.selections[qi] = cur.includes(oi) ? [] : [oi];
          if (localSt.selections[qi].length) localSt.otherChecked[qi] = false;
        }
        persistDraft();
        syncUi();
      };
    });

    // Bind "Other" toggles & text inputs
    card.querySelectorAll(".askq-opt-other").forEach((btn) => {
      btn.onclick = () => {
        const qi = Number(btn.dataset.qi);
        const q = questions[qi];
        const next = !localSt.otherChecked[qi];
        localSt.otherChecked[qi] = next;
        if (next && q && !q.isMulti) {
          localSt.selections[qi] = [];
        }
        persistDraft();
        syncUi();
        if (next) {
          const inp = card.querySelector(`.askq-other-input[data-qi="${qi}"]`);
          if (inp) setTimeout(() => inp.focus(), 10);
        }
      };
    });

    card.querySelectorAll(".askq-other-input").forEach((inp) => {
      inp.oninput = () => {
        const qi = Number(inp.dataset.qi);
        localSt.otherTexts[qi] = inp.value;
        persistDraft();
        syncUi();
      };
      inp.onkeydown = (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          card.querySelector(".askq-btn-submit")?.click();
        }
      };
    });

    const recBtn = card.querySelector(".askq-btn-rec");
    if (recBtn) {
      recBtn.onclick = () => {
        questions.forEach((q, qi) => {
          const recIdxs = [];
          q.options.forEach((o, oi) => {
            if (splitRecommendedOption(o).recommended) recIdxs.push(oi);
          });
          if (recIdxs.length) {
            localSt.selections[qi] = q.isMulti ? recIdxs : [recIdxs[0]];
            localSt.otherChecked[qi] = false;
          }
        });
        persistDraft();
        syncUi();
      };
    }

    const resetBtn = card.querySelector(".askq-btn-reset");
    if (resetBtn) {
      resetBtn.onclick = () => {
        localSt.selections = {};
        localSt.otherChecked = {};
        localSt.otherTexts = {};
        persistDraft();
        syncUi();
      };
    }

    const unlockBtn = card.querySelector(".askq-btn-unlock");
    if (unlockBtn) {
      unlockBtn.onclick = () => {
        localSt.unlockedForEdit = true;
        syncUi();
      };
    }

    const rawBtn = card.querySelector(".askq-raw-btn");
    const rawPre = card.querySelector(".askq-raw-pre");
    if (rawBtn && rawPre) {
      rawBtn.onclick = () => {
        const show = rawPre.style.display === "none";
        rawPre.style.display = show ? "block" : "none";
        rawBtn.classList.toggle("is-active", show);
      };
    }

    const submitBtn = card.querySelector(".askq-btn-submit");
    if (submitBtn) {
      submitBtn.onclick = async () => {
        const curState = window.state || {};
        if (countAnswered() === 0 || curState.peekOnly) return;
        const answerText = formatAskQAnswerText(questions, localSt);
        submitBtn.disabled = true;
        submitBtn.textContent = "送出中…";
        try {
          if (typeof window.sendPrompt === "function") {
            await window.sendPrompt("queue", answerText);
          }
          localSt.status = "submitted";
          localSt.submittedAt = Date.now();
          localSt.submittedText = answerText;
          localSt.unlockedForEdit = false;
          persistDraft();
          syncUi();
        } catch (e) {
          if (typeof window.log === "function") window.log("[ask_question] " + (e?.message || e));
          syncUi();
        }
      };
    }

    syncUi();
  }

  function syncAskQuestionHistoryStates() {
    document.querySelectorAll("#chat .askq-card").forEach((el) => {
      if (typeof el._syncAskQ === "function") el._syncAskQ();
    });
  }

  // Expose top-level API for zero-diff callers in index.html + structured namespace
  window.parseAskQuestionInput = parseAskQuestionInput;
  window.renderAskQuestionCard = renderAskQuestionCard;
  window.syncAskQuestionHistoryStates = syncAskQuestionHistoryStates;
  window.AskQuestionCardUI = {
    parseAskQuestionInput,
    renderAskQuestionCard,
    syncAskQuestionHistoryStates,
  };
})();
