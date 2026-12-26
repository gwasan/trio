import { workspaceStyles } from "./ui/styles.ts";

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
  const options = input.teams
    .map((name) => `<option value="${escapeHtml(name)}"${name === input.team ? " selected" : ""}>${escapeHtml(name)}</option>`)
    .join("");
  const app = input.appHref === undefined ? "" : `<a class="chip" href="${escapeHtml(input.appHref)}">Open app</a>`;
  const screen = input.screenHtml === undefined || input.screenHtml === "" ? "" : `<section class="live-product" aria-label="Live product">${input.screenHtml}</section>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${team} workspace</title>
  <style>${workspaceStyles()}</style>
</head>
<body data-tab="chat">
  <div class="chrome">
    <header>
      <h1>${team} workspace</h1>
      <p>Message the chief of staff for ${team}.</p>
      <div class="team-switch">
        <label class="muted" for="team-switch">Team</label>
        <select id="team-switch" aria-label="Switch team">${options}</select>
        ${app}
      </div>
    </header>
    <nav class="tabs" aria-label="Workspace">
      <button type="button" data-tab="chat" aria-selected="true">Chat</button>
      <button type="button" data-tab="tasks" aria-selected="false">Tasks</button>
      <button type="button" data-tab="changes" aria-selected="false">Changes</button>
      <button type="button" data-tab="bots" aria-selected="false">Bots &amp; Memory</button>
    </nav>
  </div>
  <main>
    <aside id="chat" class="panel active" aria-label="Chat with the chief of staff">
      <div id="bot-switcher" class="switcher" role="toolbar" aria-label="Bots"></div>
      <div class="toolbar" id="chat-toolbar"></div>
      <div id="chat-log"></div>
      <form class="composer" id="chat-form">
        <label for="message">Message</label>
        <textarea id="message" name="message" placeholder="Describe a feature, a specialist bot, or a handoff"></textarea>
        <button class="send" type="submit">Send</button>
      </form>
    </aside>
    <section id="panel-tasks" class="panel">
      <div class="toolbar" id="task-toolbar"></div>
      <div id="task-list" class="stack"></div>
      <div class="pager" id="task-pager"></div>
    </section>
    <section id="panel-changes" class="panel">
      <div class="toolbar" id="change-toolbar"></div>
      <div id="change-list" class="stack"></div>
      <div class="pager" id="change-pager"></div>
      <div class="graph-toolbar">
        <button type="button" class="ghost" id="show-graph">Flow Graph</button>
        <button type="button" class="ghost" id="expand-all">Expand all</button>
        <button type="button" class="ghost" id="collapse-all">Collapse all</button>
        <button type="button" class="ghost" id="graph-zoom-in">Zoom in</button>
        <button type="button" class="ghost" id="graph-zoom-out">Zoom out</button>
        <button type="button" class="ghost" id="graph-fit">Fit to screen</button>
      </div>
      <div class="graph-canvas" id="graph-canvas" hidden><div class="graph-stage" id="graph-stage"></div></div>
      <div class="card graph-inspect" id="graph-inspect" hidden></div>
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
