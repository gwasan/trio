export function workspaceClientMarkdown(): string {
  return `let mermaidLoader = null;
let mermaidSeq = 0;

function inlineMarkdown(text) {
  const escaped = escapeHtml(text);
  const slots = [];
  const hold = (html) => {
    const token = "INLINESLOT" + slots.length + "ENDSLOT";
    slots.push(html);
    return token;
  };
  const withCode = escaped.replace(/\\\`([^\\\`]+)\\\`/g, (_, code) => hold("<code>" + code + "</code>"));
  const withBold = withCode.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
  const withLinks = withBold.replace(/\\[([^\\]]+)\\]\\((https?:[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  return withLinks.replace(/INLINESLOT(\\d+)ENDSLOT/g, (_, index) => slots[Number(index)] || "");
}

function isTableDivider(line) {
  return /^\\|?\\s*:?-{3,}:?\\s*(\\|\\s*:?-{3,}:?\\s*)+\\|?$/.test(line.trim());
}

function splitTableRow(line) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  return value.split("|").map((cell) => cell.trim());
}

function renderTable(rows) {
  if (rows.length < 2) return "<p>" + inlineMarkdown(rows.join(" ")) + "</p>";
  const head = splitTableRow(rows[0]);
  const body = rows.slice(2).map(splitTableRow);
  const html = ["<div class=\\"table-wrap\\"><table><thead><tr>"];
  for (const cell of head) html.push("<th>" + inlineMarkdown(cell) + "</th>");
  html.push("</tr></thead><tbody>");
  for (const row of body) {
    html.push("<tr>");
    for (let i = 0; i < head.length; i += 1) html.push("<td>" + inlineMarkdown(row[i] || "") + "</td>");
    html.push("</tr>");
  }
  html.push("</tbody></table></div>");
  return html.join("");
}

function renderProse(text) {
  const lines = String(text || "").split(/\\n/);
  const html = [];
  let list = false;
  let table = [];
  const flushTable = () => {
    if (table.length === 0) return;
    html.push(renderTable(table));
    table = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] || "";
    const next = lines[index + 1] || "";
    if (table.length > 0) {
      if (line.includes("|")) {
        table.push(line);
        continue;
      }
      flushTable();
    } else if (line.includes("|") && isTableDivider(next)) {
      if (list) { html.push("</ul>"); list = false; }
      table.push(line);
      continue;
    }
    flushTable();
    if (/^[-*] /.test(line)) {
      if (!list) { html.push("<ul>"); list = true; }
      html.push("<li>" + inlineMarkdown(line.slice(2)) + "</li>");
    } else {
      if (list) { html.push("</ul>"); list = false; }
      if (line.trim() !== "") html.push("<p>" + inlineMarkdown(line) + "</p>");
    }
  }
  flushTable();
  if (list) html.push("</ul>");
  return html.join("");
}

function renderFence(lang, body) {
  const kind = String(lang || "").trim().toLowerCase();
  if (kind === "mermaid") {
    return '<div class="mermaid-block" data-diagram="mermaid"><pre class="mermaid-source" hidden>' + escapeHtml(body) + "</pre></div>";
  }
  const label = langLabel(kind);
  return '<figure class="code-block"><div class="code-toolbar"><span class="code-lang">' + escapeHtml(label) + '</span><button type="button" class="ghost copy-code">Copy</button></div><pre><code>' + escapeHtml(body) + "</code></pre></figure>";
}

function langLabel(kind) {
  if (kind === "ts" || kind === "tsx") return "TypeScript";
  if (kind === "js" || kind === "jsx") return "JavaScript";
  if (kind === "json") return "JSON";
  if (kind === "css") return "CSS";
  if (kind === "html") return "HTML";
  if (kind === "py") return "Python";
  if (kind === "sh" || kind === "bash") return "Shell";
  if (kind === "") return "Code";
  return kind;
}

async function copyCodeText(value) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.append(field);
  field.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { copied = false; }
  field.remove();
  return copied;
}

function renderMarkdown(text) {
  const source = String(text || "");
  const fences = [];
  const stripped = source.replace(/\`\`\`([^\\n\`]*)\\r?\\n([\\s\\S]*?)\`\`\`/g, (_, lang, body) => {
    const token = "FENCEBLOCK" + fences.length + "ENDFENCE";
    fences.push({ lang: String(lang || ""), body: String(body || "").replace(/\\n$/, "") });
    return "\\n" + token + "\\n";
  });
  let html = renderProse(stripped);
  html = html.replace(/<p>FENCEBLOCK(\\d+)ENDFENCE<\\/p>/g, (_, index) => {
    const fence = fences[Number(index)];
    return fence ? renderFence(fence.lang, fence.body) : "";
  });
  html = html.replace(/FENCEBLOCK(\\d+)ENDFENCE/g, (_, index) => {
    const fence = fences[Number(index)];
    return fence ? renderFence(fence.lang, fence.body) : "";
  });
  const wrap = el("div", { class: "md" });
  wrap.innerHTML = html;
  for (const button of wrap.querySelectorAll(".copy-code")) {
    button.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const block = button.closest(".code-block");
      const code = block ? block.querySelector("code") : null;
      const value = code ? code.textContent || "" : "";
      const copied = await copyCodeText(value);
      button.textContent = copied ? "Copied" : "Copy failed";
      window.setTimeout(() => { button.textContent = "Copy"; }, 1600);
    });
  }
  void hydrateMermaid(wrap);
  return wrap;
}

function loadMermaid() {
  if (!mermaidLoader) {
    mermaidLoader = import("/team/" + team + "/mermaid.js").then((mod) => mod.default).catch(() => null);
  }
  return mermaidLoader;
}

async function hydrateMermaid(root) {
  const blocks = [...(root || document).querySelectorAll(".mermaid-block")];
  if (blocks.length === 0) return;
  const mermaid = await loadMermaid();
  for (const block of blocks) {
    if (block.getAttribute("data-ready") === "1") continue;
    const sourceNode = block.querySelector(".mermaid-source");
    let source = sourceNode ? sourceNode.textContent || "" : "";
    if (window.innerWidth < 640) {
      source = source.replace(/^\\s*flowchart\\s+LR\\b/m, "flowchart TB").replace(/^\\s*graph\\s+LR\\b/m, "graph TB");
    }
    if (!mermaid || source.trim() === "") {
      fallbackDiagram(block, source);
      continue;
    }
    try {
      mermaidSeq += 1;
      const rendered = await mermaid.render("mmd" + mermaidSeq, source);
      block.replaceChildren();
      block.insertAdjacentHTML("beforeend", rendered.svg);
      const svg = block.querySelector("svg");
      if (svg) {
        fitMermaidNodes(svg);
        const view = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0;
        svg.removeAttribute("height");
        svg.removeAttribute("width");
        svg.style.width = "100%";
        svg.style.maxWidth = view > 0 ? view + "px" : "100%";
        svg.style.height = "auto";
        svg.style.minWidth = "0";
        svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
      }
      block.setAttribute("data-ready", "1");
    } catch {
      fallbackDiagram(block, source);
    }
  }
}

function fitMermaidNodes(svg) {
  const padX = 22;
  const padY = 12;
  let minX = 0;
  let minY = 0;
  let maxX = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0;
  let maxY = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.height : 0;
  for (const node of svg.querySelectorAll("g.node")) {
    const shape = node.querySelector("rect");
    const label = node.querySelector("text");
    if (!shape || !label || typeof label.getBBox !== "function" || typeof shape.getBBox !== "function") continue;
    const textBox = label.getBBox();
    const shapeBox = shape.getBBox();
    const needW = Math.ceil(textBox.width + padX * 2);
    const needH = Math.ceil(textBox.height + padY * 2);
    if (needW > shapeBox.width + 0.5) {
      const extra = needW - shapeBox.width;
      const x = Number(shape.getAttribute("x") || shapeBox.x);
      shape.setAttribute("width", String(needW));
      shape.setAttribute("x", String(x - extra / 2));
    }
    if (needH > shapeBox.height + 0.5) {
      const extra = needH - shapeBox.height;
      const y = Number(shape.getAttribute("y") || shapeBox.y);
      shape.setAttribute("height", String(needH));
      shape.setAttribute("y", String(y - extra / 2));
    }
    const grown = shape.getBBox();
    minX = Math.min(minX, grown.x - 8);
    minY = Math.min(minY, grown.y - 8);
    maxX = Math.max(maxX, grown.x + grown.width + 8);
    maxY = Math.max(maxY, grown.y + grown.height + 8);
  }
  if (maxX > 0 && maxY > 0) {
    svg.setAttribute("viewBox", minX + " " + minY + " " + (maxX - minX) + " " + (maxY - minY));
  }
}

function fallbackDiagram(block, source) {
  block.replaceChildren();
  const pre = el("pre", { class: "diagram-fallback" });
  pre.append(el("code", { text: source }));
  block.append(pre);
  block.setAttribute("data-ready", "1");
}
`;
}
