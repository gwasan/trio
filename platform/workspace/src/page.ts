import { workspaceStyles } from "./ui/styles.ts";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function activeScreen(html: string | undefined): string {
  if (html === undefined) return "";
  const trimmed = html.trim();
  if (trimmed === "" || trimmed.includes("No screen in this step.")) return "";
  return trimmed;
}

function viewButtons(selected: string): string {
  const views = [
    ["chat", "Chat"],
    ["tasks", "Tasks"],
    ["changes", "Changes"],
    ["bots", "Memory &amp; Bots"],
  ] as const;
  return views
    .map(([id, label]) => `<button type="button" class="nav-view" data-tab="${id}" aria-selected="${id === selected ? "true" : "false"}">${label}</button>`)
    .join("");
}

export function renderWorkspace(input: {
  readonly team: string;
  readonly teams: readonly string[];
  readonly screenHtml?: string;
  readonly appHref?: string;
  readonly graphical?: boolean;
}): string {
  const team = escapeHtml(input.team);
  const options = input.teams
    .map((name) => `<option value="${escapeHtml(name)}"${name === input.team ? " selected" : ""}>${escapeHtml(name)}</option>`)
    .join("");
  const app = input.appHref === undefined ? "" : `<a class="chip" href="${escapeHtml(input.appHref)}">Open app</a>`;
  const screen = activeScreen(input.screenHtml);
  const screenBlock = screen === ""
    ? ""
    : `<template id="live-screen">${screen}</template>
      <button type="button" class="ghost screen-open" id="open-screen">Screen preview</button>`;
  const graphical = input.graphical === true;
  const graphicalScript = graphical ? `<script type="module" src="/graphical/chat.js"></script>` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${team} workspace</title>
  <style>${workspaceStyles()}</style>
</head>
<body data-tab="chat"${graphical ? ` data-graphical="1"` : ""}>
  <header class="topbar">
    <button type="button" class="icon-btn" id="open-drawer" aria-label="Open menu" aria-controls="drawer" aria-expanded="false">☰</button>
    <h1 class="team-title">${team} workspace</h1>
    <button type="button" class="icon-btn" id="open-overflow" aria-label="Chat actions" aria-controls="chat-overflow" aria-expanded="false">⋯</button>
  </header>
  <aside class="sidebar" id="sidebar">
    <div class="sidebar-brand">
      <p class="brand">trio</p>
      <button type="button" class="icon-btn collapse-btn" id="collapse-sidebar" aria-label="Collapse sidebar">⟨</button>
    </div>
    <h1 class="team-title sidebar-title">${team} workspace</h1>
    <label class="muted" for="team-switch">Team</label>
    <select id="team-switch" aria-label="Switch team">${options}</select>
    ${app}
    <nav class="views" aria-label="Workspace">${viewButtons("chat")}</nav>
    ${screenBlock}
  </aside>
  <div class="drawer-scrim" id="drawer-scrim" hidden></div>
  <aside class="drawer" id="drawer" hidden>
    <div class="drawer-head">
      <p class="brand">trio</p>
      <button type="button" class="icon-btn" id="close-drawer" aria-label="Close menu">✕</button>
    </div>
    <label class="muted" for="team-switch-mobile">Team</label>
    <select id="team-switch-mobile" aria-label="Switch team">${options}</select>
    ${app}
    <nav class="views" aria-label="Workspace views">${viewButtons("chat")}</nav>
    ${screen === "" ? "" : `<button type="button" class="ghost screen-open" id="open-screen-mobile">Screen preview</button>`}
  </aside>
  <div class="overflow" id="chat-overflow" hidden>
    <div class="toolbar" id="chat-toolbar"></div>
  </div>
  <main class="stage">
    <aside id="chat" class="panel active" aria-label="Chat with the chief of staff">
      <p class="chat-lede">Message the chief of staff for ${team}.</p>
      <div class="chat-head">
        <div id="bot-switcher" class="switcher" role="toolbar" aria-label="Bots"></div>
        <button type="button" class="icon-btn desktop-more" id="open-overflow-desktop" aria-label="Chat actions" aria-controls="chat-overflow" aria-expanded="false">⋯</button>
      </div>
      <div id="chat-log"></div>
      <form class="composer" id="chat-form"${graphical ? ` data-team="${team}"` : ""}>
        <label class="sr-only" for="message">Message</label>
        <textarea id="message" name="message" rows="1" placeholder="Message ${team}…"></textarea>
        <button class="send" type="submit" aria-label="Send"${graphical ? " disabled" : ""}>Send</button>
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
    </section>
    <section id="panel-bots" class="panel">
      <div id="bots-panel" class="stack"></div>
    </section>
  </main>
  <aside class="inspector" id="inspector" hidden>
    <div class="inspector-head">
      <h2 id="inspector-title">Inspect</h2>
      <button type="button" class="icon-btn" id="close-inspector" aria-label="Close inspector">✕</button>
    </div>
    <div id="inspector-body"></div>
    <div class="card graph-inspect" id="graph-inspect" hidden></div>
    <div class="live-product" id="live-product" hidden></div>
  </aside>
  <script type="module" src="/team/${team}/workspace.js"></script>
  ${graphicalScript}
</body>
</html>`;
}
