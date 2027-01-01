export function workspaceClientCore(): string {
  return `const team = location.pathname.split("/")[2];
const state = {
  bot: "chief-of-staff",
  tab: "chat",
  snap: null,
  chatPage: 1,
  chatPageSize: 20,
  chatQuery: "",
  chatArchived: false,
  chat: null,
  chatSelected: {},
  taskPage: 1,
  taskPageSize: 20,
  taskQuery: "",
  taskStatus: "all",
  taskSort: "newest",
  taskArchived: false,
  tasks: null,
  taskSelected: {},
  changePage: 1,
  changePageSize: 20,
  changeQuery: "",
  changeSort: "newest",
  changeArchived: false,
  changes: null,
  changeSelected: {},
  graphOpen: false,
  graphZoom: 1,
  graphUserZoom: false,
  graphPaintRetry: false,
  graphCanvasWidth: 0,
  graphInspect: null,
  memoryView: "tree",
  memoryQuery: "",
  memoryType: "",
  memoryStatus: "active",
  memoryTeam: "",
  memorySort: "newest",
  memoryPage: 1,
  memoryPageSize: 20,
  memory: null,
  memoryInspect: null,
  memorySelected: {},
  memoryKind: "",
  memoryZoom: 1,
  memoryFit: true,
};
let chatLoadGeneration = 0;
let taskLoadGeneration = 0;
let changeLoadGeneration = 0;
let memoryLoadGeneration = 0;
let paintGeneration = 0;
let refreshRunning = false;
let refreshQueued = false;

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
    else if (value === false || value === null || value === undefined) continue;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children || []) node.append(child);
  return node;
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatStamp(value) {
  const stamp = Date.parse(value || "");
  if (!Number.isFinite(stamp)) return "";
  return new Date(stamp).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function roleMonogram(id) {
  if (id === "chief-of-staff") return "CS";
  if (id === "engineer") return "EN";
  if (id === "quality-assurance") return "QA";
  if (id === "compliance-sre") return "SR";
  const name = botName(id);
  const parts = String(name || id || "TM").split(/\\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(name || "TM").slice(0, 2).toUpperCase();
}

function monogram(id, label) {
  return el("span", { class: "monogram", "aria-hidden": "true", text: label || roleMonogram(id) });
}

function botName(id) {
  const bots = (state.snap && state.snap.bots) || [];
  const match = bots.find((bot) => bot.id === id);
  return match ? match.role : id;
}

function statusTone(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("fail")) return "bad";
  if (text.includes("pass") || text === "deployed") return "ok";
  if (text.includes("run") || text.includes("progress") || text.includes("qa") || text === "open" || text === "pending") return "warn";
  return "neutral";
}

function statusLabel(value) {
  const text = String(value || "").trim();
  if (text === "qa-passed") return "QA passed";
  if (text === "qa-failed") return "QA failed";
  if (text === "in-progress" || text === "progress") return "In progress";
  if (text === "deployed") return "Deployed";
  if (text === "pending") return "Pending";
  if (text === "") return "";
  return text.replaceAll("-", " ").replace(/\\b\\w/g, (letter) => letter.toUpperCase());
}

function qaLabel(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("fail")) return "QA failed";
  if (text.includes("pass")) return "QA passed";
  return "QA " + statusLabel(value);
}

function showQaPill(status, verdict) {
  if (!verdict) return false;
  return statusLabel(status) !== qaLabel(verdict);
}

function prettyMemoryJson(parsed, node) {
  if (!parsed || typeof parsed !== "object") return "";
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return "";
    if (parsed.every((item) => typeof item === "string" || typeof item === "number")) return parsed.join(", ");
    return parsed.length + " items";
  }
  if (parsed.method && parsed.path) {
    const source = parsed.source === "openapi" ? "OpenAPI" : (parsed.source ? String(parsed.source) : "");
    return String(parsed.method).toUpperCase() + " " + parsed.path + (source ? " · " + source : "");
  }
  if (parsed.dto) {
    const fields = Array.isArray(parsed.fields) ? parsed.fields.join(", ") : "";
    return String(parsed.dto) + (fields ? " · " + fields : "");
  }
  if (parsed.openapi || parsed.swagger) {
    return ((node && node.title) || "API") + " · OpenAPI contract";
  }
  if (parsed.name && (parsed.version || parsed.scripts || parsed.private !== undefined)) {
    return String(parsed.name) + (parsed.version ? " · " + parsed.version : "");
  }
  const keys = Object.keys(parsed).filter((key) => key !== "body" && (typeof parsed[key] === "string" || typeof parsed[key] === "number" || typeof parsed[key] === "boolean"));
  if (keys.length === 0) return "Structured record";
  return keys.slice(0, 4).map((key) => String(parsed[key])).join(" · ");
}

function memoryContent(value, node) {
  const text = String(value || "").trim();
  const lowered = text.toLowerCase();
  if (text === "" || lowered === "unset" || lowered === "deferred" || lowered === "placeholder" || lowered === "todo" || lowered === "tbd" || lowered === "unconfigured") {
    return "No answer recorded yet.";
  }
  if (node && text === "Package " + String(node.title || "")) return "";
  if (node && node.type === "Squad" && /^squad\\s+/i.test(text) && /owns its configured repositories\\.?$/i.test(text)) {
    return "Owns the configured repositories.";
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const pretty = prettyMemoryJson(JSON.parse(text), node);
      if (pretty) return pretty;
    } catch {
      const method = text.match(/"method"\\s*:\\s*"([A-Za-z]+)"/);
      const path = text.match(/"path"\\s*:\\s*"([^"]+)"/);
      if (method && path) return method[1].toUpperCase() + " " + path[1] + " · OpenAPI";
    }
    return "Structured record";
  }
  if (/openapi\\s*:/i.test(text) || text.indexOf("openapi:") !== -1) {
    return ((node && node.title) || "API") + " · OpenAPI contract";
  }
  if ((text.startsWith("import ") || text.startsWith("export ") || text.startsWith("const ") || text.startsWith("function ")) && text.length > 80) {
    return "Source for " + ((node && node.title) || "this node");
  }
  return text;
}

function pill(label, tone) {
  return el("span", { class: "pill " + (tone || statusTone(label)), text: label });
}

function evidenceLabel(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("fail")) return "Failed";
  if (text.includes("pass") || text === "deployed") return "Passed";
  if (text.includes("run") || text.includes("progress") || text === "pending") return "Running";
  return statusLabel(value) || "Check";
}

function evidenceRows(raw, hideUniform) {
  let items = raw;
  if (typeof raw === "string") {
    try { items = JSON.parse(raw); } catch { items = []; }
  }
  if (!Array.isArray(items) || items.length === 0) return null;
  const labels = items.map((item) => evidenceLabel(item.status));
  const uniform = hideUniform === true && labels.length > 0 && labels.every((label) => label === labels[0]);
  const list = el("ul", { class: "checklist" });
  for (const item of items) {
    const label = evidenceLabel(item.status);
    const row = el("li", { class: "check-row is-" + label.toLowerCase() });
    row.append(el("span", { text: item.assertion || item.name || "Check" }));
    if (!uniform) row.append(pill(label, statusTone(item.status)));
    list.append(row);
  }
  return list;
}

function inspectClone(card) {
  const clone = card.cloneNode(true);
  const heading = clone.querySelector("h3");
  if (heading) heading.remove();
  return clone;
}

function fileList(files) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const list = el("ul", { class: "file-list" });
  for (const file of files) list.append(el("li", { text: String(file) }));
  return list;
}

function cardHead(title, pick) {
  const head = el("div", { class: "card-head pick-head" });
  if (pick) head.append(pick);
  head.append(el("h3", { text: title }));
  return head;
}

function chipLink(label, url) {
  if (/^https?:\\/\\//.test(url)) return el("a", { class: "chip", href: url, target: "_blank", rel: "noreferrer", text: label });
  return el("span", { class: "chip", text: label });
}

function shortRef(url, kind) {
  const match = String(url || "").match(/\\/(issues|pull)\\/(\\d+)/);
  if (match) return (kind || (match[1] === "pull" ? "PR" : "Issue")) + " #" + match[2];
  return kind || "Link";
}

function selectedIds(map) {
  return Object.keys(map).filter((id) => map[id]);
}

function pageSizeOf(value) {
  const size = Number(value);
  return size === 50 || size === 100 ? size : 20;
}

function sortOf(value) {
  return value === "oldest" || value === "failed" ? value : "newest";
}

function olderThan30d(value) {
  const stamp = Date.parse(value || "");
  return Number.isFinite(stamp) && stamp < Date.now() - 30 * 24 * 60 * 60 * 1000;
}

function isFailedRow(row) {
  return (String(row.status || "") + " " + String(row.qaVerdict || "") + " " + String(row.title || "") + " " + String(row.content || "")).toLowerCase().includes("fail");
}

function currentPage() {
  if (state.tab === "tasks") return state.taskPage;
  if (state.tab === "changes") return state.changePage;
  if (state.tab === "bots") return state.memoryPage;
  return state.chatPage;
}

function currentQuery() {
  if (state.tab === "tasks") return state.taskQuery;
  if (state.tab === "changes") return state.changeQuery;
  if (state.tab === "bots") return state.memoryQuery;
  return state.chatQuery;
}

function currentStatus() {
  if (state.tab === "tasks") return state.taskStatus;
  if (state.tab === "bots") return state.memoryStatus;
  return "";
}

function currentPageSize() {
  if (state.tab === "tasks") return state.taskPageSize;
  if (state.tab === "changes") return state.changePageSize;
  if (state.tab === "bots") return state.memoryPageSize;
  return state.chatPageSize;
}

function currentSort() {
  if (state.tab === "tasks") return state.taskSort;
  if (state.tab === "changes") return state.changeSort;
  if (state.tab === "bots") return state.memorySort;
  return "";
}

function memorySortOf(value) {
  return value === "oldest" ? "oldest" : "newest";
}

function currentArchived() {
  if (state.tab === "tasks") return state.taskArchived;
  if (state.tab === "changes") return state.changeArchived;
  if (state.tab === "chat") return state.chatArchived;
  return false;
}

function readUrl() {
  const params = new URLSearchParams(location.search);
  const tab = params.get("tab");
  if (tab === "chat" || tab === "tasks" || tab === "changes" || tab === "bots") state.tab = tab;
  const page = Number(params.get("page") || "1");
  const pageSize = pageSizeOf(params.get("pageSize") || "20");
  const query = params.get("q") || "";
  const status = params.get("status") || "";
  const sort = sortOf(params.get("sort") || "newest");
  const archived = params.get("archived") === "1";
  const view = params.get("view");
  state.graphOpen = params.get("graph") === "1";
  if (state.tab === "chat") {
    state.chatPage = Number.isInteger(page) && page > 0 ? page : 1;
    state.chatPageSize = pageSize;
    state.chatQuery = query;
    state.chatArchived = archived;
  } else if (state.tab === "tasks") {
    state.taskPage = Number.isInteger(page) && page > 0 ? page : 1;
    state.taskPageSize = pageSize;
    state.taskQuery = query;
    state.taskStatus = status === "" ? "all" : status;
    state.taskSort = sort;
    state.taskArchived = archived;
  } else if (state.tab === "changes") {
    state.changePage = Number.isInteger(page) && page > 0 ? page : 1;
    state.changePageSize = pageSize;
    state.changeQuery = query;
    state.changeSort = sort;
    state.changeArchived = archived;
  } else {
    state.memoryPage = Number.isInteger(page) && page > 0 ? page : 1;
    state.memoryPageSize = pageSize;
    state.memoryQuery = query;
    state.memoryStatus = status === "" ? "active" : status;
    state.memoryType = params.get("type") || "";
    state.memoryTeam = params.get("team") || "";
    state.memorySort = memorySortOf(params.get("sort") || "newest");
    if (view === "tree" || view === "timeline" || view === "graph") state.memoryView = view;
  }
}

function writeUrl(push) {
  const params = new URLSearchParams();
  params.set("tab", state.tab);
  params.set("page", String(currentPage()));
  params.set("pageSize", String(currentPageSize()));
  if (currentQuery()) params.set("q", currentQuery());
  if (currentStatus() && currentStatus() !== "all") params.set("status", currentStatus());
  if (currentSort() && currentSort() !== "newest") params.set("sort", currentSort());
  if (currentArchived()) params.set("archived", "1");
  if (state.tab === "bots") {
    params.set("view", state.memoryView);
    if (state.memoryType) params.set("type", state.memoryType);
    if (state.memoryTeam) params.set("team", state.memoryTeam);
  }
  if (state.tab === "changes" && state.graphOpen) params.set("graph", "1");
  const next = location.pathname + "?" + params.toString();
  if (push) history.pushState({}, "", next);
  else history.replaceState({}, "", next);
}

function pageSizeSelect(current, onChange) {
  const size = el("select", { "aria-label": "Page size" });
  const values = ["20", "50", "100"];
  if (!values.includes(String(current))) values.push(String(current));
  for (const value of values) size.append(el("option", { value, text: value }));
  size.value = String(current);
  size.addEventListener("change", () => onChange(pageSizeOf(size.value)));
  return size;
}

function sortSelect(current, onChange, includeFailed) {
  const sort = el("select", { "aria-label": "Sort" });
  const options = includeFailed === false
    ? [["newest", "Newest"], ["oldest", "Oldest"]]
    : [["newest", "Newest"], ["oldest", "Oldest"], ["failed", "Failed first"]];
  for (const value of options) {
    sort.append(el("option", { value: value[0], text: value[1] }));
  }
  sort.value = current;
  sort.addEventListener("change", () => onChange(includeFailed === false ? memorySortOf(sort.value) : sortOf(sort.value)));
  return sort;
}

function pager(host, page, total, pageSize, onPage, onPageSize) {
  host.replaceChildren();
  if (!total) return;
  const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(total || 0, page * pageSize);
  const previous = el("button", { type: "button", class: "ghost", text: "Previous", onclick: () => onPage(Math.max(1, page - 1)) });
  const next = el("button", { type: "button", class: "ghost", text: "Next", onclick: () => onPage(Math.min(pages, page + 1)) });
  const more = el("button", { type: "button", class: "ghost", text: "Load more", onclick: () => onPage(Math.min(pages, page + 1)) });
  if (page <= 1) {
    previous.classList.add("is-idle");
    previous.disabled = true;
  }
  if (page >= pages) {
    next.classList.add("is-idle");
    next.disabled = true;
    more.classList.add("is-idle");
    more.disabled = true;
  }
  host.append(previous);
  host.append(el("span", { class: "pager-range", text: "Showing " + start + "-" + end + " of " + (total || 0) }));
  host.append(next);
  if (pages > 1) host.append(more);
  if (onPageSize) host.append(pageSizeSelect(pageSize, onPageSize));
}

async function purgeSelected(path, ids, noun) {
  if (ids.length === 0) return;
  if (!window.confirm("Purge " + ids.length + " archived " + noun + "? GitHub issues and pull requests stay untouched.")) return;
  await api(path, { method: "POST", body: JSON.stringify({ ids, confirmCount: ids.length }) });
}

function setExpanded(id, open) {
  const node = document.getElementById(id);
  if (node) node.hidden = !open;
}

function closeDrawer() {
  setExpanded("drawer", false);
  setExpanded("drawer-scrim", false);
  document.body.removeAttribute("data-drawer");
  const open = document.getElementById("open-drawer");
  if (open) open.setAttribute("aria-expanded", "false");
}

function openDrawer() {
  closeInspector();
  setExpanded("drawer", true);
  setExpanded("drawer-scrim", true);
  document.body.setAttribute("data-drawer", "open");
  const open = document.getElementById("open-drawer");
  if (open) open.setAttribute("aria-expanded", "true");
}

function closeOverflow() {
  setExpanded("chat-overflow", false);
  document.body.removeAttribute("data-overflow");
  for (const id of ["open-overflow", "open-overflow-desktop"]) {
    const button = document.getElementById(id);
    if (button) button.setAttribute("aria-expanded", "false");
  }
}

function toggleOverflow() {
  const panel = document.getElementById("chat-overflow");
  const open = panel ? panel.hidden : true;
  setExpanded("chat-overflow", open);
  if (open) document.body.setAttribute("data-overflow", "open");
  else document.body.removeAttribute("data-overflow");
  for (const id of ["open-overflow", "open-overflow-desktop"]) {
    const button = document.getElementById(id);
    if (button) button.setAttribute("aria-expanded", open ? "true" : "false");
  }
}

function closeInspector() {
  const inspector = document.getElementById("inspector");
  if (inspector) inspector.hidden = true;
  setExpanded("inspector-scrim", false);
  document.body.removeAttribute("data-inspect");
  if (typeof state === "undefined") return;
  const hadGraph = !!state.graphInspect;
  const hadMemory = !!state.memoryInspect;
  state.graphInspect = null;
  state.memoryInspect = null;
  if (hadGraph && typeof paintGraphInspect === "function") paintGraphInspect();
  if (hadMemory && typeof paintBots === "function" && state.tab === "bots") paintBots();
  if (typeof paintSwitcher === "function") paintSwitcher();
}

function openInspector(title, nodes) {
  const inspector = document.getElementById("inspector");
  const body = document.getElementById("inspector-body");
  const heading = document.getElementById("inspector-title");
  if (!inspector || !body) return;
  if (heading) heading.textContent = title || "Inspect";
  body.replaceChildren();
  for (const node of nodes || []) body.append(node);
  inspector.hidden = false;
  document.body.setAttribute("data-inspect", "open");
  if (window.innerWidth < 768) setExpanded("inspector-scrim", true);
  if (typeof paintSwitcher === "function") paintSwitcher();
}

function presentLiveProduct(host) {
  if (!host) return;
  for (const cell of host.querySelectorAll("td")) {
    const value = String(cell.textContent || "").trim();
    if (/^(captured|refunded|pending|failed)$/i.test(value)) cell.textContent = statusLabel(value);
  }
  if (window.innerWidth >= 768) return;
  const table = host.querySelector("table");
  if (!table || host.querySelector(".product-rows")) return;
  const headers = [...table.querySelectorAll("thead th")].map((cell) => cell.textContent || "");
  const list = el("div", { class: "product-rows" });
  for (const row of table.querySelectorAll("tbody tr")) {
    const card = el("div", { class: "product-row" });
    [...row.children].forEach((cell, index) => {
      const value = String(cell.textContent || "").trim();
      card.append(el("div", { class: "product-field" }, [
        el("span", { class: "muted", text: headers[index] || "" }),
        el("span", { text: /^(captured|refunded|pending|failed)$/i.test(value) ? statusLabel(value) : value }),
      ]));
    });
    list.append(card);
  }
  table.replaceWith(list);
}

function bindTeamSwitch(id) {
  const switcher = document.getElementById(id);
  if (!switcher) return;
  switcher.addEventListener("change", () => {
    location.href = "/team/" + switcher.value;
  });
}

function bindShell() {
  const open = document.getElementById("open-drawer");
  if (open) open.addEventListener("click", () => openDrawer());
  const close = document.getElementById("close-drawer");
  if (close) close.addEventListener("click", () => closeDrawer());
  const scrim = document.getElementById("drawer-scrim");
  if (scrim) scrim.addEventListener("click", () => closeDrawer());
  for (const id of ["open-overflow", "open-overflow-desktop"]) {
    const button = document.getElementById(id);
    if (button) button.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleOverflow();
    });
  }
  document.addEventListener("click", (event) => {
    const panel = document.getElementById("chat-overflow");
    if (!panel || panel.hidden) return;
    if (panel.contains(event.target) || event.target.closest("#open-overflow, #open-overflow-desktop")) return;
    closeOverflow();
  });
  const collapse = document.getElementById("collapse-sidebar");
  const expand = document.getElementById("expand-sidebar");
  const syncSidebar = () => {
    const collapsed = document.body.classList.contains("sidebar-collapsed");
    if (expand) expand.hidden = !collapsed;
  };
  if (collapse) collapse.addEventListener("click", () => {
    document.body.classList.add("sidebar-collapsed");
    syncSidebar();
  });
  if (expand) expand.addEventListener("click", () => {
    document.body.classList.remove("sidebar-collapsed");
    syncSidebar();
  });
  syncSidebar();
  const closeInspect = document.getElementById("close-inspector");
  if (closeInspect) closeInspect.addEventListener("click", () => closeInspector());
  const inspectScrim = document.getElementById("inspector-scrim");
  if (inspectScrim) inspectScrim.addEventListener("click", () => closeInspector());
  bindTeamSwitch("team-switch");
  bindTeamSwitch("team-switch-mobile");
  const template = document.getElementById("live-screen");
  const showScreen = () => {
    const host = document.getElementById("live-product");
    if (!host || !template) return;
    host.hidden = false;
    host.replaceChildren(template.content.cloneNode(true));
    presentLiveProduct(host);
    closeDrawer();
    openInspector("Screen preview", [host]);
  };
  for (const id of ["open-screen", "open-screen-mobile"]) {
    const screenBtn = document.getElementById(id);
    if (screenBtn) screenBtn.addEventListener("click", showScreen);
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeDrawer();
      closeOverflow();
      closeInspector();
    }
  });
}
`;
}
