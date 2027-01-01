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
  const generation = ++changeLoadGeneration;
  const query = changeParams();
  const payload = await api("/changes?" + query);
  if (generation !== changeLoadGeneration) return false;
  state.changes = payload;
  return true;
}

async function reloadChanges() {
  if (await loadChanges()) paintChanges();
}

function paintChangeToolbar() {
  const bar = document.getElementById("change-toolbar");
  const showGraph = document.getElementById("show-graph");
  const graphBar = document.querySelector(".graph-toolbar");
  if (showGraph && graphBar) graphBar.prepend(showGraph);
  bar.replaceChildren();
  const search = el("input", { type: "search", "aria-label": "Search changes", placeholder: "Search changes" });
  search.value = state.changeQuery;
  const applySearch = async () => {
    state.changeQuery = search.value.trim();
    state.changePage = 1;
    writeUrl(true);
    await reloadChanges();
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
    await reloadChanges();
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: state.changeArchived ? "Hide archived" : "Show archived",
    onclick: async () => {
      state.changeArchived = !state.changeArchived;
      state.changePage = 1;
      writeUrl(true);
      await reloadChanges();
    },
  }));
  if (showGraph && graphBar) {
    if (state.graphOpen) graphBar.prepend(showGraph);
    else bar.append(showGraph);
  }
  if (graphBar) graphBar.hidden = !state.graphOpen;
  if (((state.changes && state.changes.items) || []).length === 0) return;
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
    text: "Older than 30 days",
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
      await reloadChanges();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Purge selected",
    onclick: async () => {
      await purgeSelected("/changes/purge", selectedIds(state.changeSelected), "changes");
      state.changeSelected = {};
      await reloadChanges();
    },
  }));
}

