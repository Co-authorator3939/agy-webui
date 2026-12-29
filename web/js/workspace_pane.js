/* Right Docked Workspace Pane: Real Path Breadcrumb, Safe Read-Only External Rules, Markdown Preview <-> Edit */
import { $, apiGet, apiPost, bus, escHtml, state } from "./api.js";
import { renderMarkdown, wireMarkdownInteractions } from "./markdown.js";
import { openStrataExplainModal } from "./modals.js";

let treeSeq = 0, fileSeq = 0;
let editorFile = null; // { cwd, rel, fullPath, binary, content, editing }

function resetPreview() {
  const view=$("wsPreviewView");
  view.classList.remove("html-preview","wide-preview");
  view.replaceChildren();
}

// Never grant a document the origin of the local API, even after opting into scripts.
function htmlPreview(file) {
  const view=$("wsPreviewView"), bar=document.createElement("div");
  bar.className="preview-actions";
  const caption=document.createElement("small");
  caption.textContent="網頁預覽";
  bar.append(caption);
  view.classList.add("html-preview");
  function action(label,click) {
    const b=document.createElement("button");
    b.type="button"; b.textContent=label; b.className="btn sm"; b.onclick=click;
    bar.append(b);
    return b;
  }
  const run=action("啟用互動",()=>draw(!interactive));
  run.title="只對信任的檔案啟用內嵌腳本。外部資源可能無法使用。";
  const source=action("原始碼",()=>{raw=!raw; draw(false);});
  const wide=action("放大",()=>{
    wide.textContent=view.classList.toggle("wide-preview")?"縮回":"放大";
  });
  wide.classList.add("preview-size");
  let interactive=false,raw=false;
  function draw(enabled) {
    interactive=enabled;
    caption.textContent=raw?"原始碼":enabled?"互動預覽":"網頁預覽";
    run.hidden=raw;
    run.textContent=enabled?"停用互動":"啟用互動";
    run.setAttribute("aria-pressed",String(enabled));
    source.textContent=raw?"網頁預覽":"原始碼";
    if(raw) {
      const code=document.createElement("pre");
      code.textContent=file.content;
      view.replaceChildren(bar,code);
      return;
    }
    const frame=document.createElement("iframe");
    frame.title=file.rel;
    frame.referrerPolicy="no-referrer";
    frame.setAttribute("sandbox",enabled?"allow-scripts":"");
    const policy="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src "+
      (enabled?"'unsafe-inline'":"'none'");
    const html='<!doctype html><meta http-equiv="Content-Security-Policy" content="'+policy+'"><meta name="referrer" content="no-referrer">'+file.content;
    if (enabled) {
      // srcdoc inherits the strict application CSP. Keep opt-in scripts in a separate document.
      frame.addEventListener("load",()=>frame.contentWindow?.postMessage(html, "*"),{once:true});
      frame.src="/web/preview-frame.html";
    } else frame.srcdoc=html;
    view.replaceChildren(bar,frame);
  }
  draw(false);
}

function renderEditorView() {
  resetPreview();
  if (!editorFile) return;
  const isEdit = Boolean(editorFile.editing);
  $("wsPreviewView").classList.toggle("hidden", isEdit);
  $("wsEditorArea").classList.toggle("hidden", !isEdit);
  $("wsSaveBtn").classList.toggle("hidden", !isEdit || editorFile.binary);
  $("wsModeToggleBtn").textContent = isEdit ? "預覽" : "編輯";
  $("wsModeToggleBtn").disabled = Boolean(editorFile.binary);

  if (!isEdit) {
    const isMd = /\.(md|markdown)$/i.test(editorFile.rel);
    if(editorFile.preview){
      const img=document.createElement("img");
      img.src=editorFile.preview;img.alt=editorFile.rel;img.style.maxWidth="100%";
      const file=editorFile;
      const attach=document.createElement("button");
      attach.type="button";
      attach.className="btn sm ws-attach-image";
      attach.textContent="＋ 把圖片加入訊息";
      attach.onclick=()=>{
        if(!state.activeSession || editorFile!==file) return;
        const [header,encoded]=file.preview.split(",");
        const type=header.slice(5).split(";")[0];
        const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
        bus.emit("composer:addFile",new File([bytes],file.rel.split(/[\\/]/).pop(),{type}));
      };
      $("wsPreviewView").replaceChildren(attach,img);
    } else if (editorFile.binary && !editorFile.truncated) {
      $("wsPreviewView").innerHTML = `<div style="color:#94a3b8;">（二進位檔案，不支援文字預覽）</div>`;
    } else if (!editorFile.binary && /\.html?$/i.test(editorFile.rel)) {
      htmlPreview(editorFile);
    } else if (isMd) {
      $("wsPreviewView").innerHTML = renderMarkdown(editorFile.content || "");
    } else {
      const numbered = (editorFile.content || "").split("\n").map((l, i) => `${String(i + 1).padStart(3, " ")} | ${l}`).join("\n");
      $("wsPreviewView").innerHTML = `<pre style="margin:0;white-space:pre-wrap;font-family:var(--mono);font-size:12px;">${escHtml(numbered)}</pre>`;
    }
  }
}

