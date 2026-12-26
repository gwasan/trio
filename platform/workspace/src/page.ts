function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderWorkspace(input: {
  readonly team: string;
  readonly teams: readonly string[];
  readonly screenHtml?: string;
  readonly appHref?: string;
}): string {
  const team = escapeHtml(input.team);
  const app = input.appHref === undefined ? "" : `<a href="${escapeHtml(input.appHref)}">Open ${team} app</a>`;
  const links = input.teams
    .map((name) => `<a href="/team/${escapeHtml(name)}">${escapeHtml(name)}</a>`)
    .join("") + app;
  const screen = input.screenHtml === undefined || input.screenHtml === "" ? "" : `<section class="live-product" aria-label="Live product">${input.screenHtml}</section>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${team} workspace</title>
  <style>
    :root { color-scheme: light; --ink:#1c1917; --muted:#78716c; --line:#e7e5e4; --bg:#f6f5f2; --card:#fff; --accent:#1d4ed8; --ok:#047857; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; color: var(--ink); background: var(--bg); overflow-x: hidden; }
    .chrome { position: sticky; top: 0; z-index: 5; }
    header { background: #111827; color: #f9fafb; padding: 0.75rem 1rem; }
    header h1 { margin: 0; font-size: 1.05rem; }
    header p { margin: 0.2rem 0 0; color: #d1d5db; font-size: 0.85rem; }
    .team-links { display: flex; gap: 0.75rem; flex-wrap: wrap; margin-top: 0.4rem; }
    .team-links a { color: #dbeafe; }
    nav.tabs { display: flex; gap: 0.35rem; flex-wrap: wrap; padding: 0.6rem 0.75rem; background: #fff; border-bottom: 1px solid var(--line); }
    nav.tabs button { border: 1px solid var(--line); background: #fff; border-radius: 999px; padding: 0.45rem 0.8rem; white-space: nowrap; font: inherit; }
    nav.tabs button[aria-selected="true"] { background: #111827; color: #fff; border-color: #111827; }
    main { padding: 0.75rem; max-width: 90rem; margin: 0 auto; overflow-x: hidden; }
    .panel { display: none; }
    .panel.active { display: block; }
    .switcher { display: flex; gap: 0.4rem; overflow-x: auto; margin-bottom: 0.75rem; max-width: 100%; }
    .switcher button { border: 1px solid var(--line); background: #fff; border-radius: 0.7rem; padding: 0.4rem 0.7rem; font: inherit; white-space: nowrap; }
    .switcher button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
    #chat-log, .stack { display: grid; gap: 0.7rem; }
    .bubble { background: var(--card); border: 1px solid var(--line); border-radius: 1rem; padding: 0.75rem 0.9rem; max-width: 100%; overflow-wrap: anywhere; }
    .bubble.user { background: #eff6ff; }
    .bubble .who { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.25rem; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 0.9rem; padding: 0.8rem; max-width: 100%; overflow-wrap: anywhere; }
    .card a { color: var(--accent); }
    .card h3 { margin: 0 0 0.4rem; font-size: 0.95rem; }
    .option { display: block; width: 100%; text-align: left; margin: 0.4rem 0; padding: 0.7rem; border-radius: 0.75rem; border: 1px solid var(--line); background: #fff; font: inherit; }
    .option.primary { border-color: var(--accent); box-shadow: 0 0 0 2px #dbeafe; }
    .rank { display: inline-block; min-width: 1.4rem; font-weight: 700; color: var(--accent); }
    .pill { display: inline-block; background: #ecfdf5; color: var(--ok); border-radius: 999px; padding: 0.15rem 0.55rem; font-size: 0.8rem; }
    form.composer { display: grid; gap: 0.5rem; margin-top: 0.8rem; }
    textarea, input[type="text"] { width: 100%; min-height: 3.2rem; font: inherit; padding: 0.6rem; border-radius: 0.7rem; border: 1px solid var(--line); }
    button.send, .ghost { font: inherit; border-radius: 0.7rem; padding: 0.55rem 0.8rem; border: 1px solid var(--line); background: #111827; color: #fff; }
    .ghost { background: #fff; color: var(--ink); }
    .meter { height: 0.55rem; background: #e5e7eb; border-radius: 999px; overflow: hidden; }
    .meter > span { display: block; height: 100%; background: var(--accent); }
    .live-product { margin-top: 1rem; background: #fff; border: 1px solid var(--line); border-radius: 0.9rem; padding: 0.8rem; overflow: auto; max-width: 100%; }
    body[data-tab="graph"] .live-product, body[data-tab="tasks"] .live-product, body[data-tab="bots"] .live-product { display: none; }
    .live-product table { width: 100%; border-collapse: collapse; }
    .live-product th, .live-product td { text-align: left; padding: 0.4rem; border-bottom: 1px solid var(--line); }
    .graph-toolbar { display: flex; gap: 0.5rem; margin-bottom: 0.6rem; }
    .graph-canvas { position: relative; min-height: 36rem; overflow: auto; border-radius: 1rem; background-color: #f3f4f6; background-image: radial-gradient(#d1d5db 1px, transparent 1px); background-size: 16px 16px; }
    .graph-stage { position: relative; min-width: 56rem; min-height: 36rem; padding-bottom: 2rem; }
    .gnode { position: absolute; z-index: 2; width: 14rem; background: #fff; border: 1px solid #e5e7eb; border-radius: 0.9rem; padding: 0.7rem; box-shadow: 0 1px 2px rgb(0 0 0 / 0.04); }
    .gnode.changed { outline: 2px solid #93c5fd; }
    .badge { display: inline-block; font-size: 0.7rem; letter-spacing: 0.04em; text-transform: uppercase; color: #6b7280; }
    .gnode h3 { margin: 0.2rem 0; font-size: 0.95rem; }
    .gnode p, .gnode li { margin: 0.15rem 0; font-size: 0.78rem; color: #4b5563; }
    .gnode button { margin-top: 0.4rem; font: inherit; font-size: 0.75rem; }
    svg.edges { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; pointer-events: none; }
    .edge-label { font-size: 11px; fill: #6b7280; paint-order: stroke; stroke: #f3f4f6; stroke-width: 3px; }
    .memory-layer { display: grid; gap: 0.7rem; max-width: 100%; }
    .memory-layer h2 { margin: 0.4rem 0 0; font-size: 1rem; }
    .memory-toolbar, .memory-filters { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; max-width: 100%; }
    .memory-filters input, .memory-filters select { min-height: 2.4rem; width: auto; flex: 1 1 8rem; max-width: 100%; }
    .memory-tree { display: grid; gap: 0.7rem; }
    .memory-tree details > summary { cursor: pointer; }
    .memory-tree details h3 { display: inline; }
    .memory-node { display: grid; gap: 0.25rem; }
    .memory-node input { width: auto; min-height: 0; }
    .muted { color: var(--muted); font-size: 0.8rem; }
    .memory-graph { position: relative; min-height: 16rem; overflow: auto; max-width: 100%; border: 1px solid var(--line); border-radius: 0.9rem; background: #f8fafc; }
    .memory-gnode { position: absolute; width: min(10.5rem, calc(50% - 1.2rem)); }
    .memory-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .memory-inspect { display: grid; gap: 0.45rem; }
    @media (max-width: 720px) {
      header { padding: 0.65rem 0.75rem; }
      .gnode { width: 13.25rem; }
    }
  </style>
</head>
<body data-tab="chat">
  <div class="chrome">
    <header>
      <h1>${team} workspace</h1>
      <p>Message the chief of staff for ${team}.</p>
      <div class="team-links">${links}</div>
    </header>
    <nav class="tabs" aria-label="Workspace">
      <button type="button" data-tab="chat" aria-selected="true">Chat</button>
      <button type="button" data-tab="tasks" aria-selected="false">Tasks &amp; Evidence</button>
      <button type="button" data-tab="graph" aria-selected="false">Flow Graph</button>
      <button type="button" data-tab="bots" aria-selected="false">Bots &amp; Memory</button>
    </nav>
  </div>
  <main>
    <aside id="chat" class="panel active" aria-label="Chat with the chief of staff">
      <div id="bot-switcher" class="switcher" role="toolbar" aria-label="Bots"></div>
      <div id="chat-log"></div>
      <form class="composer" id="chat-form">
        <label for="message">Message</label>
        <textarea id="message" name="message" placeholder="Describe a feature, a specialist bot, or a handoff"></textarea>
        <button class="send" type="submit">Send</button>
      </form>
    </aside>
    <section id="panel-tasks" class="panel">
      <div id="task-list" class="stack"></div>
    </section>
    <section id="panel-graph" class="panel">
      <div class="graph-toolbar">
        <button type="button" class="ghost" id="expand-all">Expand all</button>
        <button type="button" class="ghost" id="collapse-all">Collapse all</button>
      </div>
      <div class="graph-canvas" id="graph-canvas"><div class="graph-stage" id="graph-stage"></div></div>
    </section>
    <section id="panel-bots" class="panel">
      <div id="bots-panel" class="stack"></div>
    </section>
    ${screen}
  </main>
  <script type="module" src="/team/${team}/workspace.js"></script>
</body>
</html>`;
}
