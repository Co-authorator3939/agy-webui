import { $, getRun, sessKey, state } from "./api.js";

const levels = [
  ["default", "Default（模型預設）"], ["off", "Off（關閉思考）"],
  ["low", "Low（精簡）"], ["medium", "Medium（標準）"],
  ["high", "High（深度）"], ["xhigh", "Xhigh（極致）"]
];

export function localOptions(key) {
  const run = getRun(key);
  if (run.settings) return run.settings;
  let options = {}, old = null;
  try {
    old = localStorage.getItem("agy.think." + key);
    const saved = JSON.parse(localStorage.getItem("agy.local." + key));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) options = saved;
  } catch {}
  if (!levels.some(([value]) => value === options.effort)) {
    options.effort = old === "false" ? "off" : "default";
  }
  run.settings = options;
  return options;
}

export function saveLocal(key, options) {
  getRun(key).settings = options;
  try {
    localStorage.setItem("agy.local." + key, JSON.stringify(options));
    localStorage.removeItem("agy.think." + key);
  } catch { alert("已在本頁套用，瀏覽器無法保存設定。"); }
  if (sessKey(state.activeSession) === key) localControls(key);
}

export function localControls(key) {
  const box = $("configBar");
  const options = localOptions(key);
  const data = state.localCatalog;
  const models = data?.models || [];
  const chosen = options.modelId || "";
  const actual = chosen || models[0] || "";
  const cap = data?.contexts?.[actual];
  const note = "Default 不傳模板參數。其他檔位需模型服務支援 chat_template_kwargs。";
  const choices = [["", models.length ? "自動 · " + models[0] : data?.online === false ? "離線" : "自動"]];
  for (const id of models) choices.push([id, id]);
  if (chosen && !models.includes(chosen)) choices.push([chosen, "待確認 · " + chosen]);
  function select(id, label, values, current, title, update) {
    const el = document.createElement("select");
    el.className = "cfg-select";
    el.id = id;
    el.setAttribute("aria-label", label);
    el.title = title;
    for (const [value, text] of values) {
      const opt = new Option(label + " · " + text, value);
      if (id === "localModel" && value) opt.title = value;
      el.add(opt);
    }
    el.value = current;
    el.onchange = () => {
      const next = {...localOptions(key)};
      update(next, el.value);
      saveLocal(key, next);
      $(id)?.focus({preventScroll:true});
    };
    return el;
  }
  const model = select("localModel", "本地模型", choices, chosen,
    (actual || "由本地服務決定") + (cap ? " · 上限 " + cap.toLocaleString() + " tokens" : "") +
    "。切換可能需要重新載入模型，會影響共用這台主機的請求。",
    (o, v) => { if (v) o.modelId = v; else delete o.modelId; });
  const effort = select("localEffort", "Thinking", levels, options.effort, note + " 已排隊的訊息保留原設定。",
    (o, v) => { o.effort = v; });
  const rules = select("localRules", "工作區規則", [["auto", "自動"], ["skip", "略過"]],
    options.useWorkspaceRules === true ? "auto" : "skip",
    "自動附上這個工作區的 AGENTS.md，找不到時改用 GEMINI.md。略過只影響下一次起的請求。",
    (o, v) => { o.useWorkspaceRules = v === "auto"; });
  box.replaceChildren(model, effort, rules);
}

export function localPayload(key) {
  const snapshot = {...localOptions(key)};
  // Bind Auto to the advertised default at enqueue time, before any later refresh.
  if (!snapshot.modelId && state.localCatalog?.models?.length) snapshot.modelId = state.localCatalog.models[0];
  return snapshot;
}