let fileMenu;
function closeFiles() {
  fileMenu?.remove();
  fileMenu = null;
}

async function createHere(cwd, rel, kind) {
  if (!cwd) return;
  const name = prompt(kind === "dir" ? "新資料夾名稱" : "新檔案名稱（例如 notes.md）");
  if (!name?.trim()) return;
  const ticket = treeSeq;
  try {
    const result = await apiPost("/api/workspace/create", {cwd, rel, name:name.trim(), kind});
    if (ticket !== treeSeq) return;
    const load = loadWorkspaceTree(cwd,rel);
    const current = treeSeq;
    await load;
    if (kind === "file" && current === treeSeq) await openFileEditor(cwd,result.rel,true);
  } catch (err) { alert("建立失敗 · " + err.message); }
}

function filesMenu(e, item) {
  e.preventDefault();
  e.stopPropagation();
  closeFiles();
  const cwd = state.activeWsCwd;
  if (!cwd) return;
  const rel = !item ? state.activeRel : item.isDir ? item.rel : item.rel.split("/").slice(0,-1).join("/");
  const menu = fileMenu = document.createElement("div");
  menu.className = "ctx-menu file-menu";
  const add = (text,fn) => {
    const btn = document.createElement("button");
    btn.textContent = text;
    btn.onclick = () => { closeFiles(); fn(); };
    menu.append(btn);
  };
  if (item) {
    add(item.isDir ? "開啟資料夾" : "開啟預覽", () => item.isDir ? loadWorkspaceTree(cwd,item.rel) : openFileEditor(cwd,item.rel));
    if (!item.isDir) add("編輯檔案", () => openFileEditor(cwd,item.rel,true));
    add("複製相對路徑", () => navigator.clipboard.writeText(item.rel).catch(()=>alert("複製失敗")));
  }
  add("＋ 新文字檔", () => createHere(cwd,rel,"file"));
  add("＋ 新資料夾", () => createHere(cwd,rel,"dir"));
  add("重新整理", () => loadWorkspaceTree(cwd,state.activeRel));
  document.body.append(menu);
  menu.style.left = Math.max(0,Math.min(e.clientX, innerWidth-menu.offsetWidth-6))+"px";
  menu.style.top = Math.max(0,Math.min(e.clientY, innerHeight-menu.offsetHeight-6))+"px";
  menu.firstChild.focus();
}

