/* Clean Entry Point & Extensible Plugin Registry (window.AgyV2) */
import { initMonitor } from "./monitor.js";
import { initDaily } from "./daily.js";
import { initAnnotator } from "./annotator.js";
import { initTurnUx } from "./turn_ux.js";
import { initStepsTopbar } from "./tool_cards.js";
import { initBubbleNav } from "./bubble_nav.js";
import { initSettingsAndOrb } from "./settings_hub.js";
import { $, apiGet, bus, state, sessKey, saveCollapsedWs } from "./api.js";
import { initChat, openSession } from "./chat.js";
import { openNewChatModal, openNewWorkspaceModal } from "./modals.js";
import { initQuotaControls, initSidebarResizer, refreshQuota, renderSidebar } from "./sidebar.js";
import { initWorkspacePane, loadWorkspaceTree } from "./workspace_pane.js";

async function loadBootstrap(opts = {}) {
  const d = await apiGet("/api/bootstrap");
  state.library=d.library===true;
  state.workspaceUploads = d.workspaceUploads === true;
  state.workspaces = d.workspaces || [];
  const focus = opts.selectSession || opts.reveal;
  const sessions = state.workspaces.flatMap(w => w.sessions || []);
  const active = sessions.find(s => sessKey(s) === sessKey(state.activeSession));
  if (active && state.activeSession.hasHome && active.project !== state.activeSession.project) {
    state.activeSession.project = active.project;
    if (state.activeWsCwd === active.cwd && !state.activeRel) loadWorkspaceTree(active.cwd, "");
  }
  if (focus) {
    $("libraryFilter").value=focus.archived?"archive":"";
    if(focus.pinned)state.collapsedWs.delete("@pinned");
    const group = state.workspaces.find(w => w.sessions?.some(s => sessKey(s) === sessKey(focus)));
    if (group) {
      state.collapsedWs.delete(group.path.toLowerCase() || "@independent");
      saveCollapsedWs();
    }
    $("searchInput").value = "";
    if (state.filter && state.filter !== focus.provider) $("engineTabs").firstElementChild.click();
  }
  renderSidebar($("searchInput").value);
  if (opts.reveal) $("wsTree").querySelector(".sess-card.active")?.scrollIntoView({block:"center"});

  if (opts.focusWorkspace) {
    loadWorkspaceTree(opts.focusWorkspace, "");
  } else if (!state.activeWsCwd && state.workspaces.length) {
    state.activeWsCwd = state.workspaces.find(w=>w.path)?.path || "";
    loadWorkspaceTree(state.activeWsCwd, "");
  }

  if (opts.selectSession) {
    openSession(sessions.find(s => sessKey(s) === sessKey(opts.selectSession)) || opts.selectSession);
    return;
  }
  if (opts.selectFirst && !state.activeSession) {
    const saved = sessionStorage.getItem("agy.active");
    const previous = state.workspaces.flatMap(w => w.sessions || []).find(s => !s.archived && s.provider + ":" + s.id === saved);
    if (previous) { openSession(previous); return; }
    for (const w of state.workspaces) {
      const first=w.sessions?.find(s=>!s.archived);
      if (first) { openSession(first); return; }
    }
    refreshQuota("agy");
  }
}

// Public extension hook for future tabs/panels (Memory / Diary / Schedule / Analytics)
window.AgyV2 = {
  bus,
  state,
  registerNavTab({ id, label, onActivate }) {
    const nav = $("topNav");
    if (!nav || document.getElementById(`nav_${id}`)) return;
    const btn = document.createElement("button");
    btn.id = `nav_${id}`;
    btn.type = "button";
    btn.className = "btn sm";
    btn.textContent = label;
    btn.onclick = () => onActivate?.();
    nav.appendChild(btn);
  },
};

function initMobile() {
  const narrow = matchMedia("(max-width:780px)");
  const chats = $("mobileChats"), tools = $("mobileTools"), shade = $("dismissChats");
  const shell = $("shell");
  function drawer(open) {
    shell.classList.toggle("chats-open", open);
    shade.hidden = !open;
    chats.setAttribute("aria-expanded", String(open));
    $("viewHost").inert = open;
    if (open) $("sidebar").querySelector("button")?.focus({preventScroll:true});
  }
  function toolbar(open) {
    shell.classList.toggle("tools-open", open);
    tools.setAttribute("aria-expanded", String(open));
    tools.textContent = open ? "收合 ▴" : "工具 ▾";
  }
  const reset = () => { drawer(false); toolbar(false); };
  narrow.addEventListener("change", reset);
  chats.onclick = () => drawer(true);
  shade.onclick = () => { drawer(false); chats.focus(); };
  tools.onclick = () => toolbar(tools.getAttribute("aria-expanded") !== "true");
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !narrow.matches || document.querySelector("dialog[open],.modal-backdrop,.ctx-menu")) return;
    if (!shade.hidden) shade.click();
    else toolbar(false);
  });
  bus.on("session:select", reset);
}

function init() {
  initMobile();
  $("refreshBtn").onclick = () => loadBootstrap({});
  $("newChatBtn").onclick = $("emptyNewChatBtn").onclick = () => openNewChatModal(state.activeWsCwd, state.filter);
  $("newWsBtn").onclick = $("emptyNewWsBtn").onclick = () => openNewWorkspaceModal();
  $("libraryFilter").onchange=()=>renderSidebar($("searchInput").value);
  $("searchInput").oninput = (e) => renderSidebar(e.target.value);

  initSidebarResizer();
  initQuotaControls();
  if(["127.0.0.1","localhost","[::1]"].includes(location.hostname))
    window.AgyV2.registerNavTab({id:"briefings",label:"⏰ 排程與早報",onActivate:async()=> (await import("./briefings.js")).openBriefings()});
  initStepsTopbar();
  initSettingsAndOrb();
  initBubbleNav();
  initChat();
  initTurnUx();
  initDaily();
  initAnnotator();
  initMonitor();
  initWorkspacePane();
  // Only invalidate the list. Never broadcast prompts, paths or credentials.
  let channel, timer;
  if ("BroadcastChannel" in window) {
    channel = new BroadcastChannel("agy.workspace.list");
    // Share only the session identity. Each tab owns separate drafts.
    bus.on("session:removed", ({provider,id,remoteRemoval}) => {
      if (!remoteRemoval) channel.postMessage({removed:true, provider, id});
    });
    channel.onmessage = ({data}) => {
      if (data?.removed && typeof data.provider === "string" && typeof data.id === "string") {
        const {provider,id} = data;
        const active = state.activeSession;
        const sess = active?.provider === provider && active.id === id ? active : {provider,id};
        bus.emit("session:removed", {...sess,remoteRemoval:true});
      }
      clearTimeout(timer);
      timer = setTimeout(() => loadBootstrap().catch(() => {}), 250);
    };
  }
  bus.on("bootstrap:reload", opts => {
    channel?.postMessage("refresh");
    loadBootstrap(opts || {});
  });
  loadBootstrap({ selectFirst: true });
}

init();
