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
        state.memoryView = view[0];
        state.memoryPage = 1;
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
  for (const value of ["", "ProductCharter", "DomainRule", "GlossaryTerm", "Repository", "ServiceContract", "Decision", "Squad"]) {
    type.append(el("option", { value, text: value === "" ? "All types" : value }));
  }
  type.value = state.memoryType;
  type.addEventListener("change", async () => {
    state.memoryType = type.value;
    state.memoryPage = 1;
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
    await loadMemory();
    paintBots();
  });
  const team = el("input", { type: "text", "aria-label": "Filter by team", placeholder: "Team" });
  team.value = state.memoryTeam;
  team.addEventListener("change", async () => {
    state.memoryTeam = team.value.trim();
    state.memoryPage = 1;
    await loadMemory();
    paintBots();
  });
  filters.append(search, type, status, team);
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
    const stage = el("div", { class: "memory-graph" });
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
      el("button", { type: "button", class: "ghost", text: "Edit", onclick: () => editMemory(node) }),
      el("button", { type: "button", class: "ghost", text: "Archive", onclick: () => archiveMemory(node) }),
      el("button", { type: "button", class: "ghost", text: "Bulk Purge", onclick: () => purgeMemory() }),
    ]);
    host.append(inspect);
  }
  return host;
}

function paintBots() {
  const panel = document.getElementById("bots-panel");
  panel.replaceChildren();
  const usage = (state.snap && state.snap.usage) || { units: 0, turns: 0 };
  const pct = Math.min(100, Math.round(((usage.units || 0) / 1000) * 100));
  const unitLabel = (usage.units || 0) === 1 ? "unit" : "units";
  const turnLabel = (usage.turns || 0) === 1 ? "turn" : "turns";
  panel.append(el("div", { class: "card" }, [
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
    panel.append(card);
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
          state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
          await paint();
        },
      }),
    ]);
    panel.append(card);
  }
  panel.append(paintMemory());
}

function showTab(tab) {
  state.tab = tab;
  document.body.setAttribute("data-tab", tab);
  for (const button of document.querySelectorAll("nav.tabs button")) {
    button.setAttribute("aria-selected", button.getAttribute("data-tab") === tab ? "true" : "false");
  }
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
  const switcher = document.getElementById("team-switch");
  if (switcher) {
    switcher.addEventListener("change", () => {
      location.href = "/team/" + switcher.value;
    });
  }
  for (const button of document.querySelectorAll("nav.tabs button")) {
    button.addEventListener("click", () => showTab(button.getAttribute("data-tab")));
  }
  document.getElementById("show-graph").addEventListener("click", () => {
    state.graphOpen = true;
    showTab("changes");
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
  document.getElementById("chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const field = document.getElementById("message");
    const message = field.value.trim();
    if (!message) return;
    field.value = "";
    const pending = el("div", { class: "card", text: "Working…" });
    document.getElementById("chat-log").append(pending);
    state.snap = await api("/chat", { method: "POST", body: JSON.stringify({ bot: state.bot, message }) });
    state.chatPage = 1;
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