export async function loadWorkspaceTree(cwd, rel = "") {
  closeFiles();
  if (!cwd) return;
  const ticket = ++treeSeq;
  ++fileSeq;
  $("wsSearchInput").value = "";
  // Auto-close editor if user switched to a different workspace folder
  if (editorFile && editorFile.cwd && editorFile.cwd.toLowerCase() !== cwd.toLowerCase()) {
    resetPreview();
    editorFile = null;
    $("wsEditor").classList.add("hidden");
  }
  state.activeWsCwd = cwd;
  state.activeRel = rel;
  const listEl = $("wsFileList");
  const crumbEl = $("wsBreadcrumb");
  const rulesBar = $("wsRulesBar");
  listEl.replaceChildren();
  crumbEl.replaceChildren();
  rulesBar.replaceChildren();

  try {
    const d = await apiGet(`/api/workspace/tree?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(rel)}`);
    if (ticket !== treeSeq) return;
    const rootPath = d.cwd || cwd;

    crumbEl.innerHTML = "";
    const rootBtn = document.createElement("button");
    rootBtn.type = "button"; rootBtn.className = "crumb-btn crumb-root"; rootBtn.textContent = rootPath;
    rootBtn.onclick = () => loadWorkspaceTree(rootPath, "");
    crumbEl.appendChild(rootBtn);
    let acc = "";
    for (const part of (rel || "").split("/").filter(Boolean)) {
      acc = acc ? `${acc}/${part}` : part;
      const target = acc;
      const sep = document.createElement("span"); sep.textContent = "\\";
      const pb = document.createElement("button"); pb.type = "button"; pb.className = "crumb-btn"; pb.textContent = part;
      pb.onclick = () => loadWorkspaceTree(rootPath, target);
      crumbEl.append(sep, pb);
    }

    if (!rel) {
      const names = new Set((d.entries || []).map((e) => e.name));
      rulesBar.innerHTML = "";
      const home = state.activeSession?.hasHome ? {path:state.activeSession.cwd, project:state.activeSession.project} : null;
      if (home?.project && (home.path === cwd || home.project === cwd)) {
        const target = cwd === home.path ? home.project : home.path;
        const link = document.createElement("button");
        link.type = "button";
        link.className = "btn sm";
        link.textContent = cwd === home.path ? "查看關聯專案" : "回對話工作區";
        link.title = target;
        link.onclick = () => loadWorkspaceTree(target, "");
        rulesBar.append(link);
      }
      if (names.has("AGENTS.md")) {
        const b = document.createElement("button"); b.type = "button"; b.className = "btn sm accent"; b.textContent = "📄 AGENTS.md";
        b.onclick = () => openFileEditor(rootPath, "AGENTS.md");
        rulesBar.appendChild(b);
      }
      if (names.has("GEMINI.md")) {
        const b = document.createElement("button"); b.type = "button"; b.className = "btn sm accent"; b.textContent = "📄 GEMINI.md";
        b.onclick = () => openFileEditor(rootPath, "GEMINI.md");
        rulesBar.appendChild(b);
      }
      if (!names.has("AGENTS.md") && !names.has("GEMINI.md")) {
        const b = document.createElement("button"); b.type = "button"; b.className = "btn sm"; b.textContent = "+ 初始化規則檔";
        b.onclick = async () => {
          if (!confirm(`要在 ${rootPath} 建立 AGENTS.md 與 GEMINI.md 嗎？`)) return;
          await apiPost("/api/workspace/init_rules", { cwd: rootPath });
          if (ticket !== treeSeq) return;
          const loading = loadWorkspaceTree(rootPath, "");
          const current = treeSeq;
          await loading;
          if (current === treeSeq) openFileEditor(rootPath, "AGENTS.md");
        };
        rulesBar.appendChild(b);
      }
    }

    listEl.innerHTML = "";
    if (rel) {
      const up = document.createElement("button"); up.type = "button"; up.className = "file-row";
      up.innerHTML = `<span class="file-name">↩ ..（上一層）</span>`;
      up.onclick = () => loadWorkspaceTree(rootPath, rel.split("/").slice(0, -1).join("/"));
      listEl.appendChild(up);
    }
    for (const e of d.entries || []) {
      const row = document.createElement("button"); row.type = "button"; row.className = "file-row";
      const sz = e.isDir ? "" : (e.size < 1024 ? `${e.size} B` : `${(e.size / 1024).toFixed(1)} KB`);
      row.innerHTML = `<span class="file-name">${e.isDir ? "📁" : "📄"} ${escHtml(e.name)}</span><span class="file-size">${sz}</span>`;
      row.oncontextmenu = ev => filesMenu(ev, e);
      row.onclick = () => (e.isDir ? loadWorkspaceTree(rootPath, e.rel) : openFileEditor(rootPath, e.rel));
      listEl.appendChild(row);
    }
    if (!d.entries?.length) {
      listEl.innerHTML = `<div style="padding:14px 10px;color:#64748b;font-size:12px;">這個資料夾目前是空的</div>`;
    }
  } catch (err) {
    if (ticket !== treeSeq) return;
    listEl.innerHTML = `<div style="padding:12px;color:#fda4af;font-size:12px;">讀取失敗：${escHtml(err.message)}</div>`;
  }
}

export async function openFileEditor(cwd, rel, edit = false) {
  const ticket = ++fileSeq;
  resetPreview();
  editorFile = null;
  $("wsEditorArea").classList.add("hidden");
  $("wsPreviewView").classList.remove("hidden");
  $("wsEditor").classList.remove("hidden");
  $("wsEditorName").textContent = rel;
  $("wsEditorStatus").textContent = "";
  $("wsPreviewView").innerHTML = `<div style="color:#94a3b8;">載入中...</div>`;
  try {
    const d = await apiGet(`/api/workspace/file?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(rel)}`);
    if (ticket !== fileSeq) return;
    editorFile = { cwd, rel: d.rel, fullPath: d.fullPath, binary: d.binary || d.truncated, preview:d.preview, content: d.content || "", editing: edit && !d.binary && !d.truncated };
    $("wsEditorArea").value = editorFile.content;
    if(d.truncated) $("wsEditorStatus").textContent="部分預覽 · 不開放覆寫";
    editorFile.truncated=d.truncated;
    renderEditorView();
  } catch (err) {
    if (ticket !== fileSeq) return;
    $("wsPreviewView").textContent = "無法開啟：" + err.message;
  }
}

