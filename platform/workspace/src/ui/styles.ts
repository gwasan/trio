export function workspaceStyles(): string {
  return `
    :root {
      color-scheme: light;
      --ink: #1c1917;
      --muted: #78716c;
      --line: #e7e5e4;
      --bg: #f6f5f2;
      --card: #fff;
      --accent: #1d4ed8;
      --ok: #047857;
      --warn: #b45309;
      --bad: #b91c1c;
      --tap: 44px;
    }
    * { box-sizing: border-box; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; color: var(--ink); background: var(--bg); }
    .chrome { position: sticky; top: 0; z-index: 5; }
    header { background: #111827; color: #f9fafb; padding: 0.7rem 0.85rem; }
    header h1 { margin: 0; font-size: 1.05rem; }
    header p { margin: 0.15rem 0 0; color: #d1d5db; font-size: 0.82rem; }
    .team-switch { margin-top: 0.45rem; }
    .team-switch select { min-height: var(--tap); width: 100%; max-width: 16rem; font: inherit; border-radius: 0.7rem; border: 1px solid #374151; background: #1f2937; color: #f9fafb; padding: 0.4rem 0.6rem; }
    nav.tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.3rem; padding: 0.5rem 0.6rem; background: #fff; border-bottom: 1px solid var(--line); }
    nav.tabs button { min-height: var(--tap); border: 1px solid var(--line); background: #fff; border-radius: 999px; padding: 0.4rem 0.35rem; font: inherit; font-size: 0.82rem; }
    nav.tabs button[aria-selected="true"] { background: #111827; color: #fff; border-color: #111827; }
    main { padding: 0.75rem; max-width: 72rem; margin: 0 auto; overflow-x: hidden; }
    .panel { display: none; }
    .panel.active { display: block; }
    .switcher { display: flex; gap: 0.4rem; overflow-x: auto; margin-bottom: 0.5rem; max-width: 100%; padding-bottom: 0.15rem; }
    .switcher button, .ghost, button.send, .chip, .pager button, .toolbar button, .memory-toolbar button, .graph-toolbar button { min-height: var(--tap); }
    .switcher button { border: 1px solid var(--line); background: #fff; border-radius: 0.7rem; padding: 0.4rem 0.7rem; font: inherit; white-space: nowrap; }
    .switcher button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
    body[data-tab="chat"] { height: 100dvh; overflow: hidden; display: flex; flex-direction: column; }
    body[data-tab="chat"] .chrome { flex: 0 0 auto; }
    body[data-tab="chat"] main { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; padding-bottom: 0.4rem; }
    body[data-tab="chat"] .live-product { flex: 0 0 auto; max-height: 9rem; margin-top: 0.35rem; }
    #chat.panel.active { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    #chat-log, .stack { display: grid; gap: 0.65rem; }
    #chat-log { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding-bottom: 0.5rem; }
    .bubble { background: var(--card); border: 1px solid var(--line); border-radius: 1rem; padding: 0.7rem 0.85rem; max-width: min(42rem, 100%); overflow-wrap: anywhere; }
    .bubble.user { background: #eff6ff; margin-left: auto; }
    .bubble.assistant, .bubble.system { margin-right: auto; }
    .bubble .who { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.25rem; display: flex; justify-content: space-between; gap: 0.5rem; }
    .bubble p { margin: 0.25rem 0; }
    .bubble code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; background: #f5f5f4; padding: 0.05rem 0.3rem; border-radius: 0.3rem; }
    .bubble ul { margin: 0.3rem 0 0.3rem 1.1rem; padding: 0; }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 0.9rem; padding: 0.8rem; max-width: 100%; overflow-wrap: anywhere; }
    .card a { color: var(--accent); }
    .card h3 { margin: 0 0 0.4rem; font-size: 0.95rem; }
    .option { display: block; width: 100%; text-align: left; margin: 0.4rem 0; padding: 0.7rem; min-height: var(--tap); border-radius: 0.75rem; border: 1px solid var(--line); background: #fff; font: inherit; }
    .option.primary { border-color: var(--accent); box-shadow: 0 0 0 2px #dbeafe; }
    .rank { display: inline-block; min-width: 1.4rem; font-weight: 700; color: var(--accent); }
    .pill { display: inline-block; background: #ecfdf5; color: var(--ok); border-radius: 999px; padding: 0.15rem 0.55rem; font-size: 0.78rem; }
    .pill.warn { background: #fffbeb; color: var(--warn); }
    .pill.bad { background: #fef2f2; color: var(--bad); }
    .pill.neutral { background: #f5f5f4; color: var(--muted); }
    form.composer { position: sticky; bottom: 0; flex: 0 0 auto; display: grid; gap: 0.45rem; margin-top: 0.4rem; padding: 0.55rem 0 0.15rem; background: var(--bg); }
    textarea, input[type="text"], input[type="search"], select { width: 100%; min-height: var(--tap); font: inherit; padding: 0.6rem; border-radius: 0.7rem; border: 1px solid var(--line); }
    input[type="checkbox"] { width: var(--tap); height: var(--tap); min-width: var(--tap); min-height: var(--tap); margin: 0; accent-color: var(--accent); }
    textarea { min-height: 3.4rem; }
    button.send, .ghost { font: inherit; border-radius: 0.7rem; padding: 0.55rem 0.8rem; border: 1px solid var(--line); background: #111827; color: #fff; }
    .ghost { background: #fff; color: var(--ink); }
    .meter { height: 0.55rem; background: #e5e7eb; border-radius: 999px; overflow: hidden; }
    .meter > span { display: block; height: 100%; background: var(--accent); }
    .live-product { margin-top: 1rem; background: #fff; border: 1px solid var(--line); border-radius: 0.9rem; padding: 0.8rem; overflow: auto; max-width: 100%; }
    body[data-tab="graph"] .live-product, body[data-tab="tasks"] .live-product, body[data-tab="changes"] .live-product, body[data-tab="bots"] .live-product { display: none; }
    .live-product table { width: 100%; border-collapse: collapse; }
    .live-product th, .live-product td { text-align: left; padding: 0.4rem; border-bottom: 1px solid var(--line); }
    .toolbar, .pager, .memory-toolbar, .memory-filters, .graph-toolbar { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; max-width: 100%; margin-bottom: 0.65rem; }
    .toolbar input, .toolbar select, .memory-filters input, .memory-filters select, .pager select { width: auto; flex: 1 1 8rem; max-width: 100%; }
    .chip { display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 999px; padding: 0.2rem 0.65rem; color: var(--accent); text-decoration: none; background: #fff; }
    .row-actions { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.45rem; }
    .empty { color: var(--muted); padding: 1rem 0.2rem; }
    .graph-canvas { position: relative; min-height: 22rem; overflow: auto; max-width: 100%; border-radius: 1rem; background-color: #f3f4f6; background-image: radial-gradient(#d1d5db 1px, transparent 1px); background-size: 16px 16px; }
    .graph-stage { position: relative; min-width: 56rem; min-height: 22rem; padding-bottom: 2rem; transform-origin: 0 0; }
    .graph-stage.vertical { min-width: 0; width: 100%; }
    .gnode { position: absolute; z-index: 2; width: 14rem; background: #fff; border: 1px solid #e5e7eb; border-radius: 0.9rem; padding: 0.7rem; box-shadow: 0 1px 2px rgb(0 0 0 / 0.04); cursor: pointer; }
    .graph-stage.vertical .gnode { width: calc(100% - 1.5rem); }
    .gnode.changed { outline: 2px solid #93c5fd; }
    .badge { display: inline-block; font-size: 0.7rem; letter-spacing: 0.04em; text-transform: uppercase; color: #6b7280; }
    .gnode h3 { margin: 0.2rem 0; font-size: 0.95rem; }
    .gnode p, .gnode li { margin: 0.15rem 0; font-size: 0.78rem; color: #4b5563; }
    .gnode button { margin-top: 0.4rem; font: inherit; font-size: 0.75rem; min-height: var(--tap); }
    svg.edges { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; pointer-events: none; }
    .edge-label { font-size: 11px; fill: #6b7280; paint-order: stroke; stroke: #f3f4f6; stroke-width: 3px; }
    .graph-inspect { margin-top: 0.7rem; display: grid; gap: 0.4rem; }
    .memory-layer { display: grid; gap: 0.7rem; max-width: 100%; }
    .memory-layer h2 { margin: 0.4rem 0 0; font-size: 1rem; }
    .memory-tree { display: grid; gap: 0.7rem; }
    .memory-tree details > summary, details.roster > summary, details.fold > summary { cursor: pointer; min-height: var(--tap); display: flex; align-items: center; }
    .memory-tree details h3 { display: inline; }
    .memory-node { display: grid; gap: 0.25rem; }
    .memory-node input { width: auto; min-height: var(--tap); }
    .muted { color: var(--muted); font-size: 0.8rem; }
    .memory-graph { position: relative; min-height: 16rem; overflow: auto; max-width: 100%; border: 1px solid var(--line); border-radius: 0.9rem; background: #f8fafc; }
    .memory-graph.vertical { overflow-x: hidden; }
    .memory-gnode { position: absolute; width: min(10.5rem, calc(50% - 1.2rem)); }
    .memory-graph.vertical .memory-gnode { width: calc(100% - 24px); }
    .memory-edges { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .memory-inspect { display: grid; gap: 0.45rem; }
    details.roster { background: var(--card); border: 1px solid var(--line); border-radius: 0.9rem; padding: 0.55rem 0.8rem 0.8rem; }
    details.roster > summary { font-weight: 650; }
    details.roster .stack { margin-top: 0.65rem; }
    @media (max-width: 720px) {
      header { padding: 0.65rem 0.75rem; }
      .gnode { width: 13.25rem; }
      nav.tabs button { font-size: 0.75rem; }
    }
    @media (max-width: 639px) {
      .graph-stage { min-width: 0; width: 100%; }
      .gnode { width: calc(100% - 1.5rem); }
      #graph-zoom-in, #graph-zoom-out, #graph-fit { display: none; }
    }
  `;
}