function paintChanges() {
  paintChangeToolbar();
  const list = document.getElementById("change-list");
  list.replaceChildren();
  const items = (state.changes && state.changes.items) || [];
  if (items.length === 0) list.append(el("div", { class: "card empty-card" }, [
    el("h3", { text: "No changes yet" }),
    el("p", { class: "empty", text: "Shipped work appears here after a plan is delivered." }),
  ]));
  for (const change of items) {
    const card = el("article", { class: "card", "data-change": change.id });
    const pick = el("input", { type: "checkbox", "aria-label": "Select change" });
    pick.checked = !!state.changeSelected[change.id];
    pick.addEventListener("change", () => { state.changeSelected[change.id] = pick.checked; });
    card.append(cardHead(change.title, pick));
    const meta = el("div", { class: "row-actions" });
    meta.append(pill(statusLabel(change.status), statusTone(change.status)));
    if (showQaPill(change.status, change.qaVerdict)) meta.append(pill(qaLabel(change.qaVerdict), statusTone(change.qaVerdict)));
    meta.append(el("span", { class: "muted", text: formatStamp(change.updatedAt) }));
    card.append(meta);
    const links = el("div", { class: "row-actions" });
    if (change.issueUrl) links.append(chipLink(shortRef(change.issueUrl, "Issue"), change.issueUrl));
    if (change.pullUrl) links.append(chipLink(shortRef(change.pullUrl, "PR"), change.pullUrl));
    card.append(links);
    card.addEventListener("click", (event) => {
      if (event.target.closest("input, a, button, summary")) return;
      const inspect = [
        pill(statusLabel(change.status), statusTone(change.status)),
        el("p", { class: "muted", text: formatStamp(change.updatedAt) }),
      ];
      if (showQaPill(change.status, change.qaVerdict)) inspect.push(pill(qaLabel(change.qaVerdict), statusTone(change.qaVerdict)));
      if (change.issueUrl) inspect.push(chipLink(shortRef(change.issueUrl, "Issue"), change.issueUrl));
      if (change.pullUrl) inspect.push(chipLink(shortRef(change.pullUrl, "PR"), change.pullUrl));
      const rows = evidenceRows(change.qaEvidence, true);
      if (rows) inspect.push(rows);
      openInspector(change.title || "Change", inspect);
    });
    if (change.qaEvidence) {
      const rows = evidenceRows(change.qaEvidence, true);
      if (rows) card.append(rows);
      const fold = el("details", { class: "fold" });
      const summary = el("summary", { text: "Show raw logs" });
      fold.append(summary);
      fold.addEventListener("toggle", () => { summary.textContent = fold.open ? "Hide raw logs" : "Show raw logs"; });
      if (rows) {
        let evidence = [];
        try { evidence = JSON.parse(change.qaEvidence); } catch { evidence = []; }
        for (const item of evidence) fold.append(el("p", { text: (item.assertion || item.name || "check") + " · " + evidenceLabel(item.status) }));
      } else {
        fold.append(el("p", { class: "muted", text: "Verification notes are stored with this change." }));
      }
      card.append(fold);
    }
    list.append(card);
  }
  pager(document.getElementById("change-pager"), state.changePage, (state.changes && state.changes.total) || 0, state.changePageSize, async (page) => {
    state.changePage = page;
    writeUrl(true);
    await reloadChanges();
  }, async (pageSize) => {
    state.changePageSize = pageSize;
    state.changePage = 1;
    writeUrl(true);
    await reloadChanges();
  });
  const canvas = document.getElementById("graph-canvas");
  if (canvas) canvas.hidden = !state.graphOpen;
  list.hidden = !!state.graphOpen;
  const changePager = document.getElementById("change-pager");
  if (changePager) changePager.hidden = !!state.graphOpen;
  const changeBar = document.getElementById("change-toolbar");
  if (changeBar) changeBar.hidden = !!state.graphOpen;
  for (const id of ["expand-all", "collapse-all", "graph-zoom-in", "graph-zoom-out", "graph-fit"]) {
    const button = document.getElementById(id);
    if (button) button.hidden = !state.graphOpen;
  }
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
  host.append(el("div", { class: "badge", text: node.type || "node" }));
  const path = String(node.path || "");
  const seenUrls = new Set();
  if (/^https?:\\/\\//.test(path)) {
    host.append(chipLink(shortRef(path, "Issue"), path));
    seenUrls.add(path);
  } else if (path && path !== "/" && path !== "/health" && path.toLowerCase() !== String(node.title || "").toLowerCase() && path !== node.owner && path !== "customer") host.append(el("p", { text: path }));
  host.append(el("p", { class: "muted", text: "Team: " + String(node.owner || team).replace(/^./, (letter) => letter.toUpperCase()) }));
  const graph = (state.snap && state.snap.graph) || { nodes: [], edges: [] };
  const history = (graph.edges || []).filter((edge) => edge.from === node.id || edge.to === node.id);
  if (history.length === 0) host.append(el("p", { class: "muted", text: "No connected steps" }));
  for (const edge of history) {
    const from = (graph.nodes || []).find((item) => item.id === edge.from);
    const to = (graph.nodes || []).find((item) => item.id === edge.to);
    const relation = String(edge.label || "Connected").replace(/^./, (letter) => letter.toUpperCase());
    host.append(el("p", { class: "muted", text: relation + " · " + ((from && from.title) || edge.from) + " → " + ((to && to.title) || edge.to) }));
  }
  for (const attr of node.attributes || []) {
    if (/^https?:\\/\\//.test(String(attr.value || ""))) {
      if (seenUrls.has(attr.value) || attr.value === path) continue;
      seenUrls.add(attr.value);
      host.append(chipLink(shortRef(attr.value, attr.label), attr.value));
    }
    else if (String(attr.label || "").toLowerCase() === "entry") host.append(el("p", { text: attr.value }));
    else host.append(el("p", { text: attr.label + ": " + (String(attr.label || "").toLowerCase() === "status" ? statusLabel(attr.value) : attr.value) }));
  }
  host.append(el("div", { class: "row-actions" }, [
    el("button", {
      type: "button",
      class: "ghost",
      text: "Edit",
      onclick: async () => {
        const next = window.prompt("Edit node", node.title || "");
        if (next === null || next.trim() === "") return;
        state.graphInspect = { ...node, title: next.trim() };
        paintGraphInspect();
      },
    }),
    el("button", {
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
    }),
  ]));
  if (window.innerWidth >= 640) {
    requestAnimationFrame(() => {
      const canvas = document.getElementById("graph-canvas");
      if (!canvas || canvas.clientWidth <= 0) return;
      if (Math.abs((state.graphCanvasWidth || 0) - canvas.clientWidth) > 2) fitFlowGraph();
    });
  }
}