export async function openWorkspaceRulesSafe(cwd) {
  $("shell").classList.add("ws-open");
  $("toggleWsBtn").classList.add("active");
  const load = loadWorkspaceTree(cwd, "");
  const ticket = treeSeq;
  await load;
  if (ticket !== treeSeq) return;
  // Strictly read-only check: NEVER auto-create files in external directories!
  const d = await apiGet(`/api/workspace/tree?cwd=${encodeURIComponent(cwd)}`).catch(() => ({ entries: [] }));
  const names = new Set((d.entries || []).map((e) => e.name));
  if (ticket !== treeSeq) return;
  if (names.has("AGENTS.md")) openFileEditor(cwd, "AGENTS.md");
  else if (names.has("GEMINI.md")) openFileEditor(cwd, "GEMINI.md");
  else {
    $("wsEditor").classList.remove("hidden");
    $("wsEditorName").textContent = "尚無規則檔";
    resetPreview();
    editorFile = null;
    $("wsPreviewView").classList.remove("hidden");
    $("wsEditorArea").classList.add("hidden");
    $("wsSaveBtn").classList.add("hidden");
    $("wsPreviewView").innerHTML = `<div style="color:#94a3b8;">此資料夾尚未建立 <code>AGENTS.md</code> 或 <code>GEMINI.md</code>。<br>如需建立，請點上方「+ 初始化規則檔」。</div>`;
  }
}

