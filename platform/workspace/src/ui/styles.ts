export function workspaceStyles(): string {
  return `
    @font-face {
      font-family: Inter;
      font-style: normal;
      font-weight: 100 900;
      font-display: swap;
      src: local("Inter"), local("Inter Variable"), local("Inter Regular");
    }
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
    p { margin: 0; }
    [hidden] { display: none !important; }
    html, body { max-width: 100%; overflow-x: clip; }
    html { scroll-padding-top: 3.75rem; }
    [hidden] { display: none !important; }
    * { scrollbar-width: thin; scrollbar-color: #cfcabe transparent; }
    *::-webkit-scrollbar { width: 8px; height: 8px; }
    *::-webkit-scrollbar-thumb { background: #cfcabe; border-radius: 999px; }
    *::-webkit-scrollbar-track { background: transparent; }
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
    :focus-visible { outline: 2px solid var(--ok); outline-offset: 2px; }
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
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink);
    }
    .icon { width: 1.15rem; height: 1.15rem; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .icon-fill { fill: currentColor; stroke: none; }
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
    .team-name { text-transform: capitalize; }
    .sidebar-title { display: none; text-align: left; margin: 0.7rem 0 0.4rem; }
    .sidebar, .drawer {
      background: var(--card);
      border-right: 1px solid var(--line);
      padding: 1.05rem 1rem 1.25rem;
    }
    .sidebar { display: none; }
    .sidebar-brand, .drawer-head, .inspector-head, .chat-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .chat-head { flex-wrap: nowrap; align-items: flex-start; background: var(--bg); padding: 0.1rem 0 0.5rem; position: relative; z-index: 3; }
    .chat-head .switcher { flex: 1 1 auto; min-width: 0; }
    .chat-head .desktop-more { flex: 0 0 auto; margin-top: 0.05rem; }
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
      width: min(22.5rem, 92vw);
      height: 100dvh;
      overflow: auto;
      padding: 1.15rem 1.1rem 1.4rem;
    }
    .drawer .views { gap: 0.45rem; margin-top: 1.05rem; }
    .drawer .nav-view { min-height: 48px; padding: 0.65rem 0.9rem; }
    .drawer .screen-open { margin-top: 0.9rem; }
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
    .overflow .toolbar {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.4rem;
      margin: 0;
    }
    .overflow .toolbar > button:first-child,
    .overflow .toolbar > button:last-child,
    .overflow .toolbar input { grid-column: 1 / -1; width: 100%; flex: none; }
    .stage { min-width: 0; max-width: 100%; padding: 0.75rem; }
    .panel { display: none; min-width: 0; max-width: 100%; }
    .panel.active { display: block; }
    .chat-lede { margin: 0; color: var(--muted); font-size: 0.82rem; }
    .switcher {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      overflow: visible;
      max-width: 100%;
      min-height: 52px;
      padding: 0.1rem 0;
    }
    .switcher button, .ghost, button.send, .chip, .pager button, .toolbar button, .memory-toolbar button, .graph-toolbar button, .screen-open, .kind-pills button { min-height: var(--tap); }
    .switcher button {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      border: 1px solid var(--line);
      background: #fff;
      border-radius: 999px;
      padding: 0.28rem 0.65rem 0.28rem 0.3rem;
      white-space: nowrap;
    }
    .switcher button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: #f7f8fb; }
    .switcher button:disabled { opacity: 0.78; cursor: default; }
    .switcher-ph { width: 1.7rem; height: 1.7rem; border-radius: 999px; background: #e4e1d8; }
    body[data-tab="chat"] { height: 100dvh; overflow: hidden; display: flex; flex-direction: column; }
    body[data-tab="chat"] .stage { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; padding: 0.45rem 0.7rem 0.55rem; }
    #chat.panel.active { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; width: min(var(--read), 100%); margin: 0 auto; }
    #chat-log, .stack { display: grid; gap: 0.85rem; min-width: 0; max-width: 100%; }
    #chat-log { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0.7rem 0 2.4rem; scroll-padding-top: 0.85rem; scroll-padding-bottom: 2.4rem; }
    #chat-log > *, .stack > *, .md > *, .bubble > * { min-width: 0; max-width: 100%; }
    .bubble { max-width: 100%; min-width: 0; overflow-wrap: anywhere; display: grid; gap: 0.45rem; }
    .pick { display: inline-flex; align-items: center; justify-content: center; gap: 0.35rem; min-height: 1.7rem; margin-left: auto; color: var(--muted); font-size: 0.75rem; font-weight: 650; }
    .pick-label { line-height: 1; }
    .monogram {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.7rem;
      height: 1.7rem;
      border-radius: 999px;
      background: var(--accent);
      color: #fff;
      font-size: 0.68rem;
      font-weight: 700;
      letter-spacing: 0.02em;
      flex: 0 0 auto;
    }
    .who-id { display: inline-flex; align-items: center; gap: 0.45rem; min-width: 0; }
    .who-name { color: var(--ink); font-weight: 650; font-size: 0.86rem; }
    .who-time { color: var(--muted); font-size: 0.75rem; }
    .bubble.user {
      margin-left: auto;
      max-width: min(32rem, 100%);
      background: #eef2f6;
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 0.7rem 0.85rem;
    }
    .bubble.assistant, .bubble.system {
      margin-right: 0;
      width: 100%;
      padding: 0.15rem 0 0.85rem;
      border-bottom: 1px solid var(--line);
    }
    .message-card { display: grid; gap: 0.5rem; padding: 0.8rem 0.9rem; }
    .message-card .md { gap: 0.55rem; }
    .message-card .code-block, .message-card .mermaid-block, .message-card .table-wrap { background: #faf9f6; }
    .bubble .who { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.15rem; display: flex; align-items: center; gap: 0.5rem; }
    .bubble p { margin: 0.25rem 0; }
    .bubble code, .md code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; background: #efece4; padding: 0.05rem 0.3rem; border-radius: 0.3rem; }
    .bubble ul { margin: 0.3rem 0 0.3rem 1.1rem; padding: 0; }
    .md { display: grid; gap: 0.45rem; min-width: 0; max-width: 100%; }
    .code-block, .mermaid-block, .table-wrap {
      display: block;
      width: 100%;
      min-width: 0;
      margin: 0;
      background: #fff;
      border: 1px solid var(--line);
      border-radius: 12px;
      overflow: hidden;
      max-width: 100%;
    }
    .code-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; padding: 0.35rem 0.55rem; border-bottom: 1px solid var(--line); min-width: 0; }
    .code-lang { font-size: 0.75rem; color: var(--muted); font-weight: 650; }
    .copy-code { flex: 0 0 auto; min-height: 36px; min-width: 4.6rem; padding: 0.3rem 0.75rem; }
    .code-block pre, .diagram-fallback { margin: 0; padding: 0.75rem 0.85rem; overflow: auto; max-width: 100%; }
    .code-block code, .diagram-fallback code { background: transparent; padding: 0; }
    .mermaid-block { padding: 0.85rem; background: #fff; overflow: visible; }
    .mermaid-block svg { display: block; width: 100%; max-width: 100%; height: auto; min-width: 0; margin: 0 auto; }
    .table-wrap table { width: 100%; border-collapse: collapse; }
    .table-wrap th, .table-wrap td { text-align: left; padding: 0.5rem 0.7rem; border-bottom: 1px solid var(--line); font-size: 0.9rem; }
    .table-wrap th { color: var(--muted); font-weight: 650; }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 0.55rem; }
    .card-head h3 { margin: 0; }
    .card-head.pick-head { justify-content: flex-start; align-items: flex-start; }
    .card-head.pick-head input { margin-top: 0.15rem; }
    .agent-card .card-head, .skill-card .card-head { justify-content: flex-start; }
    .error-card { border-color: #fecaca; background: #fffafa; align-self: start; height: auto; }
    .error-card .ghost, .empty-card .ghost { width: fit-content; }
    .checklist { list-style: none; margin: 0.45rem 0 0; padding: 0; display: grid; gap: 0.35rem; }
    .check-row { display: flex; align-items: center; justify-content: flex-start; gap: 0.55rem; flex-wrap: wrap; min-width: 0; }
    .check-row::before { content: ""; width: 0.5rem; height: 0.5rem; border-radius: 999px; background: var(--ok); flex: 0 0 auto; }
    .check-row.is-failed::before { background: var(--bad); }
    .check-row.is-running::before { background: var(--warn); }
    .check-row > :first-child { min-width: 0; overflow-wrap: anywhere; flex: 1 1 auto; }
    .check-row .pill { flex: 0 0 auto; }
    .plan-card .checklist { list-style: none; padding: 0; }
    .plan-card .checklist li { display: flex; gap: 0.45rem; align-items: flex-start; }
    .plan-card .checklist li::before { content: ""; width: 0.55rem; height: 0.55rem; margin-top: 0.4rem; border-radius: 999px; background: var(--ok); flex: 0 0 auto; }
    .file-list { display: flex; flex-wrap: wrap; gap: 0.35rem; margin: 0.4rem 0 0; padding: 0; list-style: none; }
    .file-list li { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; background: #efece4; border-radius: 999px; padding: 0.15rem 0.55rem; }
    .inspect-detail { display: grid; gap: 0.45rem; justify-items: start; }
    .inspect-detail .chip, .inspect-detail .row-actions, #inspector-body .chip { justify-self: start; }
    .meter.pulse > span { width: 42% !important; animation: pulse-meter 1.15s ease-in-out infinite; }
    @keyframes pulse-meter { 0%, 100% { opacity: 0.42; } 50% { opacity: 1; } }
    .card {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 0.85rem;
      min-width: 0;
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
      gap: 0.2rem;
      width: 100%;
      text-align: left;
      margin: 0.3rem 0;
      padding: 0.6rem 0.7rem;
      min-height: var(--tap);
      min-width: 0;
      max-width: 100%;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: #fff;
    }
    .option-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; min-width: 0; }
    .option-label { font-weight: 650; overflow-wrap: anywhere; }
    .option-detail { color: var(--muted); font-size: 0.88rem; overflow-wrap: anywhere; }
    .option.primary, .option.recommended {
      border-color: var(--accent);
      box-shadow: inset 3px 0 0 var(--accent);
      background: #f7f8fb;
    }
    .option[aria-pressed="true"], .option.selected { border-color: var(--ok); box-shadow: inset 3px 0 0 var(--ok); }
    .rank { display: inline-block; min-width: 1.4rem; font-weight: 700; color: var(--accent); }
    .badge-rec { display: inline-flex; align-items: center; margin-left: 0.15rem; color: var(--ok); background: #ecfdf5; border-radius: 999px; padding: 0.1rem 0.5rem; font-size: 0.75rem; font-weight: 700; }
    .pill { display: inline-block; width: fit-content; max-width: 100%; justify-self: start; align-self: start; background: #ecfdf5; color: var(--ok); border-radius: 999px; padding: 0.15rem 0.55rem; font-size: 0.78rem; }
    .pill.warn { background: #fffbeb; color: var(--warn); }
    .pill.bad { background: #fef2f2; color: var(--bad); }
    .pill.neutral { background: #f3f1ea; color: var(--muted); }
    form.composer {
      position: relative;
      bottom: 0;
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: end;
      gap: 0.4rem;
      margin-top: 0.75rem;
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
    input[type="checkbox"] {
      -webkit-appearance: none;
      appearance: none;
      width: 1.15rem;
      height: 1.15rem;
      margin: 0;
      border: 1.5px solid #8f887a;
      border-radius: 4px;
      background: #fff;
      display: inline-grid;
      place-content: center;
      flex: 0 0 auto;
      cursor: pointer;
    }
    input[type="checkbox"]::after {
      content: "";
      width: 0.55rem;
      height: 0.32rem;
      border: 2px solid #fff;
      border-top: 0;
      border-right: 0;
      transform: rotate(-45deg) scale(0);
      margin-top: -0.1rem;
    }
    input[type="checkbox"]:checked { background: var(--accent); border-color: var(--accent); }
    input[type="checkbox"]:checked::after { transform: rotate(-45deg) scale(1); }
    .pick input[type="checkbox"] { width: 1.15rem; height: 1.15rem; opacity: 1; border-color: #6b6458; }
    .pick:hover input[type="checkbox"], .pick input[type="checkbox"]:checked, .pick input[type="checkbox"]:focus-visible { opacity: 1; }
    article.card, .memory-node, .gnode { position: relative; }
    article.card > input[type="checkbox"], .memory-node > input[type="checkbox"] {
      width: 1.15rem;
      height: 1.15rem;
      min-width: 1.15rem;
      min-height: 1.15rem;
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
    button.send:disabled, form.composer.is-disabled { cursor: default; }
    button.send:disabled { opacity: 0.38; }
    form.composer.is-disabled { background: #f3f1ea; }
    form.composer.is-disabled textarea { color: var(--muted); }
    .ghost { border-radius: 8px; padding: 0.55rem 0.8rem; border: 1px solid var(--line); background: #fff; color: var(--ink); }
    .solid { display: inline-flex; align-items: center; justify-content: center; min-height: var(--tap); border: 0; border-radius: 8px; padding: 0.55rem 0.95rem; background: var(--accent); color: #fff; font-weight: 650; width: fit-content; }
    .meter { height: 0.42rem; background: #e8e4da; border-radius: 999px; overflow: hidden; }
    .meter > span { display: block; height: 100%; background: var(--ok); }
    .live-product { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 0.8rem; overflow-x: auto; overflow-y: hidden; max-width: 100%; min-width: 0; }
    .live-product table { width: max-content; min-width: 100%; border-collapse: collapse; }
    .live-product th, .live-product td { text-align: left; padding: 0.45rem 0.55rem; border-bottom: 1px solid var(--line); white-space: nowrap; overflow-wrap: normal; font-size: 0.82rem; }
    .live-product h1 { margin: 0 0 0.55rem; font-size: 1.15rem; }
    .product-rows { display: grid; gap: 0.55rem; }
    .product-row { display: grid; gap: 0.28rem; padding: 0.55rem 0; border-bottom: 1px solid var(--line); }
    .product-row:last-child { border-bottom: 0; padding-bottom: 0; }
    .product-field { display: grid; grid-template-columns: minmax(5.5rem, 38%) 1fr; gap: 0.45rem; align-items: baseline; }
    .product-field span:last-child { justify-self: end; font-weight: 650; text-align: right; overflow-wrap: anywhere; }
    #inspector .product-field { grid-template-columns: 5.4rem minmax(0, 1fr); gap: 0.5rem; }
    #inspector .product-field span:last-child { justify-self: stretch; text-align: left; }
    #inspector .live-product h1, #inspector .live-product h2, #inspector .live-product h3 { overflow-wrap: anywhere; }
    #inspector .live-product table { width: 100%; min-width: 0; }
    #inspector .live-product th, #inspector .live-product td { white-space: normal; font-size: 0.75rem; padding: 0.35rem 0.3rem; }
    .screen-open { width: 100%; margin-top: 0.7rem; text-align: left; }
    .toolbar, .pager, .memory-toolbar, .memory-filters, .graph-toolbar { display: flex; gap: 0.45rem; flex-wrap: wrap; align-items: center; max-width: 100%; margin-bottom: 0.65rem; }
    .toolbar input, .toolbar select, .memory-filters input, .memory-filters select { width: auto; flex: 1 1 8rem; max-width: 100%; }
    .pager select { width: 4.75rem; flex: 0 0 auto; min-width: 4.75rem; }
    .pager-range { color: var(--muted); font-size: 0.86rem; }
    .chip { display: inline-flex; align-items: center; border: 1px solid var(--line); border-radius: 999px; padding: 0.2rem 0.65rem; color: var(--accent); text-decoration: none; background: #fff; min-height: 32px; }
    .row-actions { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.45rem; }
    .empty { color: var(--muted); padding: 0.15rem 0; margin: 0; }
    .graph-toolbar, .graph-canvas { scroll-margin-top: 4.5rem; }
    .graph-toolbar { position: sticky; top: 0; z-index: 6; background: var(--bg); padding: 0.2rem 0 0.15rem; }
    .chip.muted-chip { color: var(--muted); background: #f7f5ef; }
    .graph-canvas { position: relative; min-height: 22rem; overflow: auto; max-width: 100%; border-radius: 12px; background-color: #f3f1ea; background-image: radial-gradient(#d9d4c8 1px, transparent 1px); background-size: 16px 16px; }
    .graph-stage { position: relative; min-width: 0; min-height: 22rem; padding: 0.4rem 0 2rem; transform-origin: 0 0; }
    .graph-stage.vertical { min-width: 0; width: 100%; }
    .gnode { position: absolute; z-index: 2; width: 14rem; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 0.7rem; cursor: pointer; overflow-wrap: anywhere; }
    .graph-stage.compact .gnode { padding: 0.5rem 0.55rem; }
    .graph-stage.compact .gnode h3 { font-size: 0.82rem; }
    .graph-stage.compact .gnode p { font-size: 0.72rem; }
    .graph-stage.vertical .gnode { width: calc(100% - 3.4rem); }
    .gnode.changed { outline: 2px solid #99d5cf; }
    .badge { display: inline-block; font-size: 0.7rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
    .gnode h3 { margin: 0.2rem 0; font-size: 0.95rem; overflow-wrap: anywhere; }
    .gnode p, .gnode li { margin: 0.15rem 0; font-size: 0.78rem; color: #4b5563; overflow-wrap: break-word; }
    .gnode .route-line { white-space: nowrap; overflow-wrap: normal; }
    .gnode button { margin-top: 0.4rem; font-size: 0.75rem; min-height: var(--tap); }
    .gnode-toggle { width: 100%; min-height: 36px; padding: 0.35rem 0.45rem; color: var(--ink); background: #fff; border-color: #cfcabe; white-space: nowrap; font-size: 0.75rem; font-weight: 650; }
    .gnode h3 { overflow-wrap: anywhere; }
    svg.edges { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; pointer-events: none; }
    .edge-label { font-size: 11px; fill: #374151; paint-order: stroke; stroke: #f3f1ea; stroke-width: 4px; }
    .graph-inspect { margin-top: 0; display: grid; gap: 0.45rem; }
    .graph-inspect .row-actions { margin-top: 0.35rem; }
    .graph-inspect .ghost { width: auto; }
    #inspector-body:empty { display: none; }
    .memory-layer { display: grid; gap: 0.7rem; max-width: 100%; }
    .memory-layer h2 { margin: 0.4rem 0 0; font-size: 1rem; }
    .memory-tree { display: grid; gap: 0.7rem; }
    .memory-tree details > summary, details.roster > summary, details.fold > summary { cursor: pointer; min-height: var(--tap); display: flex; align-items: center; }
    .memory-tree details h3 { display: inline; }
    .memory-node { display: grid; gap: 0.28rem; }
    .memory-node p, .activity-row p, .card p, .inspect-detail p, .memory-inspect p, .graph-inspect p { margin: 0; }
    .memory-tree details.card { padding: 0.75rem 0.8rem 0.85rem; }
    .memory-tree .memory-node { margin-top: 0.55rem; }
    .kind-pills { display: flex; gap: 0.4rem; flex-wrap: wrap; max-width: 100%; }
    .kind-pills button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: #f7f8fb; }
    .memory-graph { position: relative; min-height: 16rem; overflow: auto; max-width: 100%; border: 1px solid var(--line); border-radius: 12px; background: #fff; padding: 1.05rem 0.7rem 0.85rem; scroll-margin-top: 4.5rem; }
    .memory-layer, details.roster { scroll-margin-top: 4.5rem; }
    .memory-group-label { font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; fill: #57606a; }
    .memory-svg { display: block; overflow: visible; }
    .memory-gnode { cursor: pointer; }
    .memory-kind { font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .memory-title { font-size: 12px; fill: #0b1f3f; font-weight: 650; }
    .memory-inspect { display: grid; gap: 0.55rem; }
    .connect-list { margin: 0; padding: 0 0 0 1.05rem; display: grid; gap: 0.2rem; color: var(--muted); font-size: 0.8rem; }
    body[data-overflow="open"] .chat-lede { visibility: hidden; }
    details.fold > summary { color: var(--muted); font-weight: 600; font-size: 0.86rem; }
    .section-label { margin: 0.35rem 0 0; color: var(--muted); font-size: 0.72rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .skill-chips, .tool-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; margin: 0.35rem 0 0; padding: 0; list-style: none; }
    .skill-chips li, .tool-chips li { background: #f3f1ea; color: var(--ink-2); border-radius: 999px; padding: 0.15rem 0.55rem; font-size: 0.78rem; font-weight: 600; }
    .connector-card, .skill-card, .activity-card, .agent-card { display: grid; gap: 0.35rem; }
    .agent-card .ghost { width: fit-content; }
    .connector-card .chip { width: fit-content; }
    .activity-row { display: grid; gap: 0.35rem; padding: 0.7rem 0; border-bottom: 1px solid var(--line); }
    .activity-row > p:first-child { font-weight: 650; }
    .activity-row:last-child { border-bottom: 0; padding-bottom: 0; }
    .activity-row .chip { width: max-content; max-width: 100%; justify-self: start; }
    .custom-answer { display: grid; gap: 0.4rem; margin-top: 0.45rem; }
    .custom-answer input { width: 100%; }
    .roster-block { display: grid; gap: 0.55rem; }
    .roster-block h2 { margin: 0.2rem 0 0; font-size: 0.95rem; }
    .roster-block h2 { scroll-margin-top: 4.5rem; }
    details.roster { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 0.55rem 0.8rem 0.8rem; }
    details.roster > summary { font-weight: 650; list-style: none; }
    details.roster > summary::-webkit-details-marker { display: none; }
    details.roster > summary::after { content: ""; width: 0.45rem; height: 0.45rem; margin-left: auto; border-right: 1.6px solid var(--muted); border-bottom: 1.6px solid var(--muted); transform: rotate(45deg); }
    details.roster[open] > summary::after { transform: rotate(225deg); margin-top: 0.2rem; }
    details.roster .stack { margin-top: 0.65rem; }
    .inspector-scrim {
      position: fixed;
      inset: 0;
      background: rgb(17 24 39 / 0.28);
      z-index: 11;
    }
    .inspector {
      position: fixed;
      z-index: 12;
      top: 52px;
      right: 0;
      width: 100vw;
      max-width: 100vw;
      height: calc(100dvh - 52px);
      overflow: auto;
      background: var(--card);
      border-left: 1px solid var(--line);
      padding: 1.1rem 1.05rem 1.3rem;
    }
    body[data-drawer="open"] .composer,
    body[data-inspect="open"] .composer { visibility: hidden; }
    body:not([data-tab="chat"]) #open-overflow,
    body:not([data-tab="chat"]) #open-overflow-desktop { visibility: hidden; pointer-events: none; }
    .ghost.is-idle { opacity: 0.62; color: var(--muted); cursor: default; }
    .empty-card, .loading-card, .error-card { display: grid; gap: 0.45rem; padding: 1.1rem 1rem; align-self: start; width: 100%; height: auto; }
    .empty-card h3, .loading-card h3, .error-card h3 { margin: 0; font-size: 0.98rem; }
    #chat-log > .empty-card, #chat-log > .loading-card, #chat-log > .error-card { min-height: 0; flex: 0 0 auto; }
    .skill-label { margin: 0.15rem 0 0; color: var(--muted); font-size: 0.72rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
    .skill-body { color: var(--ink); line-height: 1.45; }
    .inspector-head h2 { margin: 0; font-size: 1.05rem; overflow-wrap: anywhere; }
    #inspector-body { display: grid; gap: 0.75rem; align-content: start; }
    .memory-inspect, .graph-inspect, .inspect-detail { display: grid; gap: 0.55rem; }
    .graph-inspect .row-actions { margin-top: 0.55rem; }
    .desktop-more, .collapse-btn, .expand-sidebar { display: none; }
    select { margin: 0.25rem 0 0.4rem; }
    @media (min-width: 768px) {
      .topbar, .drawer, .drawer-scrim { display: none !important; }
      body { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); }
      body[data-tab="chat"] { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); height: 100dvh; }
      body.sidebar-collapsed { grid-template-columns: 68px minmax(0, 1fr); }
      body.sidebar-collapsed[data-inspect="open"] { grid-template-columns: 68px minmax(0, 1fr) 380px; }
      body.sidebar-collapsed .sidebar { display: flex; flex-direction: column; align-items: center; padding: 0.7rem 0.35rem; }
      body.sidebar-collapsed .sidebar-title,
      body.sidebar-collapsed .sidebar label,
      body.sidebar-collapsed .sidebar select,
      body.sidebar-collapsed .sidebar .chip,
      body.sidebar-collapsed .sidebar .brand,
      body.sidebar-collapsed .collapse-btn { display: none; }
      body.sidebar-collapsed .nav-view { width: 100%; padding: 0.45rem 0.15rem; text-align: center; font-size: 0; line-height: 1.15; }
      body.sidebar-collapsed .nav-view::after { content: attr(data-short); font-size: 0.68rem; font-weight: 650; }
      body.sidebar-collapsed .sidebar .screen-open { width: 100%; margin-top: 0.45rem; padding: 0.45rem 0.15rem; text-align: center; font-size: 0; }
      body.sidebar-collapsed .sidebar .screen-open::after { content: attr(data-short); font-size: 0.68rem; font-weight: 650; }
      body[data-inspect="open"] .switcher { flex-wrap: wrap; }
      body[data-inspect="open"] .switcher button { padding: 0.28rem 0.5rem 0.28rem 0.28rem; }
      body.sidebar-collapsed .expand-sidebar { display: inline-flex; align-items: center; justify-content: center; }
      body.sidebar-collapsed .sidebar-brand { justify-content: center; width: 100%; }
      body.sidebar-collapsed .stage { padding-left: 1rem; padding-top: 0.85rem; }
      .sidebar { display: block; height: 100dvh; overflow: auto; position: sticky; top: 0; }
      .sidebar-title { display: block; }
      .desktop-more, .collapse-btn { display: inline-flex; align-items: center; justify-content: center; }
      .overflow { top: 0.75rem; right: 1rem; }
      body[data-inspect="open"] { grid-template-columns: var(--sidebar) minmax(0, 1fr) 380px; }
      body[data-inspect="open"] .inspector { position: sticky; top: 0; display: block; width: 100%; max-width: 380px; height: 100dvh; padding: 1.2rem 1.15rem 1.4rem; }
      body[data-inspect="open"] .inspector-scrim { display: none !important; }
      body[data-inspect="open"] .composer { visibility: visible; }
      .stage { padding: 1rem 1.1rem; }
      body[data-tab="chat"] .stage { padding: 0.7rem 1rem 0.8rem; }
      .memory-graph { max-height: calc(100dvh - 6rem); }
    }
    @media (max-width: 767px) {
      .gnode { width: 13.25rem; }
      nav.views { margin-top: 0.7rem; }
      .switcher { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.35rem; }
      .switcher button { width: 100%; min-height: 52px; white-space: normal; flex-direction: column; justify-content: center; text-align: center; border-radius: 12px; padding: 0.35rem 0.2rem; gap: 0.2rem; }
      .switcher-label { font-size: 0.72rem; line-height: 1.15; font-weight: 650; }
      .graph-toolbar { top: 52px; }
      .toolbar, .memory-filters {
        display: grid;
        grid-template-columns: 1fr 1fr;
        align-items: stretch;
      }
      .toolbar input, .toolbar select, .memory-filters input, .memory-filters select { width: 100%; flex: none; }
      .toolbar button, .memory-filters button { white-space: nowrap; }
      .toolbar input[type="search"], .memory-filters input[aria-label="Search memory"] { grid-column: 1 / -1; }
      .kind-pills { gap: 0.35rem; }
      .memory-graph { padding-top: 1.2rem; }
      .memory-graph { max-height: calc(100dvh - 12rem); }
      .overflow {
        left: 0.5rem;
        right: 0.5rem;
        width: auto;
        top: 56px;
      }
      #chat-log { padding-bottom: 5.5rem; scroll-padding-bottom: 5.5rem; }
      .inspector {
        top: auto;
        bottom: 0;
        left: 0;
        right: 0;
        width: 100%;
        max-width: 100%;
        height: auto;
        max-height: min(86dvh, calc(100dvh - 52px));
        border-left: 0;
        border-radius: 16px 16px 0 0;
        box-shadow: 0 -12px 32px rgb(17 24 39 / 0.12);
        padding: 1.15rem 1.1rem 1.4rem;
      }
      .live-product table { width: 100%; min-width: 0; }
      .live-product th, .live-product td { white-space: normal; }
    }
    @media (max-width: 639px) {
      .graph-stage { min-width: 0; width: 100%; }
      .gnode { width: calc(100% - 3.1rem); }
      .graph-toolbar { flex-wrap: wrap; }
    }
  `;
}
