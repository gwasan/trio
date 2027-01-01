export function workspaceClientMemory(): string {
  return `let memoryGraphWidth = 0;
let memoryGraphAvailH = 0;

function memoryParams() {
  const params = new URLSearchParams();
  params.set("view", state.memoryView);
  params.set("page", String(state.memoryPage));
  params.set("pageSize", String(state.memoryView === "graph" ? 100 : state.memoryPageSize));
  if (state.memoryStatus) params.set("status", state.memoryStatus);
  if (state.memoryType) params.set("type", state.memoryType);
  if (state.memoryTeam) params.set("team", state.memoryTeam);
  if (state.memoryQuery) params.set("q", state.memoryQuery);
  params.set("sort", state.memorySort || "newest");
  return params.toString();
}

let memoryLoadWait = null;
let memoryLoadKey = "";

async function loadMemory() {
  const key = memoryParams();
  if (memoryLoadWait && memoryLoadKey === key) return memoryLoadWait;
  const pending = loadMemoryPages();
  memoryLoadKey = key;
  memoryLoadWait = pending;
  try {
    return await pending;
  } finally {
    if (memoryLoadWait === pending) {
      memoryLoadWait = null;
      memoryLoadKey = "";
    }
  }
}

async function loadMemoryPages() {
  const generation = ++memoryLoadGeneration;
  const view = state.memoryView;
  const query = memoryParams();
  const first = await api("/memory?" + query);
  if (generation !== memoryLoadGeneration) return false;
  state.memory = first;
  if (!state.memory) return true;
  const total = Number(state.memory.total || 0);
  let page = 1;
  if (view === "graph") {
    const nodes = (state.memory.nodes || []).slice();
    const seen = new Set(nodes.map((node) => node.id));
    while (nodes.length < total && page < 20) {
      page += 1;
      const params = new URLSearchParams(query);
      params.set("page", String(page));
      const next = await api("/memory?" + params.toString());
      if (generation !== memoryLoadGeneration) return false;
      for (const node of next.nodes || []) {
        if (seen.has(node.id)) continue;
        nodes.push(node);
        seen.add(node.id);
      }
      state.memory = { ...next, nodes: nodes, edges: next.edges || state.memory.edges || [], total: total, page: 1 };
    }
  } else if (view === "tree") {
    const groups = (state.memory.groups || []).map((group) => ({ ...group, nodes: (group.nodes || []).slice() }));
    const seen = new Set(groups.flatMap((group) => group.nodes.map((node) => node.id)));
    while (seen.size < total && page < 20) {
      page += 1;
      const params = new URLSearchParams(query);
      params.set("page", String(page));
      const next = await api("/memory?" + params.toString());
      if (generation !== memoryLoadGeneration) return false;
      for (const group of next.groups || []) {
        let match = groups.find((item) => item.id === group.id);
        if (!match) {
          match = { ...group, nodes: [] };
          groups.push(match);
        }
        for (const node of group.nodes || []) {
          if (seen.has(node.id)) continue;
          match.nodes.push(node);
          seen.add(node.id);
        }
      }
    }
    if (generation !== memoryLoadGeneration) return false;
    state.memory = { ...state.memory, groups: groups, total: total, page: 1 };
  } else if (view === "timeline") {
    const items = (state.memory.items || []).slice();
    const seen = new Set(items.map((item) => item.node && item.node.id));
    while (items.length < total && page < 20) {
      page += 1;
      const params = new URLSearchParams(query);
      params.set("page", String(page));
      const next = await api("/memory?" + params.toString());
      if (generation !== memoryLoadGeneration) return false;
      for (const item of next.items || []) {
        const id = item.node && item.node.id;
        if (!id || seen.has(id)) continue;
        items.push(item);
        seen.add(id);
      }
    }
    if (generation !== memoryLoadGeneration) return false;
    state.memory = { ...state.memory, items: items, total: total, page: 1 };
  }
  return generation === memoryLoadGeneration;
}

async function reloadMemory() {
  if (await loadMemory()) paintBots();
}

function memoryNodesFromView() {
  const payload = state.memory || {};
  if (state.memoryView === "tree") return (payload.groups || []).flatMap((group) => group.nodes || []);
  if (state.memoryView === "timeline") return (payload.items || []).map((item) => item.node);
  if (state.memoryView === "graph") return payload.nodes || [];
  return payload.items || [];
}

function memoryTeamLabel(node) {
  if (node && (node.type === "ProductCharter" || node.type === "DomainRule" || node.type === "GlossaryTerm")) return "Workspace";
  return titleCase((node && node.team) || "");
}

function memoryTeamKey(node) {
  const team = String((node && node.team) || "").trim().toLowerCase();
  if (team) return team;
  return String((node && node.title) || "").trim().toLowerCase();
}

function memoryMeta(node) {
  return memoryKindLabel(node.type, node) + " · " + memoryTeamLabel(node) + " · " + statusLabel(node.status);
}

function isPackageNode(node) {
  return !!(node && (String(node.nodeKey || "").indexOf("package:") === 0 || String(node.title || "").indexOf("@") === 0));
}

function memoryLayerOf(node) {
  if (node.type === "Squad") return "team";
  if (node.type === "Repository" && isPackageNode(node)) return "package";
  if (node.type === "Repository") return "repo";
  if (node.type === "ApiContract" || node.type === "ServiceContract") return "contract";
  if (node.type === "Decision") return "decision";
  return "charter";
}

function memoryLayerLabel(id) {
  if (id === "team") return "Team";
  if (id === "repo") return "Repository";
  if (id === "package") return "Package";
  if (id === "contract") return "Contract";
  if (id === "decision") return "Decision";
  return "Knowledge";
}

function memoryTitle(node) {
  const title = String((node && node.title) || "Memory");
  if (node && node.type === "Squad") return titleCase(title);
  if (node && node.type === "Repository") {
    if (title.startsWith("@") || title.includes("/")) return title;
    const pool = ((state.memory && state.memory.nodes) || []).concat(memoryNodesFromView());
    const clash = pool.some((item) => item && item.type === "Squad" && String(item.title || "").toLowerCase() === title.toLowerCase());
    return clash ? title + " repository" : title;
  }
  if (/^[a-z][a-z0-9]*$/.test(title)) return titleCase(title);
  return title;
}

function wrapMemoryTitle(label, maxChars) {
  const text = String(label || "Memory").trim() || "Memory";
  const limit = Math.max(8, maxChars);
  const lines = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      lines.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("/", limit);
    if (cut < 1) cut = Math.max(rest.lastIndexOf("-", limit), rest.lastIndexOf(" ", limit), rest.lastIndexOf("_", limit), rest.lastIndexOf(".", limit));
    if (cut < 1) cut = limit;
    else cut += 1;
    const piece = rest.slice(0, cut).trim();
    lines.push(piece === "" ? rest.slice(0, limit) : piece);
    rest = rest.slice(piece === "" ? limit : cut).trim();
  }
  return lines.length > 0 ? lines : ["Memory"];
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
  await reloadMemory();
}

async function archiveMemory(node) {
  await api("/memory/archive", { method: "POST", body: JSON.stringify({ id: node.id }) });
  state.memoryInspect = null;
  await reloadMemory();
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
  await reloadMemory();
}

function paintMemoryNode(node, extra) {
  const card = el("article", { class: "card memory-node", "data-memory-node": node.id });
  const pick = el("input", { type: "checkbox", "aria-label": "Select memory node" });
  pick.checked = !!state.memorySelected[node.id];
  pick.addEventListener("change", () => {
    state.memorySelected[node.id] = pick.checked;
  });
  card.append(cardHead(memoryTitle(node), pick));
  card.append(el("p", { class: "muted", text: memoryMeta(node) }));
  const detail = memoryContent(node.content, node);
  if (detail) card.append(el("p", { class: detail === "No answer recorded yet." ? "muted" : "", text: detail }));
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

function memoryKindLabel(type, node) {
  if (type === "ProductCharter") return "Charter";
  if (type === "DomainRule") return "Rule";
  if (type === "GlossaryTerm") return "Glossary";
  if (type === "Repository") return isPackageNode(node) ? "Package" : "Repository";
  if (type === "ServiceContract") return "Service";
  if (type === "ApiContract") return "API contract";
  if (type === "Decision") return "Decision";
  if (type === "Squad") return "Team";
  return type || "Memory";
}

function memoryKindColor(type) {
  if (type === "ProductCharter") return "#0b1f3f";
  if (type === "Squad") return "#0f766e";
  if (type === "ApiContract" || type === "ServiceContract") return "#1d4e89";
  if (type === "Decision") return "#9a3412";
  if (type === "GlossaryTerm") return "#3f6212";
  if (type === "DomainRule") return "#6d28d9";
  if (type === "Repository") return "#334155";
  return "#0b1f3f";
}

function connectedMemory(node) {
  const edges = (state.memory && state.memory.edges) || [];
  const nodes = ((state.memory && state.memory.nodes) || []).concat(memoryNodesFromView());
  const related = [];
  for (const edge of edges) {
    if (edge.fromId !== node.id && edge.toId !== node.id) continue;
    const otherId = edge.fromId === node.id ? edge.toId : edge.fromId;
    const other = nodes.find((item) => item.id === otherId);
    related.push(titleCase(String(edge.relation || "Connected").replaceAll("_", " ")) + " · " + (other ? memoryTitle(other) : otherId));
  }
  return related;
}

function appendConnected(host, related) {
  if (!related || related.length === 0) {
    host.append(el("p", { class: "muted", text: "No connected nodes" }));
    return;
  }
  host.append(el("p", { class: "muted", text: "Connected:" }));
  const list = el("ul", { class: "connect-list" });
  for (const item of related) list.append(el("li", { text: item }));
  host.append(list);
}

function slotLabel(key) {
  const text = String(key || "");
  const cut = text.indexOf(":");
  if (cut < 1) return text;
  const prefix = text.slice(0, cut);
  const rest = text.slice(cut + 1).replaceAll("-", " ");
  const kinds = {
    squad: "Team",
    repo: "Repository",
    charter: "Charter",
    glossary: "Glossary",
    rule: "Rule",
    api: "API",
    package: "Package",
    route: "Route",
    token: "Token",
    schema: "Schema",
    decision: "Decision",
  };
  return (kinds[prefix] || statusLabel(prefix)) + " · " + titleCase(rest);
}

function titleCase(value) {
  return String(value || "").replace(/\\b\\w/g, (letter) => letter.toUpperCase());
}

function toolLabel(value) {
  const text = String(value || "");
  if (text.startsWith("secret://")) {
    const name = text.slice(9).replaceAll("-", " ");
    if (name === "github token") return "GitHub token";
    return titleCase(name);
  }
  if (text === "env:TRIO_QA_BASE_URL") return "QA base URL";
  if (text.startsWith("env:")) return titleCase(text.slice(4).replace(/^TRIO_/, "").replaceAll("_", " ").toLowerCase());
  return text;
}

function triggerLabel(value) {
  const text = String(value || "");
  const labels = {
    chat: "Chat",
    dispatch: "Dispatch",
    "handoff-from-engineer": "Handoff from Engineer",
    "gate-fail": "Gate fail",
    release: "Release",
    deploy: "Deploy",
    alert: "Alert",
  };
  return labels[text] || titleCase(text.replaceAll("-", " "));
}

function optionLabel(id) {
  const labels = {
    "approve-build": "Approve and build",
    "merge-deploy": "Merge and deploy",
    "hold-release": "Hold release",
    "approve-handoff": "Create written handoff",
    hold: "Hold for now",
  };
  return labels[id] || String(id || "").replaceAll("-", " ");
}

function chipList(items, className) {
  const list = el("ul", { class: className });
  for (const item of items || []) list.append(el("li", { text: String(item) }));
  return list;
}

function paintMemoryGraph(host) {
  const kinds = el("div", { class: "kind-pills", role: "toolbar", "aria-label": "Filter graph by kind" });
  const types = ["", "ProductCharter", "Squad", "ApiContract", "ServiceContract", "Decision", "GlossaryTerm", "DomainRule", "Repository"];
  for (const type of types) {
    kinds.append(el("button", {
      type: "button",
      class: "ghost",
      text: type === "" ? "All kinds" : memoryKindLabel(type),
      "aria-pressed": state.memoryKind === type ? "true" : "false",
      onclick: () => {
        state.memoryKind = type;
        paintBots();
      },
    }));
  }
  host.append(kinds);
  const tools = el("div", { class: "memory-toolbar graph-zoom" });
  tools.append(el("button", { type: "button", class: "ghost", text: "Zoom in", onclick: () => { state.memoryFit = false; state.memoryZoom = Math.min(1.8, (state.memoryZoom || 1) + 0.15); paintBots(); } }));
  tools.append(el("button", { type: "button", class: "ghost", text: "Zoom out", onclick: () => { state.memoryFit = false; state.memoryZoom = Math.max(0.7, (state.memoryZoom || 1) - 0.15); paintBots(); } }));
  tools.append(el("button", { type: "button", class: "ghost", text: "Fit to view", onclick: () => { state.memoryFit = true; paintBots(); } }));
  host.append(tools);

  const nodes = ((state.memory && state.memory.nodes) || [])
    .filter((node) => !state.memoryKind || node.type === state.memoryKind)
    .slice()
    .sort((left, right) => String(left.title || "").localeCompare(String(right.title || "")));
  const ids = new Set(nodes.map((node) => node.id));
  const edges = ((state.memory && state.memory.edges) || []).filter((edge) => ids.has(edge.fromId) && ids.has(edge.toId));
  const stage = el("div", { class: "memory-graph" });
  host.append(stage);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "memory-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Workspace memory graph");
  const panel = document.getElementById("panel-bots");
  const measured = memoryGraphWidth > 40 ? memoryGraphWidth : ((panel && panel.clientWidth) || stage.clientWidth || host.clientWidth || 0);
  const width = Math.max(280, Math.floor((measured > 40 ? measured : window.innerWidth - 48) - 8));
  memoryGraphWidth = width;
  const layerOrder = ["team", "repo", "package", "contract", "decision", "charter"];
  const layers = [];
  for (const id of layerOrder) {
    const items = nodes.filter((node) => memoryLayerOf(node) === id).slice().sort((left, right) => {
      const teamCmp = String(left.team || "").localeCompare(String(right.team || ""));
      if (teamCmp !== 0) return teamCmp;
      return memoryTitle(left).localeCompare(memoryTitle(right));
    });
    if (items.length > 0) layers.push({ id: id, items: items });
  }
  const compact = window.innerWidth < 768 && layers.length >= 2;
  const stacked = !compact && layers.length < 2;
  const topPad = window.innerWidth < 768 ? 16 : 12;
  const gutter = stacked ? 28 : compact ? 16 : 12;
  const colGap = stacked ? 0 : compact ? 10 : 28;
  const compactCols = 2;
  const minNode = width < 820 ? 112 : 148;
  const nodeW = stacked
    ? Math.max(168, width - gutter - 18)
    : compact
      ? Math.max(148, Math.floor((width - gutter * 2 - colGap) / compactCols))
      : Math.max(minNode, Math.floor((width - gutter - 20 - Math.max(0, layers.length - 1) * colGap) / Math.max(1, layers.length)));
  const canvasW = stacked || compact
    ? Math.max(width, compact ? gutter * 2 + compactCols * nodeW + colGap : width)
    : Math.max(width, gutter + layers.length * nodeW + Math.max(0, layers.length - 1) * colGap + 28);
  const titleLimit = Math.max(10, Math.floor((nodeW - 28) / 6.6));
  const wrapped = {};
  let nodeH = 56;
  for (const node of nodes) {
    wrapped[node.id] = wrapMemoryTitle(memoryTitle(node), titleLimit);
    nodeH = Math.max(nodeH, 26 + wrapped[node.id].length * 16);
  }
  const positions = {};
  const groupLabels = [];
  const gapY = stacked ? 22 : compact ? 12 : 16;
  let y = 28;
  let maxBottom = 28;
  if (stacked) {
    for (const layer of layers) {
      groupLabels.push({ x: gutter, y: y + 12, text: memoryLayerLabel(layer.id) });
      y += 20;
      for (const node of layer.items) {
        positions[node.id] = { x: gutter, y: y, w: nodeW, h: nodeH };
        y += nodeH + gapY;
      }
      y += 8;
    }
    maxBottom = y;
  } else if (compact) {
    const teamLayer = layers.find((layer) => layer.id === "team");
    const repoLayer = layers.find((layer) => layer.id === "repo");
    const packageLayer = layers.find((layer) => layer.id === "package");
    const contractLayer = layers.find((layer) => layer.id === "contract");
    const decisionLayer = layers.find((layer) => layer.id === "decision");
    const knowledgeLayer = layers.find((layer) => layer.id === "charter");
    const leftX = gutter;
    const rightX = gutter + nodeW + colGap;
    const placed = new Set();
    groupLabels.push({ x: leftX, y: 18, text: "Team" });
    groupLabels.push({ x: rightX, y: 18, text: "Owned" });
    let bandY = 32;
    const placeGrid = (items, startY) => {
      let cursor = startY;
      items.forEach((node, index) => {
        const col = index % compactCols;
        const row = Math.floor(index / compactCols);
        positions[node.id] = { x: col === 0 ? leftX : rightX, y: startY + row * (nodeH + gapY), w: nodeW, h: nodeH };
        placed.add(node.id);
        cursor = startY + (row + 1) * (nodeH + gapY);
      });
      return items.length === 0 ? startY : cursor;
    };
    if (teamLayer) {
      for (const teamNode of teamLayer.items) {
        const teamKey = memoryTeamKey(teamNode);
        const teamRepos = ((repoLayer && repoLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamPkgs = ((packageLayer && packageLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamContracts = ((contractLayer && contractLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamDecisions = ((decisionLayer && decisionLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        positions[teamNode.id] = { x: leftX, y: bandY, w: nodeW, h: nodeH };
        placed.add(teamNode.id);
        if (teamRepos[0]) {
          positions[teamRepos[0].id] = { x: rightX, y: bandY, w: nodeW, h: nodeH };
          placed.add(teamRepos[0].id);
        }
        let nextY = bandY + nodeH + gapY;
        if (teamRepos.length > 1) nextY = placeGrid(teamRepos.slice(1), nextY);
        nextY = placeGrid(teamPkgs, nextY);
        nextY = placeGrid(teamContracts, nextY);
        nextY = placeGrid(teamDecisions, nextY);
        bandY = Math.max(nextY, bandY + nodeH + gapY) + 10;
      }
    }
    const leftovers = nodes.filter((node) => !placed.has(node.id) && memoryLayerOf(node) !== "charter");
    bandY = placeGrid(leftovers, bandY);
    if (knowledgeLayer && knowledgeLayer.items.length > 0) {
      groupLabels.push({ x: leftX, y: bandY + 12, text: "Knowledge" });
      bandY = placeGrid(knowledgeLayer.items, bandY + 24);
    }
    maxBottom = bandY;
  } else {
    const layerX = {};
    for (let index = 0; index < layers.length; index += 1) {
      const layer = layers[index];
      const x = gutter + index * (nodeW + colGap);
      layerX[layer.id] = x;
      groupLabels.push({ x: x, y: 18, text: memoryLayerLabel(layer.id) });
    }
    const teamLayer = layers.find((layer) => layer.id === "team");
    const repoLayer = layers.find((layer) => layer.id === "repo");
    const packageLayer = layers.find((layer) => layer.id === "package");
    const contractLayer = layers.find((layer) => layer.id === "contract");
    const decisionLayer = layers.find((layer) => layer.id === "decision");
    const placed = new Set();
    let bandY = 32;
    if (teamLayer && layerX.team != null) {
      for (const teamNode of teamLayer.items) {
        const teamKey = memoryTeamKey(teamNode);
        const teamRepos = ((repoLayer && repoLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamPkgs = ((packageLayer && packageLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamContracts = ((contractLayer && contractLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const teamDecisions = ((decisionLayer && decisionLayer.items) || []).filter((node) => memoryTeamKey(node) === teamKey);
        const bandH = Math.max(
          nodeH,
          teamRepos.length * (nodeH + gapY) - (teamRepos.length > 0 ? gapY : 0),
          teamPkgs.length * (nodeH + gapY) - (teamPkgs.length > 0 ? gapY : 0),
          teamContracts.length * (nodeH + gapY) - (teamContracts.length > 0 ? gapY : 0),
          teamDecisions.length * (nodeH + gapY) - (teamDecisions.length > 0 ? gapY : 0),
        );
        positions[teamNode.id] = { x: layerX.team, y: bandY, w: nodeW, h: nodeH };
        placed.add(teamNode.id);
        teamRepos.forEach((node, repoIndex) => {
          if (layerX.repo == null) return;
          positions[node.id] = { x: layerX.repo, y: bandY + repoIndex * (nodeH + gapY), w: nodeW, h: nodeH };
          placed.add(node.id);
        });
        teamPkgs.forEach((node, pkgIndex) => {
          if (layerX.package == null) return;
          positions[node.id] = { x: layerX.package, y: bandY + pkgIndex * (nodeH + gapY), w: nodeW, h: nodeH };
          placed.add(node.id);
        });
        teamContracts.forEach((node, contractIndex) => {
          if (layerX.contract == null) return;
          positions[node.id] = { x: layerX.contract, y: bandY + contractIndex * (nodeH + gapY), w: nodeW, h: nodeH };
          placed.add(node.id);
        });
        teamDecisions.forEach((node, decisionIndex) => {
          if (layerX.decision == null) return;
          positions[node.id] = { x: layerX.decision, y: bandY + decisionIndex * (nodeH + gapY), w: nodeW, h: nodeH };
          placed.add(node.id);
        });
        bandY += bandH + gapY + 10;
      }
      maxBottom = Math.max(maxBottom, bandY);
    }
    for (const layer of layers) {
      const x = layerX[layer.id];
      let colY = layer.id === "charter" ? 32 : bandY;
      for (const node of layer.items) {
        if (placed.has(node.id)) continue;
        positions[node.id] = { x: x, y: colY, w: nodeW, h: nodeH };
        colY += nodeH + gapY;
      }
      maxBottom = Math.max(maxBottom, colY);
    }
  }
  const height = Math.max(280, maxBottom + 12);
  const viewH = height + topPad;
  svg.setAttribute("viewBox", "0 " + String(-topPad) + " " + canvasW + " " + viewH);

  const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
  const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
  marker.setAttribute("id", "memory-arrow");
  marker.setAttribute("markerWidth", "8");
  marker.setAttribute("markerHeight", "8");
  marker.setAttribute("refX", "7");
  marker.setAttribute("refY", "4");
  marker.setAttribute("orient", "auto");
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
  arrow.setAttribute("d", "M0,0 L8,4 L0,8 z");
  arrow.setAttribute("fill", "#0f766e");
  marker.append(arrow);
  defs.append(marker);
  svg.append(defs);

  const edgeLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
  edgeLayer.setAttribute("class", "memory-edges");
  svg.append(edgeLayer);
  for (const item of groupLabels) {
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.setAttribute("x", String(item.x));
    label.setAttribute("y", String(item.y));
    label.setAttribute("class", "memory-group-label");
    label.textContent = item.text;
    svg.append(label);
  }
  for (const edge of edges) {
    const from = positions[edge.fromId];
    const to = positions[edge.toId];
    if (!from || !to) continue;
    const fromCy = from.y + from.h / 2;
    const toCy = to.y + to.h / 2;
    let d = "";
    let lx = 0;
    let ly = 0;
    let showLabel = !stacked && !compact && edges.length <= 6;
    if (stacked) {
      if (to.y >= from.y + from.h - 2) {
        const x1 = from.x + from.w / 2;
        const y1 = from.y + from.h;
        const x2 = to.x + to.w / 2;
        const y2 = to.y;
        const midY = (y1 + y2) / 2;
        d = "M " + x1 + " " + y1 + " C " + x1 + " " + midY + ", " + x2 + " " + midY + ", " + x2 + " " + y2;
      } else {
        const gx = 14;
        d = "M " + from.x + " " + fromCy + " L " + gx + " " + fromCy + " L " + gx + " " + toCy + " L " + to.x + " " + toCy;
      }
      showLabel = false;
    } else if (compact) {
      const sameRow = Math.abs(fromCy - toCy) < Math.max(from.h, to.h) * 0.45;
      if (sameRow && to.x >= from.x + from.w - 2) {
        d = "M " + (from.x + from.w) + " " + fromCy + " L " + to.x + " " + toCy;
      } else if (sameRow && from.x >= to.x + to.w - 2) {
        d = "M " + from.x + " " + fromCy + " L " + (to.x + to.w) + " " + toCy;
      } else if (to.y >= from.y + from.h - 2) {
        const x1 = from.x + from.w / 2;
        const y1 = from.y + from.h;
        const x2 = to.x + to.w / 2;
        const y2 = to.y;
        if (Math.abs(x1 - x2) < 10) d = "M " + x1 + " " + y1 + " L " + x2 + " " + y2;
        else {
          const midY = y1 + Math.max(8, (y2 - y1) / 2);
          d = "M " + x1 + " " + y1 + " L " + x1 + " " + midY + " L " + x2 + " " + midY + " L " + x2 + " " + y2;
        }
      } else {
        const gx = 10;
        d = "M " + from.x + " " + fromCy + " L " + gx + " " + fromCy + " L " + gx + " " + toCy + " L " + to.x + " " + toCy;
      }
      showLabel = false;
    } else if (to.x >= from.x + from.w - 2) {
      const x1 = from.x + from.w;
      const x2 = to.x;
      const midX = (x1 + x2) / 2;
      d = "M " + x1 + " " + fromCy + " C " + midX + " " + fromCy + ", " + midX + " " + toCy + ", " + x2 + " " + toCy;
      lx = midX;
      ly = (fromCy + toCy) / 2 - 6;
      showLabel = showLabel && Math.abs(fromCy - toCy) < 90;
    } else if (from.x >= to.x + to.w - 2) {
      const x1 = from.x;
      const x2 = to.x + to.w;
      const midX = (x1 + x2) / 2;
      d = "M " + x1 + " " + fromCy + " C " + midX + " " + fromCy + ", " + midX + " " + toCy + ", " + x2 + " " + toCy;
      lx = midX;
      ly = (fromCy + toCy) / 2 - 6;
      showLabel = showLabel && Math.abs(fromCy - toCy) < 90;
    } else if (Math.abs(from.x - to.x) < 4) {
      if (to.y >= from.y + from.h - 2) {
        const x1 = from.x + from.w / 2;
        d = "M " + x1 + " " + (from.y + from.h) + " L " + x1 + " " + to.y;
      } else if (from.y >= to.y + to.h - 2) {
        const x1 = from.x + from.w / 2;
        d = "M " + x1 + " " + from.y + " L " + x1 + " " + (to.y + to.h);
      } else {
        const side = Math.min(canvasW - 8, from.x + from.w + 10);
        d = "M " + (from.x + from.w) + " " + fromCy + " L " + side + " " + fromCy + " L " + side + " " + toCy + " L " + (to.x + to.w) + " " + toCy;
      }
      showLabel = false;
    } else {
      const side = Math.min(canvasW - 10, Math.max(from.x + from.w, to.x + to.w) + 12);
      d = "M " + (from.x + from.w) + " " + fromCy + " L " + side + " " + fromCy + " L " + side + " " + toCy + " L " + (to.x + to.w) + " " + toCy;
      showLabel = false;
    }
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#0f766e");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("marker-end", "url(#memory-arrow)");
    path.setAttribute("data-memory-edge", edge.relation);
    edgeLayer.append(path);
    if (showLabel) {
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("x", String(lx));
      label.setAttribute("y", String(ly));
      label.setAttribute("class", "edge-label");
      label.setAttribute("text-anchor", "middle");
      label.textContent = titleCase(edge.relation.replaceAll("_", " "));
      edgeLayer.append(label);
    }
  }

  for (const node of nodes) {
    const pos = positions[node.id];
    if (!pos) continue;
    const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
    group.setAttribute("class", "memory-gnode");
    group.setAttribute("data-memory-node", node.id);
    group.setAttribute("tabindex", "0");
    group.setAttribute("role", "button");
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", String(pos.x));
    rect.setAttribute("y", String(pos.y));
    rect.setAttribute("width", String(pos.w));
    rect.setAttribute("height", String(pos.h));
    rect.setAttribute("rx", "12");
    rect.setAttribute("fill", "#ffffff");
    rect.setAttribute("stroke", memoryKindColor(node.type));
    rect.setAttribute("stroke-width", state.memoryInspect && state.memoryInspect.id === node.id ? "2.4" : "1.4");
    const title = document.createElementNS("http://www.w3.org/2000/svg", "text");
    title.setAttribute("x", String(pos.x + 14));
    title.setAttribute("y", String(pos.y + 22));
    title.setAttribute("class", "memory-title");
    const lines = wrapped[node.id] || wrapMemoryTitle(memoryTitle(node), titleLimit);
    lines.forEach((line, lineIndex) => {
      const span = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
      span.setAttribute("x", String(pos.x + 14));
      span.setAttribute("dy", lineIndex === 0 ? "0" : "16");
      span.textContent = line;
      title.append(span);
    });
    group.setAttribute("aria-label", memoryTitle(node));
    group.append(rect, title);
    const open = () => {
      state.memoryInspect = node;
      paintBots();
    };
    group.addEventListener("click", open);
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
    svg.append(group);
  }
  if (nodes.length === 0) {
    stage.append(el("p", { class: "empty", text: "No memory nodes match these filters." }));
  }
  stage.append(svg);
  const chrome = window.innerWidth < 768 ? 300 : 248;
  const availH = memoryGraphAvailH > 200 ? memoryGraphAvailH : Math.max(280, window.innerHeight - chrome);
  const availW = Math.max(240, stage.clientWidth || width);
  if (state.memoryFit !== false) {
    const fitW = availW / canvasW;
    const fitH = availH / viewH;
    const inspecting = document.body.getAttribute("data-inspect") === "open";
    const fit = window.innerWidth < 768 && !inspecting ? Math.min(1, fitW) : Math.min(1, fitW, fitH);
    const floor = window.innerWidth < 768 && !inspecting ? 0.92 : inspecting ? 0.48 : 0.62;
    state.memoryZoom = Math.max(floor, Number(fit.toFixed(3)));
  }
  const zoom = state.memoryZoom || 1;
  svg.setAttribute("width", String(Math.round(canvasW * zoom)));
  svg.setAttribute("height", String(Math.round(viewH * zoom)));
  svg.style.width = Math.round(canvasW * zoom) + "px";
  svg.style.height = Math.round(viewH * zoom) + "px";
  svg.style.maxWidth = "none";
}

function paintMemory() {
  const host = el("section", { class: "memory-layer", "data-memory-view": state.memoryView });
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
        await reloadMemory();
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
    await reloadMemory();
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
    type.append(el("option", { value, text: value === "" ? "All types" : memoryKindLabel(value) }));
  }
  type.value = state.memoryType;
  type.addEventListener("change", async () => {
    state.memoryType = type.value;
    state.memoryPage = 1;
    writeUrl(true);
    await reloadMemory();
  });
  const status = el("select", { "aria-label": "Filter by status" });
  for (const value of ["", "active", "superseded", "archived"]) {
    status.append(el("option", { value, text: value === "" ? "All statuses" : statusLabel(value) }));
  }
  status.value = state.memoryStatus;
  status.addEventListener("change", async () => {
    state.memoryStatus = status.value;
    state.memoryPage = 1;
    writeUrl(true);
    await reloadMemory();
  });
  const teamFilter = el("input", { type: "text", "aria-label": "Filter by team", placeholder: "Team" });
  teamFilter.value = state.memoryTeam;
  teamFilter.addEventListener("change", async () => {
    state.memoryTeam = teamFilter.value.trim();
    state.memoryPage = 1;
    writeUrl(true);
    await reloadMemory();
  });
  filters.append(search, type, status, teamFilter);
  filters.append(sortSelect(state.memorySort, async (value) => {
    state.memorySort = value;
    state.memoryPage = 1;
    writeUrl(true);
    await reloadMemory();
  }, false));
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
      const extra = formatStamp(item.node.updatedAt) + (item.supersededTitle ? " · superseded " + item.supersededTitle : "");
      list.append(paintMemoryNode(item.node, extra));
    }
    host.append(list);
  } else {
    paintMemoryGraph(host);
  }

  const total = (state.memory && (state.memory.total || ((state.memory.nodes || []).length) || memoryNodesFromView().length)) || 0;
  const pageSize = state.memoryView === "graph" ? Math.max(total, 100) : state.memoryPageSize;
  const pagerHost = el("div", { class: "memory-toolbar" });
  pager(pagerHost, state.memoryPage, total, pageSize, async (page) => {
    state.memoryPage = page;
    writeUrl(true);
    await reloadMemory();
  }, async (pageSize) => {
    state.memoryPageSize = pageSize;
    state.memoryPage = 1;
    writeUrl(true);
    await reloadMemory();
  });
  pagerHost.append(el("button", { type: "button", class: "ghost", text: "Bulk Purge", onclick: () => purgeMemory() }));
  if (pagerHost.childNodes.length > 0) host.append(pagerHost);

  if (state.memoryInspect) {
    const node = state.memoryInspect;
    const related = connectedMemory(node);
    const detail = memoryContent(node.content, node);
    const inspect = el("div", { class: "card memory-inspect" }, [
      el("h3", { text: memoryTitle(node) }),
      el("p", { class: "muted", text: "Kind: " + slotLabel(node.nodeKey) }),
    ]);
    if (detail) inspect.append(el("p", { class: detail === "No answer recorded yet." ? "muted" : "", text: detail }));
    inspect.append(
      pill(statusLabel(node.status), statusTone(node.status)),
      el("p", { class: "muted", text: "Team: " + memoryTeamLabel(node) }),
      el("p", { class: "muted", text: formatStamp(node.updatedAt) }),
      el("p", { class: "muted", text: memoryHistory(node) }),
    );
    appendConnected(inspect, related);
    host.append(inspect);
    const sheet = el("div", { class: "inspect-detail" }, [
      el("p", { class: "muted", text: "Kind: " + slotLabel(node.nodeKey) }),
    ]);
    if (detail) sheet.append(el("p", { class: detail === "No answer recorded yet." ? "muted" : "", text: detail }));
    sheet.append(
      pill(statusLabel(node.status), statusTone(node.status)),
      el("p", { class: "muted", text: "Team: " + memoryTeamLabel(node) }),
      el("p", { class: "muted", text: formatStamp(node.updatedAt) }),
      el("p", { class: "muted", text: memoryHistory(node) }),
    );
    appendConnected(sheet, related);
    sheet.append(
      el("div", { class: "row-actions" }, [
        el("button", { type: "button", class: "ghost", text: "Edit", onclick: () => editMemory(node) }),
        el("button", { type: "button", class: "ghost", text: "Archive", onclick: () => archiveMemory(node) }),
      ]),
    );
    openInspector(memoryTitle(node), [sheet]);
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
  const settings = el("section", { class: "roster-block" }, [el("h2", { text: "Settings" })]);
  const usageCard = el("div", { class: "card" }, [
    el("h3", { text: "Spend and usage" }),
    el("p", { text: (usage.units || 0) === 0 && (usage.turns || 0) === 0 ? "No usage yet" : (usage.units || 0) + " " + unitLabel + ", " + (usage.turns || 0) + " " + turnLabel }),
  ]);
  if ((usage.units || 0) === 0 && (usage.turns || 0) === 0) {
    usageCard.append(el("p", { class: "muted", text: "Usage appears after the first chat turn." }));
  }
  if ((usage.units || 0) > 0) {
    usageCard.append(el("div", { class: "meter" }, [el("span", { style: "width:" + pct + "%" })]));
  }
  settings.append(usageCard);
  rosterBody.append(settings);
  const connectors = el("section", { class: "roster-block" }, [el("h2", { text: "Connectors" })]);
  const repos = (state.snap && state.snap.targetRepos) || [];
  if (repos.length === 0) {
    connectors.append(el("div", { class: "card empty-card" }, [
      el("h3", { text: "No connectors yet" }),
      el("p", { class: "muted", text: "Target repositories appear here once this team is configured." }),
    ]));
  }
  for (const repo of repos) {
    const card = el("div", { class: "card connector-card" }, [
      el("h3", { text: titleCase(repo.name) }),
      chipLink(repo.repo, "https://github.com/" + repo.repo),
    ]);
    if (repo.deployUrl) card.append(chipLink("Live", repo.deployUrl));
    else card.append(el("p", { class: "muted", text: "Preview appears after the first deploy" }));
    connectors.append(card);
  }
  rosterBody.append(connectors);
  const agents = el("section", { class: "roster-block" }, [el("h2", { text: "Agents" })]);
  for (const bot of (state.snap && state.snap.bots) || []) {
    const card = el("div", { class: "card agent-card" }, [
      el("div", { class: "card-head" }, [monogram(bot.id), el("h3", { text: bot.role })]),
      el("p", { class: "skill-label", text: "Skills" }),
      el("p", { class: "skill-body", text: bot.skills }),
    ]);
    if ((bot.tools || []).length > 0) {
      card.append(el("p", { class: "skill-label", text: "Tools" }));
      card.append(chipList((bot.tools || []).map(toolLabel), "tool-chips"));
    }
    if ((bot.triggers || []).length > 0) {
      card.append(el("p", { class: "skill-label", text: "Triggers" }));
      card.append(chipList((bot.triggers || []).map(triggerLabel), "skill-chips"));
    }
    card.append(
      el("p", { class: "muted", text: "Limits: " + bot.limits }),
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
    );
    agents.append(card);
  }
  rosterBody.append(agents);
  const skills = el("section", { class: "roster-block" }, [el("h2", { text: "Skills" })]);
  for (const bot of (state.snap && state.snap.bots) || []) {
    const card = el("div", { class: "card skill-card" }, [
      el("div", { class: "card-head" }, [monogram(bot.id), el("h3", { text: bot.role })]),
      el("p", { text: bot.skills }),
    ]);
    if ((bot.tools || []).length > 0) {
      card.append(el("p", { class: "skill-label", text: "Tools" }));
      card.append(chipList((bot.tools || []).map(toolLabel), "tool-chips"));
    }
    if ((bot.triggers || []).length > 0) {
      card.append(el("p", { class: "skill-label", text: "Triggers" }));
      card.append(chipList((bot.triggers || []).map(triggerLabel), "skill-chips"));
    }
    skills.append(card);
  }
  rosterBody.append(skills);
  const activity = el("section", { class: "roster-block" }, [el("h2", { text: "Activity" })]);
  const handoffs = (state.snap && state.snap.handoffs) || [];
  const approvals = (state.snap && state.snap.approvals) || [];
  if (handoffs.length === 0 && approvals.length === 0) {
    activity.append(el("div", { class: "card empty-card" }, [
      el("h3", { text: "No activity yet" }),
      el("p", { class: "muted", text: "Handoffs and approvals appear here after the team records them." }),
    ]));
  } else {
    const card = el("div", { class: "card activity-card" });
    for (const handoff of handoffs) {
      const row = el("div", { class: "activity-row" }, [
        el("p", { text: titleCase(handoff.sourceTeam || "") + " → " + titleCase(handoff.targetTeam || "") }),
        el("p", { text: handoff.summary || "Written handoff" }),
        el("div", { class: "row-actions" }, [
          pill(statusLabel(handoff.status), statusTone(handoff.status)),
          el("span", { class: "muted", text: formatStamp(handoff.createdAt) }),
        ]),
      ]);
      if (handoff.issueUrl) row.append(chipLink(shortRef(handoff.issueUrl, "Issue"), handoff.issueUrl));
      card.append(row);
    }
    for (const approval of approvals) {
      card.append(el("div", { class: "activity-row" }, [
        el("p", { text: "Approval · " + ((approval.optionIds || []).map(optionLabel).join(", ") || approval.cardId) }),
        el("p", { class: "muted", text: titleCase(approval.actor || "owner") + " · " + formatStamp(approval.createdAt) }),
      ]));
    }
    activity.append(card);
  }
  rosterBody.append(activity);
  roster.append(rosterBody);
  panel.append(roster);
  const memory = el("details", { class: "roster", open: "open" });
  memory.append(el("summary", { text: "Connected Workspace Memory" }));
  memory.append(paintMemory());
  panel.append(memory);
  if (state.memoryView === "graph") {
    requestAnimationFrame(() => {
      const stage = document.querySelector(".memory-graph");
      if (!stage) return;
      const style = getComputedStyle(stage);
      const pad = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const next = Math.floor((stage.clientWidth || 0) - pad);
      if (next > 40 && Math.abs(next - memoryGraphWidth) > 12) {
        memoryGraphWidth = next;
        paintBots();
        return;
      }
      capMemoryGraph(true);
      if (state.memoryInspect) requestAnimationFrame(() => revealMemorySelection(stage));
    });
  }
}

function capMemoryGraph(repaint) {
  const stage = document.querySelector(".memory-graph");
  if (!stage || state.memoryView !== "graph") return;
  if (window.innerWidth < 768) {
    stage.style.maxHeight = "";
    return;
  }
  const top = stage.getBoundingClientRect().top;
  const remaining = Math.floor((window.innerHeight || 800) - Math.max(top, 0) - 12);
  const nextH = Math.max(160, remaining);
  stage.style.maxHeight = nextH + "px";
  if (repaint && state.memoryFit !== false && Math.abs(nextH - memoryGraphAvailH) > 16) {
    memoryGraphAvailH = nextH;
    paintBots();
    return;
  }
  memoryGraphAvailH = nextH;
}

function revealMemorySelection(stage) {
  if (!state.memoryInspect || !stage) return;
  const label = memoryTitle(state.memoryInspect).replaceAll("'", "");
  const selected = stage.querySelector("[data-memory-node][aria-label='" + label + "']");
  if (!selected) return;
  const nodeBox = selected.getBoundingClientRect();
  const stageBox = stage.getBoundingClientRect();
  if (stage.scrollHeight > stage.clientHeight + 2) {
    stage.scrollTop += nodeBox.top - stageBox.top - Math.max(8, (stage.clientHeight - nodeBox.height) / 2);
  }
  const viewH = window.innerHeight || 800;
  const latest = selected.getBoundingClientRect();
  if (latest.top < 8 || latest.bottom > viewH - 8) {
    const root = document.scrollingElement || document.documentElement;
    root.scrollTop += latest.top - Math.max(8, (viewH - latest.height) / 2);
  }
}

function showTab(tab) {
  if (tab !== "chat" && tab !== "tasks" && tab !== "changes" && tab !== "bots") return;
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
  window.scrollTo(0, 0);
  const stage = document.querySelector(".stage");
  if (stage) stage.scrollTop = 0;
  if (tab === "changes" && typeof paintChanges === "function") paintChanges();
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
  const generation = ++paintGeneration;
  paintSwitcher();
  let chatCurrent = false;
  try { chatCurrent = await loadChat(); } catch { state.chat = { items: [], total: 0 }; chatCurrent = true; }
  if (generation !== paintGeneration) return;
  if (chatCurrent) paintChat();
  let tasksCurrent = false;
  try { tasksCurrent = await loadTasks(); } catch { state.tasks = { items: [], total: 0 }; tasksCurrent = true; }
  if (generation !== paintGeneration) return;
  if (tasksCurrent) paintTasks();
  let changesCurrent = false;
  try { changesCurrent = await loadChanges(); } catch { state.changes = { items: [], total: 0 }; changesCurrent = true; }
  if (generation !== paintGeneration) return;
  if (changesCurrent) paintChanges();
  let memoryCurrent = false;
  try {
    memoryCurrent = await loadMemory();
  } catch {
    state.memory = { groups: [], items: [], nodes: [], edges: [], total: 0 };
    memoryCurrent = true;
  }
  if (generation !== paintGeneration) return;
  if (memoryCurrent) paintBots();
  if (state.tab === "changes" && state.graphOpen) paintGraph();
  if (state.tab === "chat") {
    const focus = latestChatFocus();
    revealInChat(focus);
    requestAnimationFrame(() => revealInChat(latestChatFocus()));
  }
  setComposerEnabled(true);
}

async function refreshWorkspace() {
  if (refreshRunning) {
    refreshQueued = true;
    return;
  }
  refreshRunning = true;
  try {
    do {
      refreshQueued = false;
      state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
      await paint();
    } while (refreshQueued);
  } finally {
    refreshRunning = false;
  }
}

async function boot() {
  readUrl();
  bindShell();
  showTab(state.tab);
  writeUrl(false);
  for (const button of document.querySelectorAll(".nav-view")) {
    button.addEventListener("click", () => {
      const tab = button.getAttribute("data-tab");
      if (!tab) return;
      showTab(tab);
      writeUrl(true);
    });
  }
  window.addEventListener("popstate", async () => {
    readUrl();
    showTab(state.tab);
    await paint();
  });
  window.addEventListener("scroll", () => capMemoryGraph(false), true);
  window.addEventListener("resize", () => {
    memoryGraphWidth = 0;
    memoryGraphAvailH = 0;
    if (typeof paintSwitcher === "function" && state.snap) paintSwitcher();
    else if (typeof paintPlaceholderSwitcher === "function") paintPlaceholderSwitcher();
    if (state.tab === "changes" && state.graphOpen) paintGraph();
    if (state.tab === "bots" && state.memoryView === "graph") paintBots();
  });
  document.getElementById("show-graph").addEventListener("click", () => {
    state.graphOpen = !state.graphOpen;
    showTab("changes");
    writeUrl(true);
    paintChanges();
    if (!state.graphOpen) return;
    paintGraph();
    document.getElementById("graph-fit").click();
    const toolbar = document.querySelector(".graph-toolbar");
    if (toolbar) toolbar.scrollIntoView({ block: "start", inline: "nearest" });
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
    state.graphUserZoom = true;
    state.graphZoom = Math.min(1.6, (state.graphZoom || 1) + 0.1);
    paintGraph();
  });
  document.getElementById("graph-zoom-out").addEventListener("click", () => {
    state.graphUserZoom = true;
    state.graphZoom = Math.max(0.55, (state.graphZoom || 1) - 0.1);
    paintGraph();
  });
  document.getElementById("graph-fit").addEventListener("click", () => {
    state.graphUserZoom = false;
    paintGraph();
  });
  document.getElementById("chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (document.body.getAttribute("data-graphical") === "1") return;
    const field = document.getElementById("message");
    const message = field.value.trim();
    if (!message) return;
    field.value = "";
    const pending = el("div", { class: "card loading-card" }, [
      el("h3", { text: "Working" }),
      el("p", { class: "muted", text: "The chief of staff is preparing a reply." }),
      el("div", { class: "meter pulse" }, [el("span", { style: "width:38%" })]),
    ]);
    document.getElementById("chat-log").append(pending);
    state.snap = await api("/chat", { method: "POST", body: JSON.stringify({ bot: state.bot, message }) });
    state.chatPage = 1;
    writeUrl(true);
    await paint();
  });
  paintPlaceholderSwitcher();
  setComposerEnabled(false);
  const log = document.getElementById("chat-log");
  if (log) log.replaceChildren(el("div", { class: "card loading-card" }, [
    el("h3", { text: "Loading workspace" }),
    el("p", { class: "muted", text: "Fetching chat, tasks, and memory." }),
    el("div", { class: "meter pulse" }, [el("span", { style: "width:38%" })]),
  ]));
  state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
  await paint();
  setComposerEnabled(true);
  const source = new EventSource("/team/" + team + "/events");
  source.onmessage = (event) => {
    if (event.data !== "refresh") return;
    void refreshWorkspace();
  };
}

function paintPlaceholderSwitcher() {
  const switcher = document.getElementById("bot-switcher");
  if (!switcher) return;
  switcher.replaceChildren();
  const compact = window.innerWidth < 768 || document.body.getAttribute("data-inspect") === "open";
  for (const role of [
    { id: "chief-of-staff", role: "Chief of Staff" },
    { id: "compliance-sre", role: "Compliance & Site Reliability" },
    { id: "engineer", role: "Engineer" },
    { id: "quality-assurance", role: "Quality Assurance" },
  ]) {
    const button = el("button", { type: "button", disabled: "disabled", "aria-label": role.role });
    button.append(monogram(role.id));
    button.append(el("span", { class: "switcher-label", text: compact ? shortRole(role.role) : role.role }));
    switcher.append(button);
  }
}

function setComposerEnabled(on) {
  const graphical = document.body.getAttribute("data-graphical") === "1";
  const form = document.getElementById("chat-form");
  const field = document.getElementById("message");
  const send = document.querySelector("#chat-form .send");
  if (field) field.disabled = graphical ? false : !on;
  if (send && !graphical) send.disabled = !on;
  if (form) form.classList.toggle("is-disabled", graphical ? false : !on);
}

boot().catch((error) => {
  if (typeof showTab === "function") showTab("chat");
  paintPlaceholderSwitcher();
  setComposerEnabled(false);
  const log = document.getElementById("chat-log");
  const card = el("div", { class: "card error-card" }, [
    el("h3", { text: "Could not load this workspace" }),
    el("p", { class: "muted", text: "Refresh and try again. Your last saved work is still on this team." }),
    el("button", { type: "button", class: "solid", text: "Try again", onclick: () => location.reload() }),
  ]);
  if (log) {
    log.replaceChildren(card);
    return;
  }
  const stage = document.querySelector(".stage");
  if (stage) stage.append(card);
});
`;
}
