function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderPage(
  team: string,
  main: string,
  teams: readonly string[],
  reply = "",
  chat = true,
  graphical = false,
): string {
  if (graphical) return renderGraphicalPage(team, main, teams);
  const links = teams
    .map((name) => `<li><a href="/team/${escapeHtml(name)}">${escapeHtml(name)}</a></li>`)
    .join("");
  const panel = chat && teams.includes(team)
    ? `<p>Message the chief of staff for ${escapeHtml(team)}.</p>
    ${reply === "" ? "" : `<p id="reply">${escapeHtml(reply)}</p>`}
    <form method="post" action="/team/${escapeHtml(team)}/chat">
      <label for="message">Message</label>
      <textarea id="message" name="message"></textarea>
      <button type="submit">Send</button>
    </form>`
    : `<p>Pick a team to message its chief of staff.</p>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(team)}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0; color: #1c1917; background: #f6f5f2; }
    header, main, aside { padding: 1rem 1rem; max-width: 100%; }
    header { background: #111827; color: #f9fafb; }
    header a { color: #dbeafe; }
    nav ul { display: flex; flex-wrap: wrap; gap: 0.75rem; padding: 0; list-style: none; }
    table { border-collapse: collapse; width: 100%; background: white; }
    th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid #e7e5e4; }
    aside { border-top: 1px solid #e7e5e4; background: white; }
    textarea, input, button { font: inherit; min-height: 44px; }
    textarea { width: 100%; min-height: 4rem; }
  </style>
</head>
<body>
  <header>
    <p>trio</p>
    <nav aria-label="Teams"><ul>${links}</ul></nav>
  </header>
  <main>${main}</main>
  <aside id="chat" aria-label="Chat with the chief of staff">
    <h2>Chief of staff</h2>
    ${panel}
  </aside>
</body>
</html>`;
}

function renderGraphicalPage(team: string, main: string, teams: readonly string[]): string {
  const links = teams
    .map((name) => `<li><a href="/team/${escapeHtml(name)}">${escapeHtml(name)}</a></li>`)
    .join("");
  const action = `/team/${escapeHtml(team)}/chat`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(team)}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { max-width: 100%; overflow-x: hidden; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0; color: #1c1917; background: #f6f5f2; }
    header, main, aside { padding: 1rem 1rem; max-width: 100%; }
    header { background: #111827; color: #f9fafb; }
    header a { color: #dbeafe; }
    nav ul { display: flex; flex-wrap: wrap; gap: 0.75rem; padding: 0; list-style: none; }
    table { border-collapse: collapse; width: 100%; background: white; }
    th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid #e7e5e4; }
    aside { border-top: 1px solid #e7e5e4; background: white; }
    textarea, input, button { font: inherit; min-height: 44px; }
    textarea { width: 100%; min-height: 4rem; }
    button { font: inherit; }
    .graphical-answer button { background: none; border: 0; padding: 0; color: inherit; text-decoration: underline; cursor: pointer; }
    .graphical-answer svg { max-width: 100%; height: auto; }
    .graphical-answer canvas { max-width: 36rem; }
    section[data-answer] { margin-top: 1rem; }
  </style>
</head>
<body>
  <header>
    <p>trio</p>
    <nav aria-label="Teams"><ul>${links}</ul></nav>
  </header>
  <main>${main}</main>
  <aside id="chat" aria-label="Chat with the chief of staff">
    <h2>Chief of staff</h2>
    <p>Ask for a list, a grouping, a chart, or a state diagram.</p>
    <form id="graphical-form" data-team="${escapeHtml(team)}" data-action="${action}">
      <label for="message">Message</label>
      <textarea id="message" name="message"></textarea>
      <button type="submit" disabled>Send</button>
    </form>
    <div id="graphical-log"></div>
  </aside>
  <script type="module" src="/graphical/chat.js"></script>
</body>
</html>`;
}

export function renderIndex(teams: readonly string[], webApps: ReadonlySet<string> = new Set()): string {
  const links = teams
    .map((name) => {
      const app = webApps.has(name) ? ` <a href="/${escapeHtml(name)}">Open app</a>` : "";
      return `<li><a href="/team/${escapeHtml(name)}">${escapeHtml(name)}</a>${app}</li>`;
    })
    .join("");
  return renderPage("trio", `<h1>Teams</h1><ul>${links}</ul>`, teams, "", false);
}

export function renderPassword(team: string, teams: readonly string[], missing: readonly string[] = []): string {
  const action = `/team/${escapeHtml(team)}`;
  const settings = missing.map((name) => `<p>Set ${escapeHtml(name)}.</p>`).join("");
  return renderPage(
    team,
    `<h1>Password</h1>${settings}<form method="post" action="${action}"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password"><button type="submit">Open</button></form>`,
    teams,
    "",
    false,
  );
}
