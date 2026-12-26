export function workspaceClientMemory(): string {
  return `function memoryParams() {
  const params = new URLSearchParams();
  params.set("view", state.memoryView);
  params.set("page", String(state.memoryPage));
  params.set("pageSize", String(state.memoryPageSize));
  if (state.memoryStatus) params.set("status", state.memoryStatus);
  if (state.memoryType) params.set("type", state.memoryType);
  if (state.memoryTeam) params.set("team", state.memoryTeam);
  if (state.memoryQuery) params.set("q", state.memoryQuery);
  params.set("sort", state.memorySort || "newest");
  return params.toString();
}

async function loadMemory() {
  state.memory = await api("/memory?" + memoryParams());
}

function memoryNodesFromView() {
  const payload = state.memory || {};
  if (state.memoryView === "tree") return (payload.groups || []).flatMap((group) => group.nodes || []);
  if (state.memoryView === "timeline") return (payload.items || []).map((item) => item.node);
  if (state.memoryView === "graph") return payload.nodes || [];
  return payload.items || [];
}

function memoryMeta(node) {
  return (node.type || "") + " · " + (node.team || "") + " · " + (node.status || "");
}

function memoryHistory(node) {
  const items = (state.memory && state.memory.items) || [];
  const match = items.find((item) => item.node && item.node.id === node.id);
  if (match && match.supersededTitle) return "Superseded " + match.supersededTitle;
  const edges = (state.memory && state.memory.edges) || [];
  const nodes = memoryNodesFromView();
  const outgoing = edges.find((edge) => edge.fromId === node.id && edge.relation === "supersedes");
  if (outgoing) {
    const previous = nodes.find((item) => item.id === outgoing.toId);
    return "Superseded " + (previous ? previous.title : outgoing.toId);
  }
  const incoming = edges.find((edge) => edge.toId === node.id && edge.relation === "supersedes");
  if (incoming) {
    const next = nodes.find((item) => item.id === incoming.fromId);
    return "Superseded by " + (next ? next.title : incoming.fromId);
  }
  if (node.status === "superseded") return "Superseded";
  return "No superseding history";
}

async function editMemory(node) {
  const next = window.prompt("Edit memory", node.content || "");
  if (next === null) return;
  const content = next.trim();
  if (!content) return;
  await api("/memory", { method: "POST", body: JSON.stringify({ id: node.id, title: node.title, content }) });
  await loadMemory();
  paintBots();
}

async function archiveMemory(node) {
  await api("/memory/archive", { method: "POST", body: JSON.stringify({ id: node.id }) });
  state.memoryInspect = null;
  await loadMemory();
  paintBots();
}

async function purgeMemory() {
  const ids = Object.keys(state.memorySelected).filter((id) => state.memorySelected[id]);
  const archived = memoryNodesFromView().filter((node) => node.status === "archived" || node.status === "superseded").map((node) => node.id);
  const chosen = ids.length > 0 ? ids : archived;
  if (chosen.length === 0) return;
  if (!window.confirm("Purge " + chosen.length + " archived or superseded memory nodes?")) return;
  await api("/memory/purge", { method: "POST", body: JSON.stringify({ ids: chosen }) });
  state.memorySelected = {};
  state.memoryInspect = null;
  await loadMemory();
  paintBots();
}

function paintMemoryNode(node, extra) {
  const card = el("article", { class: "card memory-node", "data-memory-node": node.id });
  const pick = el("input", { type: "checkbox", "aria-label": "Select memory node" });
  pick.checked = !!state.memorySelected[node.id];
  pick.addEventListener("change", () => {
    state.memorySelected[node.id] = pick.checked;
  });
  card.append(pick);
  card.append(el("h3", { text: node.title || "Memory" }));
  card.append(el("p", { class: "muted", text: memoryMeta(node) }));
  card.append(el("p", { text: node.content || "" }));
  if (extra) card.append(el("p", { class: "muted", text: extra }));
  pick.addEventListener("click", (event) => {
    event.stopPropagation();
  });
  card.addEventListener("click", (event) => {
    if (event.target === pick) return;
    state.memoryInspect = node;
    paintBots();
  });
  return card;
}

function paintMemory() {
  const host = el("section", { class: "memory-layer", "data-memory-view": state.memoryView });
  host.append(el("h2", { text: "Workspace memory" }));
  const views = el("div", { class: "memory-toolbar" });
  for (const view of [["tree", "Tree"], ["timeline", "Timeline"], ["graph", "Graph"]]) {
    views.append(el("button", {
      type: "button",
      class: "ghost",
      text: view[1],
      "aria-pressed": state.memoryView === view[0] ? "true" : "false",
      onclick: async () => {
        closeInspector();
        state.memoryView = view[0];
        state.memoryPage = 1;
        writeUrl(true);
        await loadMemory();
        paintBots();
      },
    }));
  }
  host.append(views);
  const filters = el("div", { class: "memory-filters" });
  const search = el("input", { type: "text", "aria-label": "Search memory", placeholder: "Search memory" });
  search.value = state.memoryQuery;
  const applySearch = async () => {
    state.memoryQuery = search.value.trim();
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  };
  search.addEventListener("change", applySearch);
  search.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      await applySearch();
    }
  });
  const type = el("select", { "aria-label": "Filter by type" });
  for (const value of ["", "ProductCharter", "DomainRule", "GlossaryTerm", "Repository", "ServiceContract", "ApiContract", "Decision", "Squad"]) {
    type.append(el("option", { value, text: value === "" ? "All types" : value }));
  }
  type.value = state.memoryType;
  type.addEventListener("change", async () => {
    state.memoryType = type.value;
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  });
  const status = el("select", { "aria-label": "Filter by status" });
  for (const value of ["", "active", "superseded", "archived"]) {
    status.append(el("option", { value, text: value === "" ? "All statuses" : value }));
  }
  status.value = state.memoryStatus;
  status.addEventListener("change", async () => {
    state.memoryStatus = status.value;
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  });
  const teamFilter = el("input", { type: "text", "aria-label": "Filter by team", placeholder: "Team" });
  teamFilter.value = state.memoryTeam;
  teamFilter.addEventListener("change", async () => {
    state.memoryTeam = teamFilter.value.trim();
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  });
  filters.append(search, type, status, teamFilter);
  filters.append(sortSelect(state.memorySort, async (value) => {
    state.memorySort = value;
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  }, false));
  filters.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Select failed",
    onclick: () => {
      for (const node of memoryNodesFromView()) {
        if (isFailedRow(node)) state.memorySelected[node.id] = true;
      }
      paintBots();
    },
  }));
  filters.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Select older than 30d",
    onclick: () => {
      for (const node of memoryNodesFromView()) {
        if (olderThan30d(node.updatedAt)) state.memorySelected[node.id] = true;
      }
      paintBots();
    },
  }));
  host.append(filters);

  if (state.memoryView === "tree") {
    const tree = el("div", { class: "memory-tree" });
    for (const group of (state.memory && state.memory.groups) || []) {
      const block = el("details", { open: "open", class: "card" });
      block.append(el("summary", {}, [el("h3", { text: group.title + " (" + ((group.nodes || []).length) + ")" })]));
      for (const node of group.nodes || []) block.append(paintMemoryNode(node));
      tree.append(block);
    }
    host.append(tree);
  } else if (state.memoryView === "timeline") {
    const list = el("div", { class: "stack" });
    for (const item of (state.memory && state.memory.items) || []) {
      const extra = item.node.updatedAt + " · " + item.node.team + (item.supersededTitle ? " · superseded " + item.supersededTitle : "");
      list.append(paintMemoryNode(item.node, extra));
    }
    host.append(list);
  } else {
    const vertical = window.innerWidth < 640;
    const stage = el("div", { class: "memory-graph" + (vertical ? " vertical" : "") });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "memory-edges");
    stage.append(svg);
    const nodes = (state.memory && state.memory.nodes) || [];
    const positions = {};
    const wide = window.innerWidth >= 720;
    nodes.forEach((node, index) => {
      const col = wide ? index % 2 : 0;
      const row = wide ? Math.floor(index / 2) : index;
      positions[node.id] = { x: 12 + col * 170, y: 12 + row * 150 };
      const card = paintMemoryNode(node);
      card.classList.add("memory-gnode");
      card.style.left = positions[node.id].x + "px";
      card.style.top = positions[node.id].y + "px";
      if (!wide) card.style.width = "calc(100% - 24px)";
      stage.append(card);
    });
    const rows = Math.max(1, wide ? Math.ceil(nodes.length / 2) : nodes.length);
    stage.style.minHeight = (rows * 150 + 24) + "px";
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", stage.style.minHeight);
    for (const edge of (state.memory && state.memory.edges) || []) {
      const from = positions[edge.fromId];
      const to = positions[edge.toId];
      if (!from || !to) continue;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "M " + (from.x + 70) + " " + (from.y + 24) + " L " + (to.x + 70) + " " + (to.y + 24));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "#9ca3af");
      path.setAttribute("stroke-width", "1.5");
      svg.append(path);
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", String((from.x + to.x) / 2 + 70));
      label.setAttribute("y", String((from.y + to.y) / 2 + 16));
      label.setAttribute("class", "edge-label");
      label.textContent = edge.relation;
      svg.append(label);
    }
    host.append(stage);
  }

  const total = (state.memory && (state.memory.total || ((state.memory.nodes || []).length) || memoryNodesFromView().length)) || 0;
  const pagerHost = el("div", { class: "memory-toolbar" });
  pager(pagerHost, state.memoryPage, total, state.memoryPageSize, async (page) => {
    state.memoryPage = page;
    writeUrl(true);
    await loadMemory();
    paintBots();
  }, async (pageSize) => {
    state.memoryPageSize = pageSize;
    state.memoryPage = 1;
    writeUrl(true);
    await loadMemory();
    paintBots();
  });
  pagerHost.append(el("button", { type: "button", class: "ghost", text: "Bulk Purge", onclick: () => purgeMemory() }));
  host.append(pagerHost);

  if (state.memoryInspect) {
    const node = state.memoryInspect;
    const inspect = el("div", { class: "card memory-inspect" }, [
      el("h3", { text: node.title || "Memory" }),
      el("p", { text: node.content || "" }),
      el("p", { class: "muted", text: memoryMeta(node) }),
      el("p", { class: "muted", text: "Team: " + (node.team || "") }),
      el("p", { class: "muted", text: memoryHistory(node) }),
      el("button", { type: "button", class: "ghost", text: "Edit", onclick: () => editMemory(node) }),
      el("button", { type: "button", class: "ghost", text: "Archive", onclick: () => archiveMemory(node) }),
      el("button", { type: "button", class: "ghost", text: "Bulk Purge", onclick: () => purgeMemory() }),
    ]);
    host.append(inspect);
    openInspector(node.title || "Memory", [
      el("p", { text: node.content || "" }),
      el("p", { class: "muted", text: memoryMeta(node) }),
    ]);
  }
  return host;
}

function paintBots() {
  const panel = document.getElementById("bots-panel");
  panel.replaceChildren();
  const roster = el("details", { class: "roster", open: "open" });
  roster.append(el("summary", { text: "Team Roster" }));
  const rosterBody = el("div", { class: "stack" });
  const usage = (state.snap && state.snap.usage) || { units: 0, turns: 0 };
  const pct = Math.min(100, Math.round(((usage.units || 0) / 1000) * 100));
  const unitLabel = (usage.units || 0) === 1 ? "unit" : "units";
  const turnLabel = (usage.turns || 0) === 1 ? "turn" : "turns";
  rosterBody.append(el("div", { class: "card" }, [
    el("h3", { text: "Spend and usage" }),
    el("p", { text: (usage.units || 0) + " " + unitLabel + ", " + (usage.turns || 0) + " " + turnLabel }),
    el("div", { class: "meter" }, [el("span", { style: "width:" + pct + "%" })]),
  ]));
  for (const repo of (state.snap && state.snap.targetRepos) || []) {
    const card = el("div", { class: "card" }, [
      el("h3", { text: repo.name }),
      chipLink(repo.repo, "https://github.com/" + repo.repo),
    ]);
    if (repo.deployUrl) card.append(chipLink("Live", repo.deployUrl));
    else card.append(el("p", { class: "muted", text: "No live URL configured" }));
    rosterBody.append(card);
  }
  for (const bot of (state.snap && state.snap.bots) || []) {
    const card = el("div", { class: "card" }, [
      el("h3", { text: bot.role }),
      el("p", { class: "muted", text: bot.skills }),
      el("p", { text: "Limits: " + bot.limits }),
      el("button", {
        type: "button",
        class: "ghost",
        text: "Open chat",
        onclick: async () => {
          state.bot = bot.id;
          showTab("chat");
          writeUrl(true);
          state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
          await paint();
        },
      }),
    ]);
    rosterBody.append(card);
  }
  roster.append(rosterBody);
  panel.append(roster);
  const memory = el("details", { class: "roster", open: "open" });
  memory.append(el("summary", { text: "Connected Workspace Memory" }));
  memory.append(paintMemory());
  panel.append(memory);
}

function showTab(tab) {
  state.tab = tab;
  document.body.setAttribute("data-tab", tab);
  for (const button of document.querySelectorAll(".nav-view")) {
    button.setAttribute("aria-selected", button.getAttribute("data-tab") === tab ? "true" : "false");
  }
  closeDrawer();
  closeOverflow();
  closeInspector();
  if (tab !== "bots") state.memoryInspect = null;
  if (tab !== "changes") state.graphInspect = null;
  for (const panel of document.querySelectorAll(".panel")) panel.classList.remove("active");
  const panel = document.getElementById(tab === "chat" ? "chat" : "panel-" + tab);
  if (panel) panel.classList.add("active");
  if (tab === "changes" && state.graphOpen) {
    paintGraph();
    const canvas = document.getElementById("graph-canvas");
    if (canvas) {
      canvas.hidden = false;
      canvas.scrollLeft = 0;
    }
  }
}

async function paint() {
  paintSwitcher();
  try { await loadChat(); } catch { state.chat = { items: [], total: 0 }; }
  paintChat();
  try { await loadTasks(); } catch { state.tasks = { items: [], total: 0 }; }
  paintTasks();
  try { await loadChanges(); } catch { state.changes = { items: [], total: 0 }; }
  paintChanges();
  try {
    await loadMemory();
  } catch {
    state.memory = { groups: [], items: [], nodes: [], edges: [], total: 0 };
  }
  paintBots();
  if (state.tab === "changes" && state.graphOpen) paintGraph();
}

async function boot() {
  readUrl();
  bindShell();
  showTab(state.tab);
  writeUrl(false);
  for (const button of document.querySelectorAll(".nav-view")) {
    button.addEventListener("click", () => {
      showTab(button.getAttribute("data-tab"));
      writeUrl(true);
    });
  }
  window.addEventListener("popstate", async () => {
    readUrl();
    showTab(state.tab);
    await paint();
  });
  window.addEventListener("resize", () => {
    if (state.tab === "changes" && state.graphOpen) paintGraph();
    if (state.tab === "bots" && state.memoryView === "graph") paintBots();
  });
  document.getElementById("show-graph").addEventListener("click", () => {
    state.graphOpen = true;
    showTab("changes");
    writeUrl(true);
    paintGraph();
  });
  document.getElementById("expand-all").addEventListener("click", async () => {
    state.graphOpen = true;
    state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ collapsed: [] }) });
    paintChanges();
    paintGraph();
  });
  document.getElementById("collapse-all").addEventListener("click", async () => {
    state.graphOpen = true;
    const ids = ((state.snap && state.snap.graph && state.snap.graph.nodes) || []).filter((node) => node.type !== "customer").map((node) => node.id);
    state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ collapsed: ids }) });
    paintChanges();
    paintGraph();
  });
  document.getElementById("graph-zoom-in").addEventListener("click", () => {
    state.graphZoom = Math.min(1.6, (state.graphZoom || 1) + 0.1);
    paintGraph();
  });
  document.getElementById("graph-zoom-out").addEventListener("click", () => {
    state.graphZoom = Math.max(0.5, (state.graphZoom || 1) - 0.1);
    paintGraph();
  });
  document.getElementById("graph-fit").addEventListener("click", () => {
    const canvas = document.getElementById("graph-canvas");
    const stage = document.getElementById("graph-stage");
    if (!canvas || !stage) return;
    const width = parseFloat(stage.style.minWidth || "896") || 896;
    state.graphZoom = Math.max(0.4, Math.min(1, canvas.clientWidth / width));
    paintGraph();
  });
  document.getElementById("chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (document.body.getAttribute("data-graphical") === "1") return;
    const field = document.getElementById("message");
    const message = field.value.trim();
    if (!message) return;
    field.value = "";
    const pending = el("div", { class: "card", text: "Working…" });
    document.getElementById("chat-log").append(pending);
    state.snap = await api("/chat", { method: "POST", body: JSON.stringify({ bot: state.bot, message }) });
    state.chatPage = 1;
    writeUrl(true);
    await paint();
  });
  state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
  await paint();
  const source = new EventSource("/team/" + team + "/events");
  source.onmessage = async () => {
    state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
    await paint();
  };
}

boot().catch((error) => {
  const log = document.getElementById("chat-log");
  if (log) log.append(el("div", { class: "card", text: error.message }));
});
`;
}
