export function workspaceClientChanges(): string {
  return `function changeParams() {
  const params = new URLSearchParams();
  params.set("page", String(state.changePage));
  params.set("pageSize", String(state.changePageSize));
  params.set("sort", state.changeSort);
  if (state.changeQuery) params.set("q", state.changeQuery);
  if (state.changeArchived) params.set("archived", "1");
  return params.toString();
}

async function loadChanges() {
  state.changes = await api("/changes?" + changeParams());
}

function paintChangeToolbar() {
  const bar = document.getElementById("change-toolbar");
  bar.replaceChildren();
  const search = el("input", { type: "search", "aria-label": "Search changes", placeholder: "Search changes" });
  search.value = state.changeQuery;
  const applySearch = async () => {
    state.changeQuery = search.value.trim();
    state.changePage = 1;
    writeUrl(true);
    await loadChanges();
    paintChanges();
  };
  search.addEventListener("change", applySearch);
  search.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      await applySearch();
    }
  });
  bar.append(search);
  bar.append(sortSelect(state.changeSort, async (value) => {
    state.changeSort = value;
    state.changePage = 1;
    writeUrl(true);
    await loadChanges();
    paintChanges();
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: state.changeArchived ? "Hide archived" : "Show archived",
    onclick: async () => {
      state.changeArchived = !state.changeArchived;
      state.changePage = 1;
      writeUrl(true);
      await loadChanges();
      paintChanges();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Select failed",
    onclick: () => {
      for (const change of (state.changes && state.changes.items) || []) {
        if (isFailedRow(change)) state.changeSelected[change.id] = true;
      }
      paintChanges();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Select older than 30d",
    onclick: () => {
      for (const change of (state.changes && state.changes.items) || []) {
        if (olderThan30d(change.updatedAt)) state.changeSelected[change.id] = true;
      }
      paintChanges();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Archive selected",
    onclick: async () => {
      const ids = selectedIds(state.changeSelected);
      if (ids.length === 0) return;
      await api("/changes/archive", { method: "POST", body: JSON.stringify({ ids }) });
      state.changeSelected = {};
      await loadChanges();
      paintChanges();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Purge selected",
    onclick: async () => {
      await purgeSelected("/changes/purge", selectedIds(state.changeSelected), "changes");
      state.changeSelected = {};
      await loadChanges();
      paintChanges();
    },
  }));
}

function paintChanges() {
  paintChangeToolbar();
  const list = document.getElementById("change-list");
  list.replaceChildren();
  const items = (state.changes && state.changes.items) || [];
  if (items.length === 0) list.append(el("p", { class: "empty", text: "No pull requests yet. Shipped work appears here." }));
  for (const change of items) {
    const card = el("article", { class: "card", "data-change": change.id });
    const pick = el("input", { type: "checkbox", "aria-label": "Select change" });
    pick.checked = !!state.changeSelected[change.id];
    pick.addEventListener("change", () => { state.changeSelected[change.id] = pick.checked; });
    card.append(pick);
    card.append(el("h3", { text: change.title }));
    const meta = el("div", { class: "row-actions" });
    meta.append(pill(change.status, statusTone(change.status)));
    if (change.qaVerdict) meta.append(pill("QA " + change.qaVerdict, statusTone(change.qaVerdict)));
    card.append(meta);
    const links = el("div", { class: "row-actions" });
    if (change.issueUrl) links.append(chipLink(shortRef(change.issueUrl, "Issue"), change.issueUrl));
    if (change.pullUrl) links.append(chipLink(shortRef(change.pullUrl, "PR"), change.pullUrl));
    card.append(links);
    card.addEventListener("click", (event) => {
      if (event.target.closest("input, a, button, summary")) return;
      openInspector(change.title || "Change", [
        pill(change.status, statusTone(change.status)),
        change.issueUrl ? chipLink(shortRef(change.issueUrl, "Issue"), change.issueUrl) : el("span"),
        change.pullUrl ? chipLink(shortRef(change.pullUrl, "PR"), change.pullUrl) : el("span"),
      ]);
    });
    if (change.qaEvidence) {
      const fold = el("details", { class: "fold" });
      fold.append(el("summary", { text: "Verification evidence" }));
      fold.append(el("p", { text: change.qaEvidence }));
      card.append(fold);
    }
    list.append(card);
  }
  pager(document.getElementById("change-pager"), state.changePage, (state.changes && state.changes.total) || 0, state.changePageSize, async (page) => {
    state.changePage = page;
    writeUrl(true);
    await loadChanges();
    paintChanges();
  }, async (pageSize) => {
    state.changePageSize = pageSize;
    state.changePage = 1;
    writeUrl(true);
    await loadChanges();
    paintChanges();
  });
  const canvas = document.getElementById("graph-canvas");
  if (canvas) canvas.hidden = !state.graphOpen;
  paintGraphInspect();
}

function paintGraphInspect() {
  const host = document.getElementById("graph-inspect");
  if (!host) return;
  const node = state.graphInspect;
  if (!node || !state.graphOpen) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  host.replaceChildren();
  openInspector(node.title || "Node", []);
  host.append(el("h3", { text: node.title || "Node" }));
  host.append(el("p", { text: node.path && node.path !== node.title ? node.path : (node.title || "") }));
  host.append(el("p", { class: "muted", text: "Team: " + (node.owner || team) }));
  const graph = (state.snap && state.snap.graph) || { edges: [] };
  const history = (graph.edges || []).filter((edge) => edge.from === node.id || edge.to === node.id);
  if (history.length === 0) host.append(el("p", { class: "muted", text: "No superseding history" }));
  for (const edge of history) host.append(el("p", { class: "muted", text: edge.label + ": " + edge.from + " → " + edge.to }));
  for (const attr of node.attributes || []) host.append(el("p", { text: attr.label + ": " + attr.value }));
  host.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Edit",
    onclick: async () => {
      const next = window.prompt("Edit node", node.title || "");
      if (next === null || next.trim() === "") return;
      state.graphInspect = { ...node, title: next.trim() };
      paintGraphInspect();
    },
  }));
  host.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Archive",
    onclick: async () => {
      const ids = ((state.snap && state.snap.graph && state.snap.graph.nodes) || []).filter((item) => item.type !== "customer").map((item) => item.id);
      if (!ids.includes(node.id)) return;
      state.snap = await api("/graph-state", { method: "POST", body: JSON.stringify({ collapsed: [...new Set([...(state.snap.graphState && state.snap.graphState.collapsed || []), node.id])] }) });
      state.graphInspect = null;
      paintChanges();
      paintGraph();
    },
  }));
}

function paintGraph() {
  const stage = document.getElementById("graph-stage");
  const canvas = document.getElementById("graph-canvas");
  if (!stage) return;
  stage.replaceChildren();
  const graph = (state.snap && state.snap.graph) || { nodes: [], edges: [] };
  const hidden = new Set(((state.snap && state.snap.graphState && state.snap.graphState.hiddenConnections) || []));
  const collapsed = new Set(((state.snap && state.snap.graphState && state.snap.graphState.collapsed) || []));
  const vertical = window.innerWidth < 640;
  stage.classList.toggle("vertical", vertical);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "edges");
  stage.append(svg);
  const positions = {};
  const columns = {};
  let verticalIndex = 0;
  for (const node of graph.nodes || []) {
    const col = node.column || 0;
    columns[col] = (columns[col] || 0);
    const x = vertical ? 12 : 24 + col * 330;
    const y = vertical ? 16 + verticalIndex * 230 : 24 + columns[col] * 250;
    columns[col] += 1;
    if (!(collapsed.has(node.id) && node.type !== "customer")) verticalIndex += 1;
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
    card.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      state.graphInspect = node;
      paintGraphInspect();
    });
    stage.append(card);
  }
  const placed = Object.values(positions);
  if (vertical) {
    stage.style.minWidth = "0";
    stage.style.width = "100%";
    stage.style.minHeight = Math.max(576, verticalIndex * 230 + 32, 576) + "px";
    stage.style.transform = "none";
  } else {
    stage.style.minHeight = Math.max(576, ...placed.map((pos) => pos.y + 240), 576) + "px";
    stage.style.minWidth = Math.max(896, ...placed.map((pos) => pos.x + 280), 896) + "px";
    stage.style.width = stage.style.minWidth;
    stage.style.transform = "scale(" + (state.graphZoom || 1) + ")";
  }
  svg.setAttribute("width", vertical ? "100%" : stage.style.minWidth);
  svg.setAttribute("height", stage.style.minHeight);
  for (const edge of graph.edges || []) {
    if (hidden.has(edge.from) || hidden.has(edge.to)) continue;
    if (collapsed.has(edge.from) || collapsed.has(edge.to)) continue;
    const from = positions[edge.from];
    const to = positions[edge.to];
    if (!from || !to) continue;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const cardWidth = vertical ? Math.max(180, (canvas ? canvas.clientWidth : window.innerWidth) - 36) : (window.innerWidth <= 720 ? 212 : 224);
    const x1 = vertical ? from.x + 24 : from.x + cardWidth;
    const y1 = vertical ? from.y + 180 : from.y + 40;
    const x2 = vertical ? to.x + 24 : to.x;
    const y2 = vertical ? to.y : to.y + 40;
    const mx = (x1 + x2) / 2;
    path.setAttribute("d", vertical
      ? "M " + x1 + " " + y1 + " C " + x1 + " " + ((y1 + y2) / 2) + ", " + x2 + " " + ((y1 + y2) / 2) + ", " + x2 + " " + y2
      : "M " + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#9ca3af");
    path.setAttribute("stroke-width", "1.5");
    svg.append(path);
    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    const gap = x2 - x1;
    label.setAttribute("class", "edge-label");
    if (!vertical && gap > 140) {
      label.setAttribute("x", String(x2 - 8));
      label.setAttribute("text-anchor", "end");
      label.setAttribute("y", String(y2 - 10));
    } else {
      label.setAttribute("x", String(vertical ? x1 + 12 : mx));
      label.setAttribute("text-anchor", vertical ? "start" : "middle");
      label.setAttribute("y", String((y1 + y2) / 2 - 8));
    }
    label.textContent = edge.label;
    svg.append(label);
  }
  paintGraphInspect();
}
`;
}
