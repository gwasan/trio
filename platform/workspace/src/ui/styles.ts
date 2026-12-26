export function workspaceStyles(): string {
  return `
    :root {
      color-scheme: light;
      --ink: #111827;
      --ink-2: #1e2925;
      --muted: #57606a;
      --line: #e4e1d8;
      --bg: #f6f4ef;
      --card: #ffffff;
      --accent: #0b1f3f;
      --ok: #0f766e;
      --warn: #b45309;
      --bad: #b91c1c;
      --tap: 44px;
      --sidebar: 240px;
      --read: 760px;
    }
    * { box-sizing: border-box; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: Inter, system-ui, -apple-system, sans-serif;
      font-size: 16px;
      line-height: 1.5;
      color: var(--ink);
      background: var(--bg);
    }
    button, input, select, textarea { font: inherit; color: inherit; }
    button { cursor: pointer; }
    a { color: var(--accent); }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      border: 0;
    }
    .brand { margin: 0; font-weight: 650; letter-spacing: -0.02em; }
    .muted { color: var(--muted); font-size: 0.8rem; }
    .icon-btn {
      min-width: var(--tap);
      min-height: var(--tap);
      border: 0;
      background: transparent;
      border-radius: 8px;
      font-size: 1.2rem;
      line-height: 1;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 8;
      display: grid;
      grid-template-columns: var(--tap) 1fr var(--tap);
      align-items: center;
      height: 52px;
      padding: 0 0.25rem;
      background: var(--bg);
      border-bottom: 1px solid var(--line);
    }
    .team-title {
      margin: 0;
      font-size: 0.98rem;
      font-weight: 650;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sidebar-title { display: none; text-align: left; margin: 0.7rem 0 0.4rem; }
    .sidebar, .drawer {
      background: var(--card);
      border-right: 1px solid var(--line);
      padding: 0.9rem 0.85rem 1.1rem;
    }
    .sidebar { display: none; }
    .sidebar-brand, .drawer-head, .inspector-head, .chat-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .views { display: grid; gap: 0.3rem; margin-top: 0.9rem; }
    .nav-view {
      min-height: var(--tap);
      text-align: left;
      border: 0;
      border-radius: 8px;
      background: transparent;
      padding: 0.45rem 0.7rem;
      font-weight: 600;
    }
    .nav-view[aria-selected="true"] { background: var(--accent); color: #fff; }
    .drawer-scrim {
      position: fixed;
      inset: 0;
      background: rgb(17 24 39 / 0.28);
      z-index: 9;
    }
    .drawer {
      position: fixed;
      z-index: 10;
      top: 0;
      left: 0;
      width: min(20rem, 88vw);
      height: 100dvh;
      overflow: auto;
    }
    .overflow {
      position: absolute;
      right: 0.5rem;
      top: 52px;
      z-index: 11;
      width: min(22rem, calc(100vw - 1rem));
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 0.7rem;
      box-shadow: 0 10px 28px rgb(17 24 39 / 0.08);
    }
    .stage { min-width: 0; padding: 0.75rem; }
    .panel { display: none; }
    .panel.active { display: block; }
    .chat-lede { margin: 0; color: var(--muted); font-size: 0.82rem; }
    .switcher { display: flex; gap: 0.4rem; overflow-x: auto; max-width: 100%; padding-bottom: 0.15rem; }
    .switcher button, .ghost, button.send, .chip, .pager button, .toolbar button, .memory-toolbar button, .graph-toolbar button, .screen-open { min-height: var(--tap); }
    .switcher button { border: 1px solid var(--line); background: #fff; border-radius: 8px; padding: 0.4rem 0.7rem; white-space: nowrap; }
    .switcher button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
    body[data-tab="chat"] { height: 100dvh; overflow: hidden; display: flex; flex-direction: column; }
    body[data-tab="chat"] .stage { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; padding: 0.45rem 0.7rem 0.55rem; }
    #chat.panel.active { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; width: min(var(--read), 100%); margin: 0 auto; }
    #chat-log, .stack { display: grid; gap: 0.85rem; }
    #chat-log { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0.35rem 0 0.6rem; scroll-padding-top: 0.5rem; }
    .bubble { max-width: 100%; overflow-wrap: anywhere; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0.2rem 0.45rem; align-items: start; }
    .bubble > :not(.pick) { grid-column: 2; }
    .pick { grid-column: 1; grid-row: 1 / span 12; display: inline-flex; align-items: center; justify-content: center; width: var(--tap); height: var(--tap); }
    .bubble.user {
      margin-left: auto;
      max-width: min(28rem, 92%);
      background: #eef2f6;
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 0.65rem 0.8rem;
    }
    .bubble.assistant, .bubble.system {
      margin-right: auto;
      padding: 0.15rem 0 0.85rem;
      border-bottom: 1px solid var(--line);
    }
    .bubble .who { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.25rem; display: flex; justify-content: space-between; gap: 0.5rem; }
    .bubble p { margin: 0.25rem 0; }
    .bubble code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; background: #efece4; padding: 0.05rem 0.3rem; border-radius: 0.3rem; }
    .bubble ul { margin: 0.3rem 0 0.3rem 1.1rem; padding: 0; }
    .card {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 0.85rem;
      max-width: 100%;
      overflow: visible;
      overflow-wrap: anywhere;
    }
    .card a { color: var(--accent); }
    .card h3 { margin: 0 0 0.4rem; font-size: 0.95rem; }
    .kv { display: grid; grid-template-columns: minmax(6rem, 34%) 1fr; gap: 0.25rem 0.7rem; margin: 0.35rem 0 0; }
    .kv dt { color: var(--muted); }
    .kv dd { margin: 0; }
    .option {
      display: grid;
      gap: 0.25rem;
      width: 100%;
      text-align: left;
      margin: 0.4rem 0;
      padding: 0.7rem;
      min-height: var(--tap);
      border-radius: 10px;
      border: 1px solid var(--line);
      background: #fff;
    }
    .option-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
    .option-label { font-weight: 650; }
    .option-detail { color: var(--muted); font-size: 0.88rem; }
    .option.primary, .option.recommended {
      border-color: var(--accent);
      box-shadow: inset 3px 0 0 var(--accent);
      background: #f7f8fb;
    }
    .option[aria-pressed="true"], .option.selected { border-color: var(--ok); box-shadow: inset 3px 0 0 var(--ok); }
    .rank { display: inline-block; min-width: 1.4rem; font-weight: 700; color: var(--accent); }
    .badge-rec { display: inline-flex; align-items: center; margin-left: 0.15rem; color: var(--ok); background: #ecfdf5; border-radius: 999px; padding: 0.1rem 0.5rem; font-size: 0.75rem; font-weight: 700; }
    .pill { display: inline-block; background: #ecfdf5; color: var(--ok); border-radius: 999px; padding: 0.15rem 0.55rem; font-size: 0.78rem; }
    .pill.warn { background: #fffbeb; color: var(--warn); }
    .pill.bad { background: #fef2f2; color: var(--bad); }
    .pill.neutral { background: #f3f1ea; color: var(--muted); }
    form.composer {
      position: sticky;
      bottom: 0;
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: end;
      gap: 0.4rem;
      margin-top: 0.35rem;
      padding: 0.4rem 0.45rem 0.4rem 0.85rem;
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 999px;
    }
    textarea, input[type="text"], input[type="search"], select {
      width: 100%;
      min-height: var(--tap);
      padding: 0.6rem;
      border-radius: 8px;
      border: 1px solid var(--line);
      background: #fff;
    }
    form.composer textarea {
      min-height: 44px;
      max-height: 8rem;
      border: 0;
      padding: 0.55rem 0;
      resize: none;
      background: transparent;
    }
    input[type="checkbox"] { width: 1.15rem; height: 1.15rem; margin: 0; accent-color: var(--accent); }
    .pick input[type="checkbox"] { width: 1.15rem; height: 1.15rem; }
    article.card, .memory-node, .gnode { position: relative; }
    article.card > input[type="checkbox"], .memory-node > input[type="checkbox"] {
      width: var(--tap);
      height: var(--tap);
      min-width: var(--tap);
      min-height: var(--tap);
    }
    button.send {
      width: var(--tap);
      min-width: var(--tap);
      height: var(--tap);
      border: 0;
      border-radius: 999px;
      background: var(--accent);
      color: #fff;
      font-size: 0;
      padding: 0;
    }
    button.send::after { content: "↑"; font-size: 1.1rem; }
    .ghost { border-radius: 8px; padding: 0.55rem 0.8rem; border: 1px solid var(--line); background: #fff; color: var(--ink); }
    .meter { height: 0.55rem; background: #e8e4da; border-radius: 999px; overflow: hidden; }
    .meter > span { display: block; height: 100%; background: var(--accent); }
    .live-product { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 0.8rem; overflow: auto; max-width: 100%; }
    .live-product table { width: 100%; border-collapse: collapse; }
    .live-product th, .live-product td { text-align: left; padding: 0.4rem; border-bottom: 1px solid var(--line); }
    .toolbar, .pager, .memory-toolbar, .memory-filters, .graph-toolbar { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; max-width: 100%; margin-bottom: 0.65rem; }
    .toolbar input, .toolbar select, .memory-filters input, .memory-filters select, .pager select { width: auto; flex: 1 1 8rem; max-width: 100%; }
    .chip { display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 999px; padding: 0.2rem 0.65rem; color: var(--accent); text-decoration: none; background: #fff; min-height: 32px; }
    .row-actions { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.45rem; }
    .empty { color: var(--muted); padding: 1rem 0.2rem; }
    .graph-canvas { position: relative; min-height: 22rem; overflow: auto; max-width: 100%; border-radius: 12px; background-color: #f3f1ea; background-image: radial-gradient(#d9d4c8 1px, transparent 1px); background-size: 16px 16px; }
    .graph-stage { position: relative; min-width: 56rem; min-height: 22rem; padding-bottom: 2rem; transform-origin: 0 0; }
    .graph-stage.vertical { min-width: 0; width: 100%; }
    .gnode { position: absolute; z-index: 2; width: 14rem; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 0.7rem; cursor: pointer; }
    .graph-stage.vertical .gnode { width: calc(100% - 1.5rem); }
    .gnode.changed { outline: 2px solid #99d5cf; }
    .badge { display: inline-block; font-size: 0.7rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
    .gnode h3 { margin: 0.2rem 0; font-size: 0.95rem; }
    .gnode p, .gnode li { margin: 0.15rem 0; font-size: 0.78rem; color: #4b5563; }
    .gnode button { margin-top: 0.4rem; font-size: 0.75rem; min-height: var(--tap); }
    svg.edges { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; pointer-events: none; }
    .edge-label { font-size: 11px; fill: #6b7280; paint-order: stroke; stroke: #f3f1ea; stroke-width: 3px; }
    .graph-inspect { margin-top: 0.7rem; display: grid; gap: 0.4rem; }
    .memory-layer { display: grid; gap: 0.7rem; max-width: 100%; }
    .memory-layer h2 { margin: 0.4rem 0 0; font-size: 1rem; }
    .memory-tree { display: grid; gap: 0.7rem; }
    .memory-tree details > summary, details.roster > summary, details.fold > summary { cursor: pointer; min-height: var(--tap); display: flex; align-items: center; }
    .memory-tree details h3 { display: inline; }
    .memory-node { display: grid; gap: 0.25rem; }
    .memory-graph { position: relative; min-height: 16rem; overflow: auto; max-width: 100%; border: 1px solid var(--line); border-radius: 12px; background: #f8fafc; }
    .memory-graph.vertical { overflow-x: hidden; }
    .memory-gnode { position: absolute; width: min(10.5rem, calc(50% - 1.2rem)); }
    .memory-graph.vertical .memory-gnode { width: calc(100% - 24px); }
    .memory-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .memory-inspect { display: grid; gap: 0.45rem; }
    details.roster { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 0.55rem 0.8rem 0.8rem; }
    details.roster > summary { font-weight: 650; }
    details.roster .stack { margin-top: 0.65rem; }
    .inspector {
      position: fixed;
      z-index: 12;
      top: 52px;
      right: 0;
      width: min(24rem, 100vw);
      height: calc(100dvh - 52px);
      overflow: auto;
      background: var(--card);
      border-left: 1px solid var(--line);
      padding: 0.85rem;
    }
    .desktop-more, .collapse-btn { display: none; }
    select { margin: 0.25rem 0 0.4rem; }
    @media (min-width: 768px) {
      .topbar, .drawer, .drawer-scrim { display: none !important; }
      body { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); }
      body[data-tab="chat"] { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); height: 100dvh; }
      body.sidebar-collapsed { grid-template-columns: 0 minmax(0, 1fr); }
      body.sidebar-collapsed .sidebar { display: none; }
      .sidebar { display: block; height: 100dvh; overflow: auto; position: sticky; top: 0; }
      .sidebar-title { display: block; }
      .desktop-more, .collapse-btn { display: inline-flex; align-items: center; justify-content: center; }
      .overflow { top: 0.75rem; right: 1rem; }
      body[data-inspect="open"] { grid-template-columns: var(--sidebar) minmax(0, 1fr) 320px; }
      body[data-inspect="open"] .inspector { position: sticky; top: 0; display: block; height: 100dvh; }
      .stage { padding: 1rem 1.1rem; }
      body[data-tab="chat"] .stage { padding: 0.7rem 1rem 0.8rem; }
    }
    @media (max-width: 767px) {
      .gnode { width: 13.25rem; }
      nav.views { margin-top: 0.7rem; }
    }
    @media (max-width: 639px) {
      .graph-stage { min-width: 0; width: 100%; }
      .gnode { width: calc(100% - 1.5rem); }
      #graph-zoom-in, #graph-zoom-out, #graph-fit { display: none; }
    }
  `;
}
