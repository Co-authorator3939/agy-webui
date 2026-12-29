import { apiGet, bus, sessKey, state } from "./api.js";

let viewer;
function closeViewer() { viewer?.close(); }
bus.on("session:select", closeViewer);
bus.on("session:removed", closeViewer);

function el(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text || "";
  return node;
}

function button(label, action) {
  const b = el("button", label);
  b.type = "button";
  b.className = "btn sm";
  b.onclick = action;
  return b;
}

export function showPin(pin, imageOnly = false) {
  closeViewer();
  const s = state.activeSession;
  const key = sessKey(s);
  const dialog = viewer = el("dialog");
  dialog.className = "pin-view";
  const head = el("header"), title = el("strong"), body = el("section");
  const done = button("返回對話", () => dialog.close());
  head.append(title, done);
  dialog.append(head, body);
  document.body.append(dialog);
  let request;
  dialog.onclose = () => {
    request?.abort();
    if (viewer === dialog) viewer = null;
    dialog.remove();
  };
  dialog.showModal();
  const current = signal => !signal.aborted && dialog.open && viewer === dialog && sessKey(state.activeSession) === key;
  const local = (state.messagesMap.get(key) || []).find((m,i) =>
    s.provider === "strata" ? i === pin.idx && m.role === pin.role :
    pin.historyId ? m.historyId === pin.historyId :
    m.role === pin.role && m.deliveryId && pin.fp === "d:" + m.deliveryId + ":" + m.role);
  const count = local?.images?.length || pin.imageCount || 0;

  async function display(n) {
    request?.abort();
    request = new AbortController();
    const {signal} = request;
    title.textContent = n ? "釘選圖片" : "釘選訊息與前後文";
    body.replaceChildren(el("p", "讀取中…"));
    try {
      let data;
      if (!n && local && !pin.historyId) {
        const rows = state.messagesMap.get(key);
        const idx = rows.indexOf(local), start = Math.max(0,idx-4);
        data = {messages:rows.slice(start,idx+5),focus:idx-start};
      } else if (n && local?.images?.[n-1]) data = {image: local.images[n-1]};
      else if (pin.historyId && pin.historyEnd) {
        const params = new URLSearchParams({around:pin.historyId, end:pin.historyEnd, cwd:s.cwd || ""});
        if (n) params.set("image", n);
        else params.set("view","preview");
        data = await apiGet("/api/sessions/" + s.provider + "/" + encodeURIComponent(s.id) + "/history?" + params, signal);
      } else throw Error("這則釘選沒有可用的歷史位置。請載入原訊息後重新釘選。");
      if (!current(signal)) return;
      body.replaceChildren();
      if (n) {
        const controls = el("nav");
        if (count > 1) {
          controls.append(button("上一張", () => display(n === 1 ? count : n-1)),
            el("span", n + " / " + count), button("下一張", () => display(n % count + 1)));
        }
        if (pin.historyId || local) controls.append(button("查看前後文", () => display(0)));
        const img = el("img");
        img.alt = "釘選圖片 " + n;
        img.onerror = () => img.replaceWith("圖片無法解碼");
        img.src = "data:" + data.image.mimeType + ";base64," + data.image.data;
        body.append(controls, img);
        return;
      }
      data.messages.forEach((m,i) => {
        const row = el("article");
        const focus = i === data.focus;
        row.classList.toggle("focus", focus);
        row.append(el("b", (focus ? "📌 " : "") + ({user:"你",assistant:"助手",system:"系統"}[m.role] || "") + "  " + m.ts),
          el("p", m.images?.length ? (m.text || "").replace(/\[圖片#\d+\]/g,"").trim() : m.text || "工具或系統紀錄"));
        for (const [index,im] of (m.images || []).entries()) {
          const thumb=el("img");
          thumb.alt="圖片 "+(index+1);
          thumb.src="data:"+im.mimeType+";base64,"+im.data;
          if (focus) row.append(button("",()=>display(index+1)));
          (focus ? row.lastChild : row).append(thumb);
        }
        if (focus && m.imageCount) row.append(button("查看圖片（" + m.imageCount + "）", () => display(1)));
        body.append(row);
      });
      const target = body.querySelector(".focus");
      body.scrollTop = target.offsetTop - Math.max(0, (body.clientHeight - target.offsetHeight)/2);
    } catch (e) {
      if (current(signal)) body.replaceChildren(el("p", e.message));
    }
  }
  display(imageOnly === true ? 1 : imageOnly || 0);
}
