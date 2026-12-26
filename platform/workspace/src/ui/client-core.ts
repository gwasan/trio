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
  taskArchived: false,
  tasks: null,
  taskSelected: {},
  changePage: 1,
  changePageSize: 20,
  changeQuery: "",
  changeArchived: false,
  changes: null,
  changeSelected: {},
  graphOpen: false,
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

function pager(host, page, total, pageSize, onPage) {
  host.replaceChildren();
  const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(total || 0, page * pageSize);
  host.append(el("button", { type: "button", class: "ghost", text: "Previous", onclick: () => onPage(Math.max(1, page - 1)) }));
  host.append(el("span", { text: "Showing " + start + "-" + end + " of " + (total || 0) }));
  host.append(el("button", { type: "button", class: "ghost", text: "Next", onclick: () => onPage(Math.min(pages, page + 1)) }));
  host.append(el("button", { type: "button", class: "ghost", text: "Load more", onclick: () => onPage(Math.min(pages, page + 1)) }));
}

async function purgeSelected(path, ids, noun) {
  if (ids.length === 0) return;
  if (!window.confirm("Purge " + ids.length + " archived " + noun + "? GitHub issues and pull requests stay untouched.")) return;
  await api(path, { method: "POST", body: JSON.stringify({ ids, confirmCount: ids.length }) });
}
`;
}
