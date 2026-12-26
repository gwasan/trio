export function workspaceClientSource(): string {
  return `const team = location.pathname.split("/")[2];
const state = {
  bot: "chief-of-staff",
  tab: "chat",
  snap: null,
  memoryView: "tree",
  memoryQuery: "",
  memoryType: "",
  memoryStatus: "active",
  memoryTeam: "",
  memoryPage: 1,
  memoryPageSize: 20,
  memory: null,
  memoryInspect: null,
  memorySelected: {},
};

async function api(path, options) {
  const response = await fetch("/team/" + team + path, {
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...(options && options.headers ? options.headers : {}) },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Request failed");
  return body;
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children || []) node.append(child);
  return node;
}

function renderBlocks(blocks) {
  const wrap = el("div", { class: "stack" });
  for (const block of blocks || []) {
    const payload = block.payload || {};
    if (block.kind === "option-card") wrap.append(renderCard(payload));
    else if (block.kind === "plan") {
      const card = el("div", { class: "card" }, [el("h3", { text: "Plan and acceptance criteria" })]);
      if (payload.humanGoal || payload.request) card.append(el("p", { text: "Human goal: " + (payload.humanGoal || payload.request) }));
      if (payload.engineeringBrief) card.append(el("p", { text: payload.engineeringBrief }));
      for (const item of payload.criteria || []) card.append(el("p", { text: item }));
      wrap.append(card);
    } else if (block.kind === "qa-evidence") {
      const card = el("div", { class: "card" }, [el("h3", { text: "QA evidence: " + (payload.verdict || "") })]);
      for (const item of payload.evidence || []) card.append(el("p", { text: item.assertion + " (" + item.status + ")" }));
      wrap.append(card);
    } else if (block.kind === "spend") {
      const pct = Math.min(100, Math.round(((payload.units || 0) / (payload.cap || 1000)) * 100));
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Spend and usage" }),
        el("p", { text: (payload.units || 0) + " units across " + (payload.turns || 0) + " turns" }),
        el("div", { class: "meter" }, [el("span", { style: "width:" + pct + "%" })]),
      ]));
    } else if (block.kind === "flow-preview") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Customer-first flow" }),
        el("p", { text: ((payload.nodes || []).length) + " nodes from Customer" }),
        el("button", { class: "ghost", text: "Open flow graph", onclick: () => showTab("graph") }),
      ]));
    } else if (block.kind === "completion") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Shipped" }),
        el("p", { text: "Live: " + (payload.liveUrl || "") }),
        el("p", { text: "Pull request: " + (payload.pullUrl || "") }),
        el("p", { text: "QA: " + (payload.qaVerdict || "") }),
      ]));
    } else if (block.kind === "custom-bot") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: payload.role || "Custom bot" }),
        el("p", { text: "Role: " + (payload.role || "") }),
        el("p", { text: "Skills: " + (payload.skills || "") }),
        el("p", { text: "Tools: " + ((payload.tools || []).join(", ")) }),
        el("p", { text: "Triggers: " + ((payload.triggers || []).join(", ")) }),
        el("p", { text: "Limits: " + (payload.limits || "") }),
      ]));
    } else if (block.kind === "handoff") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Written handoff" }),
        el("p", { text: (payload.sourceTeam || "") + " to " + (payload.targetTeam || "") }),
        el("p", { text: payload.issueUrl || payload.summary || "" }),
      ]));
    } else {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: payload.state || block.kind }),
        el("p", { text: payload.stage || payload.text || "" }),
      ]));
    }
  }
  return wrap;
}

function renderCard(card) {
  const box = el("div", { class: "card", "data-card": card.id });
  box.append(el("h3", { text: card.title || "Decision" }));
  box.append(el("p", { text: card.prompt || "" }));
  const selected = new Set();
  const stepped = card.mode === "stepped" && Array.isArray(card.steps) && card.steps.length > 0;
  let stepIndex = 0;
  const stepPicks = [];
  const optionsHost = el("div", { class: "stack" });
  box.append(optionsHost);

  function paintOptions(options, prompt) {
    optionsHost.replaceChildren();
    if (prompt) optionsHost.append(el("p", { text: prompt }));
    for (const option of options || []) {
      const button = el("button", {
        class: "option" + (option.recommended ? " primary" : ""),
        type: "button",
        "data-option": option.id,
      });
      button.append(el("span", { class: "rank", text: String(option.rank || "") }));
      button.append(document.createTextNode(" " + option.label + (option.recommended ? " · Primary / Recommended" : "")));
      if (option.detail) button.append(el("div", { text: option.detail }));
      button.addEventListener("click", async () => {
        if (card.mode === "multi") {
          if (selected.has(option.id)) selected.delete(option.id);
          else selected.add(option.id);
          button.setAttribute("aria-pressed", selected.has(option.id) ? "true" : "false");
          return;
        }
        if (stepped) {
          stepPicks[stepIndex] = option.id;
          stepIndex += 1;
          if (stepIndex < card.steps.length) {
            paintOptions(card.steps[stepIndex].options, card.steps[stepIndex].prompt);
            return;
          }
          await choose(card.id, stepPicks);
          return;
        }
        await choose(card.id, [option.id]);
      });
      optionsHost.append(button);
    }
  }

  if (stepped) paintOptions(card.steps[0].options, card.steps[0].prompt);
  else paintOptions(card.options || []);
  if (card.mode === "multi") {
    box.append(el("button", { class: "send", type: "button", text: "Confirm selection", onclick: () => choose(card.id, [...selected]) }));
  }
  if (card.skippable) box.append(el("button", { class: "ghost", type: "button", text: "Skip", onclick: () => choose(card.id, [], true) }));
  if (card.openEnded) {
    const input = el("input", { type: "text", placeholder: "Optional custom answer" });
    box.append(input);
    box.append(el("button", { class: "ghost", type: "button", text: "Send custom", onclick: () => choose(card.id, [], false, input.value) }));
  }
  return box;
}

async function choose(cardId, optionIds, skip, customText) {
  state.snap = await api("/select", {
    method: "POST",
    body: JSON.stringify({ bot: state.bot, cardId, optionIds, skip: !!skip, customText }),
  });
  await paint();
}

function selectionLabel(selection) {
  const ids = selection.optionIds || [];
  const labels = [];
  const messages = (state.snap && state.snap.messages) || [];
  for (const message of messages) {
    for (const block of message.blocks || []) {
      if (block.kind !== "option-card") continue;
      const card = block.payload || {};
      if (card.id !== selection.cardId) continue;
      const options = [...(card.options || []), ...((card.steps || []).flatMap((step) => step.options || []))];
      for (const id of ids) {
        const match = options.find((option) => option.id === id);
        labels.push(match ? match.label : id);
      }
    }
  }
  return (labels.length > 0 ? labels : ids).join(", ");
}

function paintChat() {
  const log = document.getElementById("chat-log");
  log.replaceChildren();
  const messages = (state.snap && state.snap.messages) || [];
  for (const message of messages) {
    const bubble = el("div", { class: "bubble " + message.role });
    bubble.append(el("div", { class: "who", text: message.role === "user" ? "You" : message.bot }));
    if (message.selection) bubble.append(el("span", { class: "pill", text: "Selected: " + selectionLabel(message.selection) }));
    else if (message.text) bubble.append(el("p", { text: message.text }));
    bubble.append(renderBlocks(message.blocks));
    log.append(bubble);
  }
}

function paintSwitcher() {
  const bar = document.getElementById("bot-switcher");
  bar.replaceChildren();
  const bots = (state.snap && state.snap.bots) || [];
  for (const bot of bots) {
    bar.append(el("button", {
      type: "button",
      text: bot.role,
      "aria-pressed": bot.id === state.bot ? "true" : "false",
      onclick: async () => {
        state.bot = bot.id;
        state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
        await paint();
      },
    }));
  }
}

function linkOrText(label, url) {
  const line = el("p", {});
  line.append(document.createTextNode(label + ": "));
  if (/^https?:\\/\\//.test(url)) line.append(el("a", { href: url, target: "_blank", rel: "noreferrer", text: url }));
  else line.append(document.createTextNode(url));
  return line;
}

function paintTasks() {
  const list = document.getElementById("task-list");
  list.replaceChildren();
  for (const task of (state.snap && state.snap.tasks) || []) {
    const card = el("div", { class: "card" }, [
      el("h3", { text: task.title }),
      el("p", { text: "Status: " + task.status }),
    ]);
    if (task.issueUrl) card.append(linkOrText("Issue", task.issueUrl));
    if (task.pullUrl) card.append(linkOrText("Pull request", task.pullUrl));
    if (task.qaVerdict) card.append(el("p", { text: "QA: " + task.qaVerdict }));
    if (task.qaEvidence) {
      let evidence = [];
      try { evidence = JSON.parse(task.qaEvidence); } catch { evidence = []; }
      if (Array.isArray(evidence) && evidence.length > 0) {
        for (const item of evidence) card.append(el("p", { text: (item.assertion || item.name || "check") + " (" + (item.status || "") + ")" }));
      } else {
        card.append(el("p", { text: task.qaEvidence }));
      }
    }
    list.append(card);
  }
}

function memoryParams() {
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
  const pick = el("input", { type: "checkbox" });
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
  for (const value of ["", "ProductCharter", "DomainRule", "GlossaryTerm", "Repository", "ServiceContract", "ApiContract", "Decision", "Squad"]) {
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
    nodes.forEach((node, index) => {
      const col = index % 2;
      const row = Math.floor(index / 2);
      positions[node.id] = { x: 12 + col * 170, y: 12 + row * 150 };
      const card = paintMemoryNode(node);
      card.classList.add("memory-gnode");
      card.style.left = positions[node.id].x + "px";
      card.style.top = positions[node.id].y + "px";
      stage.append(card);
    });
    const rows = Math.max(1, Math.ceil(nodes.length / 2));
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
  const pager = el("div", { class: "memory-toolbar" });
  pager.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Previous",
    onclick: async () => {
      if (state.memoryPage <= 1) return;
      state.memoryPage -= 1;
      await loadMemory();
      paintBots();
    },
  }));
  pager.append(el("span", { text: "Page " + state.memoryPage + " · " + total + " nodes" }));
  pager.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Next",
    onclick: async () => {
      state.memoryPage += 1;
      await loadMemory();
      paintBots();
    },
  }));
  pager.append(el("button", { type: "button", class: "ghost", text: "Bulk Purge", onclick: () => purgeMemory() }));
  host.append(pager);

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
  panel.append(el("div", { class: "card" }, [
    el("h3", { text: "Spend and usage" }),
    el("p", { text: usage.units + " units, " + usage.turns + " turns" }),
    el("div", { class: "meter" }, [el("span", { style: "width:" + pct + "%" })]),
  ]));
  for (const repo of (state.snap && state.snap.targetRepos) || []) {
    const card = el("div", { class: "card" }, [
      el("h3", { text: repo.name }),
      el("p", { text: repo.repo }),
    ]);
    if (repo.deployUrl) card.append(linkOrText("Live", repo.deployUrl));
    else card.append(el("p", { text: "No live URL configured" }));
    panel.append(card);
  }
  for (const bot of (state.snap && state.snap.bots) || []) {
    panel.append(el("div", { class: "card" }, [
      el("h3", { text: bot.role }),
      el("p", { text: bot.skills }),
      el("p", { text: "Limits: " + bot.limits }),
    ]));
  }
  panel.append(paintMemory());
}

function paintGraph() {
  const stage = document.getElementById("graph-stage");
  stage.replaceChildren();
  const graph = (state.snap && state.snap.graph) || { nodes: [], edges: [] };
  const hidden = new Set(((state.snap && state.snap.graphState && state.snap.graphState.hiddenConnections) || []));
  const collapsed = new Set(((state.snap && state.snap.graphState && state.snap.graphState.collapsed) || []));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "edges");
  stage.append(svg);
  const positions = {};
  const columns = {};
  for (const node of graph.nodes || []) {
    const col = node.column || 0;
    columns[col] = (columns[col] || 0);
    const x = 24 + col * 330;
    const y = 24 + columns[col] * 250;
    columns[col] += 1;
    positions[node.id] = { x, y };
    if (collapsed.has(node.id) && node.type !== "customer") continue;
    const card = el("article", { class: "gnode" + (node.changed ? " changed" : ""), "data-node": node.id });
    card.style.left = x + "px";
    card.style.top = y + "px";
    card.append(el("div", { class: "badge", text: node.type }));
    card.append(el("h3", { text: node.title }));
    if (node.path && node.path !== node.title) card.append(el("p", { text: node.path }));
    card.append(el("p", { text: "Owner: " + node.owner }));
    for (const attr of node.attributes || []) {
      if (attr.label === "Owner" || attr.label === "Path" || attr.label === "Folder") continue;
      card.append(el("p", { text: attr.label + ": " + attr.value }));
    }
    const toggle = el("button", {
      class: "ghost",
      type: "button",
      text: hidden.has(node.id) ? "Show connections" : "Hide connections",
      onclick: async () => {
        const next = new Set(hidden);
        if (next.has(node.id)) next.delete(node.id);
        else next.add(node.id);
        state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ hiddenConnections: [...next] }) });
        paintGraph();
      },
    });
    card.append(toggle);
    stage.append(card);
  }
  const placed = Object.values(positions);
  stage.style.minHeight = Math.max(576, ...placed.map((pos) => pos.y + 240), 576) + "px";
  stage.style.minWidth = Math.max(896, ...placed.map((pos) => pos.x + 280), 896) + "px";
  svg.setAttribute("width", stage.style.minWidth);
  svg.setAttribute("height", stage.style.minHeight);
  for (const edge of graph.edges || []) {
    if (hidden.has(edge.from) || hidden.has(edge.to)) continue;
    if (collapsed.has(edge.from) || collapsed.has(edge.to)) continue;
    const from = positions[edge.from];
    const to = positions[edge.to];
    if (!from || !to) continue;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const cardWidth = window.innerWidth <= 720 ? 212 : 224;
    const x1 = from.x + cardWidth;
    const y1 = from.y + 40;
    const x2 = to.x;
    const y2 = to.y + 40;
    const mx = (x1 + x2) / 2;
    path.setAttribute("d", "M " + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#9ca3af");
    path.setAttribute("stroke-width", "1.5");
    svg.append(path);
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    const gap = x2 - x1;
    label.setAttribute("class", "edge-label");
    if (gap > 140) {
      label.setAttribute("x", String(x2 - 8));
      label.setAttribute("text-anchor", "end");
      label.setAttribute("y", String(y2 - 10));
    } else {
      label.setAttribute("x", String(mx));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("y", String((y1 + y2) / 2 - 8));
    }
    label.textContent = edge.label;
    svg.append(label);
  }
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
  if (tab === "graph") {
    paintGraph();
    const canvas = document.getElementById("graph-canvas");
    if (canvas) canvas.scrollLeft = 0;
  }
}

async function paint() {
  paintSwitcher();
  paintChat();
  paintTasks();
  try {
    await loadMemory();
  } catch {
    state.memory = { groups: [], items: [], nodes: [], edges: [], total: 0 };
  }
  paintBots();
  if (state.tab === "graph") paintGraph();
}

async function boot() {
  for (const button of document.querySelectorAll("nav.tabs button")) {
    button.addEventListener("click", () => showTab(button.getAttribute("data-tab")));
  }
  document.getElementById("expand-all").addEventListener("click", async () => {
    state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ collapsed: [] }) });
    paintGraph();
  });
  document.getElementById("collapse-all").addEventListener("click", async () => {
    const ids = ((state.snap && state.snap.graph && state.snap.graph.nodes) || []).filter((node) => node.type !== "customer").map((node) => node.id);
    state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ collapsed: ids }) });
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