export function initWorkspacePane() {
  const pane = open => {
    if(!open) ++fileSeq;
    if (!open && $("wsPreviewView").classList.contains("html-preview")) {
      resetPreview();
      $("wsEditor").classList.add("hidden");
    }
    $("shell").classList.toggle("ws-open", open);
    $("toggleWsBtn").classList.toggle("active", open);
    localStorage.setItem("agy.workspace.open", open ? "1" : "0");
  };
  pane(localStorage.getItem("agy.workspace.open") === "1");
  $("toggleWsBtn").onclick = () => {
    pane(!$("shell").classList.contains("ws-open"));
  };
  $("wsCloseBtn").onclick = () => pane(false);
  $("chatCwdBtn").onclick = () => {
    pane(true);
    const cwd = state.activeSession?.cwd || state.activeWsCwd;
    if (cwd) loadWorkspaceTree(cwd, "");
  };
  $("wsRefreshBtn").onclick = () => loadWorkspaceTree(state.activeWsCwd, state.activeRel);
  $("wsExplorerBtn").onclick = () => apiPost("/api/workspace/open", { cwd: state.activeWsCwd }).catch(() => {});
  $("wsNewFileBtn").onclick = () => createHere(state.activeWsCwd,state.activeRel,"file");
  $("wsNewDirBtn").onclick = () => createHere(state.activeWsCwd,state.activeRel,"dir");
  $("wsFileList").oncontextmenu = e => filesMenu(e);
  document.addEventListener("pointerdown", e => { if (!fileMenu?.contains(e.target)) closeFiles(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") {
    closeFiles();
    $("wsPreviewView").querySelector(".wide-preview .preview-size")?.click();
  } });
  window.addEventListener("blur",closeFiles);

  let timer = null;
  $("wsSearchInput").oninput = (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    const ticket = ++treeSeq;
    timer = setTimeout(async () => {
      if (ticket !== treeSeq) return;
      if (!q) { loadWorkspaceTree(state.activeWsCwd, state.activeRel); return; }
      const d = await apiGet(`/api/workspace/search?cwd=${encodeURIComponent(state.activeWsCwd)}&q=${encodeURIComponent(q)}`);
      if (ticket !== treeSeq) return;
      const listEl = $("wsFileList");
      listEl.innerHTML = "";
      for (const item of d.entries || []) {
        const row = document.createElement("button"); row.type = "button"; row.className = "file-row";
        row.innerHTML = `<span class="file-name">📄 ${escHtml(item.rel)}</span>`;
        row.oncontextmenu = ev => filesMenu(ev, item);
        row.onclick = () => openFileEditor(state.activeWsCwd, item.rel);
        listEl.appendChild(row);
      }
      if (!d.entries?.length) listEl.innerHTML = `<div style="padding:12px;color:#64748b;font-size:12px;">找不到符合「${escHtml(q)}」的檔案</div>`;
    }, 180);
  };

  $("wsEditorCloseBtn").onclick = () => {
    ++fileSeq;
    resetPreview();
    $("wsEditor").classList.add("hidden");
  };
  if ($("wsPreviewView")) {
    wireMarkdownInteractions($("wsPreviewView"), (path) => bus.emit("workspace:openFilePath", path));
  }
  $("wsModeToggleBtn").onclick = () => {
    if (!editorFile || editorFile.binary) return;
    editorFile.editing = !editorFile.editing;
    if (!editorFile.editing) editorFile.content = $("wsEditorArea").value;
    renderEditorView();
  };
  $("wsInsertBtn").onclick = () => {
    if (!editorFile?.fullPath) return;
    bus.emit("composer:insertText", `\`${editorFile.fullPath}\` `);
  };
  $("wsAskStrataBtn").onclick = () => {
    if (editorFile) openStrataExplainModal(editorFile.editing ? $("wsEditorArea").value : editorFile.content, editorFile.rel);
  };
  $("wsSaveBtn").onclick = async () => {
    if (!editorFile || editorFile.binary) return;
    try {
      const current = editorFile;
      const content = $("wsEditorArea").value;
      await apiPost("/api/workspace/file", { cwd: editorFile.cwd, rel: editorFile.rel, content });
      if (current !== editorFile) return;
      editorFile.content = content;
      $("wsEditorStatus").textContent = "✅ 已儲存 (" + new Date().toTimeString().slice(0, 8) + ")";
    } catch (err) {
      $("wsEditorStatus").textContent = "❌ 儲存失敗：" + err.message;
    }
  };

  // Restore saved right-pane width & editor height
  const savedWsW = Number(localStorage.getItem("agy_v2_ws_w") || "0");
  if (savedWsW >= 280 && savedWsW <= 900) document.documentElement.style.setProperty("--ws-w", `${savedWsW}px`);
  const savedEdH = Number(localStorage.getItem("agy_v2_ws_ed_h") || "0");
  if (savedEdH >= 120 && savedEdH <= 760) document.documentElement.style.setProperty("--ws-editor-h", `${savedEdH}px`);

  // Horizontal drag: left edge of right workspace pane
  $("wsResizer").addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = $("wsPane").getBoundingClientRect().width;
    const move = (e) => {
      const w = Math.round(Math.max(280, Math.min(window.innerWidth * 0.55, startW + (startX - e.clientX))));
      document.documentElement.style.setProperty("--ws-w", `${w}px`);
      try { localStorage.setItem("agy_v2_ws_w", String(w)); } catch {}
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  // Vertical drag: top edge of right preview/editor panel (上下調整！)
  $("wsEditorResizer")?.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = $("wsEditor").getBoundingClientRect().height;
    const maxH = Math.round($("wsPane").getBoundingClientRect().height * 0.82);
    const move = (e) => {
      const h = Math.round(Math.max(120, Math.min(maxH, startH + (startY - e.clientY))));
      document.documentElement.style.setProperty("--ws-editor-h", `${h}px`);
      try { localStorage.setItem("agy_v2_ws_ed_h", String(h)); } catch {}
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  bus.on("workspace:unavailable", (error) => {
    ++treeSeq;
    ++fileSeq;
    resetPreview();
    editorFile = null;
    closeFiles();
    state.activeWsCwd = "";
    state.activeRel = "";
    $("wsEditor").classList.add("hidden");
    $("wsRulesBar").replaceChildren();
    $("wsBreadcrumb").replaceChildren();
    $("wsFileList").textContent = error;
  });
  bus.on("workspace:load", ({ cwd, rel }) => loadWorkspaceTree(cwd, rel || ""));
  bus.on("workspace:openRules", ({ cwd }) => openWorkspaceRulesSafe(cwd));
  bus.on("workspace:openFilePath", (fullPath) => {
    if (!fullPath) return;
    const norm = fullPath.replace(/\//g, "\\");
    const roots = state.workspaces.flatMap(w => [w.path, ...(w.sessions || []).map(s => s.cwd)]);
    const path = roots.filter(p => p && norm.toLowerCase().startsWith(p.toLowerCase() + "\\"))
                      .sort((a,b) => b.length-a.length)[0];
    const ws = path && {path};
    if (ws) {
      $("shell").classList.add("ws-open");
      $("toggleWsBtn").classList.add("active");
      const rel = norm.slice(ws.path.length + 1).replace(/\\/g, "/");
      loadWorkspaceTree(ws.path, "");
      openFileEditor(ws.path, rel);
    }
  });
}