function fitFlowGraph() {
  const canvas = document.getElementById("graph-canvas");
  if (!canvas || canvas.clientWidth <= 0) return;
  state.graphUserZoom = false;
  paintGraph();
  const selected = state.graphInspect && document.querySelector("[data-node='" + state.graphInspect.id + "']");
  if (selected) selected.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function paintGraph() {
  const stage = document.getElementById("graph-stage");
  const canvas = document.getElementById("graph-canvas");
  if (!stage) return;
  if (canvas) canvas.hidden = !state.graphOpen;
  for (const id of ["expand-all", "collapse-all", "graph-zoom-in", "graph-zoom-out", "graph-fit"]) {
    const button = document.getElementById(id);
    if (button) button.hidden = !state.graphOpen;
  }
  if (!state.graphOpen) {
    stage.replaceChildren();
    return;
  }
  if (canvas && canvas.clientWidth <= 0) {
    if (!state.graphPaintRetry) {
      state.graphPaintRetry = true;
      requestAnimationFrame(() => {
        state.graphPaintRetry = false;
        paintGraph();
      });
    }
    return;
  }
  stage.replaceChildren();
  const graph = (state.snap && state.snap.graph) || { nodes: [], edges: [] };
  const hidden = new Set(((state.snap && state.snap.graphState && state.snap.graphState.hiddenConnections) || []));
  const collapsed = new Set(((state.snap && state.snap.graphState && state.snap.graphState.collapsed) || []));
  const vertical = window.innerWidth < 640;
  const canvasW = canvas ? canvas.clientWidth : window.innerWidth;
  const nodes = (graph.nodes || []).slice();
  const maxCol = Math.max(0, ...nodes.map((node) => node.column || 0), 0);
  const colCount = maxCol + 1;
  const padX = vertical ? 12 : 16;
  const usable = Math.max(280, canvasW - padX * 2);
  let gapX = canvasW < 980 ? 52 : 88;
  let cardW = vertical
    ? Math.max(180, canvasW - 56)
    : Math.min(220, Math.floor((usable - Math.max(0, colCount - 1) * gapX) / Math.max(1, colCount)));
  if (!vertical && cardW < 156) {
    gapX = 44;
    cardW = Math.max(132, Math.min(220, Math.floor((usable - Math.max(0, colCount - 1) * gapX) / Math.max(1, colCount))));
  }
  const showEdgeLabels = vertical || gapX >= 48;
  const stride = cardW + gapX;
  stage.classList.toggle("vertical", vertical);
  stage.classList.toggle("compact", !vertical && cardW < 180);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "edges");
  const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
  const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
  marker.setAttribute("id", "flow-arrow");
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
  stage.append(svg);
  const positions = {};
  const ordered = nodes.slice().sort((left, right) => (left.column || 0) - (right.column || 0));
  for (const node of ordered) {
    const col = node.column || 0;
    const x = vertical ? 12 : padX + col * stride;
    positions[node.id] = { x, y: 24 };
    if (collapsed.has(node.id) && node.type !== "customer") continue;
    const card = el("article", { class: "gnode" + (node.changed ? " changed" : ""), "data-node": node.id });
    card.style.left = x + "px";
    card.style.top = "24px";
    if (!vertical) card.style.width = cardW + "px";
    card.append(el("div", { class: "badge", text: node.type }));
    card.append(el("h3", { text: node.title }));
    const path = String(node.path || "");
    const title = String(node.title || "");
    const seenUrls = new Set();
    if (/^https?:\\/\\//.test(path)) {
      card.append(chipLink(shortRef(path, "Issue"), path));
      seenUrls.add(path);
    } else if (path && path.toLowerCase() !== title.toLowerCase() && path !== "/" && path !== "/health" && path !== node.owner && path !== "customer") {
      card.append(el("p", { text: path }));
    }
    card.append(el("p", { text: "Team: " + String(node.owner || team).replace(/^./, (letter) => letter.toUpperCase()) }));
    for (const attr of node.attributes || []) {
      if (attr.label === "Owner" || attr.label === "Path" || attr.label === "Folder") continue;
      if (/^https?:\\/\\//.test(String(attr.value || ""))) {
        if (seenUrls.has(attr.value) || attr.value === path) continue;
        seenUrls.add(attr.value);
        card.append(chipLink(shortRef(attr.value, attr.label), attr.value));
        continue;
      }
      if (String(attr.label || "").toLowerCase() === "status") {
        card.append(pill(statusLabel(attr.value), statusTone(attr.value)));
        continue;
      }
      if (String(attr.label || "").toLowerCase() === "entry") card.append(el("p", { text: attr.value }));
      else card.append(el("p", { class: String(attr.label || "").toLowerCase() === "route" ? "route-line" : "", text: attr.label + ": " + attr.value }));
    }
    const toggle = el("button", {
      class: "ghost gnode-toggle",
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
      if (window.innerWidth >= 640) requestAnimationFrame(() => requestAnimationFrame(() => fitFlowGraph()));
    });
    stage.append(card);
  }
  if (vertical) {
    let y = 16;
    for (const node of ordered) {
      if (collapsed.has(node.id) && node.type !== "customer") continue;
      const card = stage.querySelector("[data-node='" + node.id + "']");
      positions[node.id].y = y;
      if (card) card.style.top = y + "px";
      y += (card ? card.offsetHeight : 160) + 58;
    }
    stage.style.minWidth = "0";
    stage.style.width = "100%";
    stage.style.minHeight = Math.max(576, y + 12) + "px";
    stage.style.transform = "none";
    state.graphZoom = 1;
  } else {
    const colY = {};
    for (const node of ordered) {
      const col = node.column || 0;
      const y = colY[col] == null ? 28 : colY[col];
      positions[node.id].y = y;
      const card = stage.querySelector("[data-node='" + node.id + "']");
      if (card) card.style.top = y + "px";
      if (!(collapsed.has(node.id) && node.type !== "customer")) {
        colY[col] = y + (card ? card.offsetHeight : 160) + 36;
      }
    }
    const bottoms = Object.values(colY);
    const stageW = padX + Math.max(0, colCount - 1) * stride + cardW + padX;
    stage.style.minHeight = Math.max(576, ...bottoms, 576) + "px";
    stage.style.minWidth = stageW + "px";
    stage.style.width = stageW + "px";
    const fit = Math.min(1, canvasW / Math.max(stageW, 1));
    const zoom = state.graphUserZoom ? Math.max(0.55, Math.min(1.6, state.graphZoom || 1)) : fit;
    state.graphZoom = zoom;
    state.graphCanvasWidth = canvasW;
    stage.style.transform = "scale(" + zoom + ")";
  }
  svg.setAttribute("width", vertical ? "100%" : stage.style.minWidth);
  svg.setAttribute("height", stage.style.minHeight);
  const stack = ordered.filter((node) => !(collapsed.has(node.id) && node.type !== "customer")).map((node) => node.id);
  for (const edge of graph.edges || []) {
    if (hidden.has(edge.from) || hidden.has(edge.to)) continue;
    if (collapsed.has(edge.from) || collapsed.has(edge.to)) continue;
    const from = positions[edge.from];
    const to = positions[edge.to];
    if (!from || !to) continue;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const fromCard = stage.querySelector("[data-node='" + edge.from + "']");
    const toCard = stage.querySelector("[data-node='" + edge.to + "']");
    const fromHeight = fromCard ? fromCard.offsetHeight : 160;
    const toHeight = toCard ? toCard.offsetHeight : 160;
    const fromWidth = fromCard ? fromCard.offsetWidth : cardW;
    const toWidth = toCard ? toCard.offsetWidth : cardW;
    const fromIndex = stack.indexOf(edge.from);
    const toIndex = stack.indexOf(edge.to);
    const skips = vertical && fromIndex >= 0 && toIndex >= 0 && Math.abs(toIndex - fromIndex) > 1;
    let labelX = 0;
    let labelY = 0;
    let anchor = "middle";
    if (vertical && skips) {
      const rail = Math.min(canvasW - 14, Math.max(from.x + fromWidth, to.x + toWidth) + 14);
      const y1 = from.y + fromHeight / 2;
      const y2 = to.y + toHeight / 2;
      path.setAttribute("d", "M " + (from.x + fromWidth) + " " + y1 + " L " + rail + " " + y1 + " L " + rail + " " + y2 + " L " + (to.x + toWidth) + " " + y2);
      labelX = Math.max(16, rail - 6);
      labelY = (y1 + y2) / 2 - 6;
      anchor = "end";
    } else if (vertical) {
      const x1 = from.x + 24;
      const y1 = from.y + fromHeight;
      const x2 = to.x + 24;
      const y2 = to.y;
      path.setAttribute("d", "M " + x1 + " " + y1 + " C " + x1 + " " + ((y1 + y2) / 2) + ", " + x2 + " " + ((y1 + y2) / 2) + ", " + x2 + " " + y2);
      labelX = x1 + 12;
      labelY = (y1 + y2) / 2 - 6;
      anchor = "start";
    } else {
      const x1 = from.x + fromWidth;
      const y1 = from.y + Math.min(40, fromHeight / 2);
      const x2 = to.x;
      const y2 = to.y + Math.min(40, toHeight / 2);
      const mx = (x1 + x2) / 2;
      path.setAttribute("d", "M " + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2);
      if (Math.abs(y2 - y1) > 36) {
        labelX = mx;
        labelY = Math.min(y1, y2) - 10;
        anchor = "middle";
      } else {
        labelX = mx;
        labelY = Math.min(y1, y2) - 10;
      }
    }
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#0f766e");
    path.setAttribute("stroke-width", "1.6");
    path.setAttribute("marker-end", "url(#flow-arrow)");
    svg.append(path);
    if (showEdgeLabels && !skips) {
      const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
      label.setAttribute("class", "edge-label");
      label.setAttribute("x", String(labelX));
      label.setAttribute("y", String(labelY));
      label.setAttribute("text-anchor", anchor);
      label.textContent = String(edge.label || "").replace(/^./, (letter) => letter.toUpperCase());
      svg.append(label);
    }
  }
  paintGraphInspect();
}
`;
}
