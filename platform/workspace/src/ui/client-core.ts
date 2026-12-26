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

function renderMarkdown(text) {
  const escaped = escapeHtml(text);
  const withCode = escaped.replace(/\\\`([^\\\`]+)\\\`/g, "<code>$1</code>");
  const withBold = withCode.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
  const withLinks = withBold.replace(/\\[([^\\]]+)\\]\\((https?:[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  const lines = withLinks.split(/\\n/);
  const html = [];
  let list = false;
  for (const line of lines) {
    if (/^[-*] /.test(line)) {
      if (!list) { html.push("<ul>"); list = true; }
      html.push("<li>" + line.slice(2) + "</li>");
    } else {
      if (list) { html.push("</ul>"); list = false; }
      if (line.trim() !== "") html.push("<p>" + line + "</p>");
    }
  }
  if (list) html.push("</ul>");
  const wrap = el("div", { class: "md" });
  wrap.innerHTML = html.join("");
  return wrap;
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
  if (text.includes("run") || text.includes("progress") || text.includes("qa")) return "warn";
  return "neutral";
}

function pill(label, tone) {
  return el("span", { class: "pill " + (tone || statusTone(label)), text: label });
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
  for (const value of ["20", "50", "100"]) size.append(el("option", { value, text: value }));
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
  const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(total || 0, page * pageSize);
  host.append(el("button", { type: "button", class: "ghost", text: "Previous", onclick: () => onPage(Math.max(1, page - 1)) }));
  host.append(el("span", { text: "Showing " + start + "-" + end + " of " + (total || 0) }));
  host.append(el("button", { type: "button", class: "ghost", text: "Next", onclick: () => onPage(Math.min(pages, page + 1)) }));
  host.append(el("button", { type: "button", class: "ghost", text: "Load more", onclick: () => onPage(Math.min(pages, page + 1)) }));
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
  const open = document.getElementById("open-drawer");
  if (open) open.setAttribute("aria-expanded", "false");
}

function openDrawer() {
  closeInspector();
  setExpanded("drawer", true);
  setExpanded("drawer-scrim", true);
  const open = document.getElementById("open-drawer");
  if (open) open.setAttribute("aria-expanded", "true");
}

function closeOverflow() {
  setExpanded("chat-overflow", false);
  for (const id of ["open-overflow", "open-overflow-desktop"]) {
    const button = document.getElementById(id);
    if (button) button.setAttribute("aria-expanded", "false");
  }
}

function toggleOverflow() {
  const panel = document.getElementById("chat-overflow");
  const open = panel ? panel.hidden : true;
  setExpanded("chat-overflow", open);
  for (const id of ["open-overflow", "open-overflow-desktop"]) {
    const button = document.getElementById(id);
    if (button) button.setAttribute("aria-expanded", open ? "true" : "false");
  }
}

function closeInspector() {
  const inspector = document.getElementById("inspector");
  if (inspector) inspector.hidden = true;
  document.body.removeAttribute("data-inspect");
  if (typeof state === "undefined") return;
  const hadGraph = !!state.graphInspect;
  const hadMemory = !!state.memoryInspect;
  state.graphInspect = null;
  state.memoryInspect = null;
  if (hadGraph && typeof paintGraphInspect === "function") paintGraphInspect();
  if (hadMemory && typeof paintBots === "function" && state.tab === "bots") paintBots();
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
  if (collapse) collapse.addEventListener("click", () => document.body.classList.toggle("sidebar-collapsed"));
  const closeInspect = document.getElementById("close-inspector");
  if (closeInspect) closeInspect.addEventListener("click", () => closeInspector());
  bindTeamSwitch("team-switch");
  bindTeamSwitch("team-switch-mobile");
  const template = document.getElementById("live-screen");
  const showScreen = () => {
    const host = document.getElementById("live-product");
    if (!host || !template) return;
    host.hidden = false;
    host.replaceChildren(template.content.cloneNode(true));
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
