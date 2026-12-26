function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function portalStyles(): string {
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
      --paper: #f6f4ef;
      --card: #ffffff;
      --line: #e4e1d8;
      --ink: #111827;
      --ink-2: #1e2925;
      --muted: #57606a;
      --navy: #0b1f3f;
      --teal: #0f766e;
      --tap: 44px;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { max-width: 100%; overflow-x: clip; }
    * { scrollbar-width: thin; scrollbar-color: #cfcabe transparent; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: Inter, system-ui, -apple-system, sans-serif;
      font-size: 16px;
      line-height: 1.5;
      color: var(--ink);
      background: var(--paper);
    }
    a { color: var(--navy); }
    button, input, select, textarea { font: inherit; }
    :focus-visible { outline: 2px solid var(--teal); outline-offset: 2px; }
    .skip { position: absolute; left: 0.75rem; top: -3rem; background: var(--card); color: var(--navy); padding: 0.5rem 0.75rem; }
    .skip:focus { top: 0.75rem; }
    .shell { min-height: 100dvh; display: grid; place-items: center; padding: 1.5rem 1rem; }
    .brand { margin: 0 0 1rem; font-size: 0.95rem; font-weight: 650; letter-spacing: -0.02em; color: var(--ink-2); }
    .card {
      width: min(400px, 100%);
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 1.35rem 1.25rem 1.25rem;
    }
    h1 { margin: 0 0 0.35rem; font-size: 1.35rem; letter-spacing: -0.03em; line-height: 1.2; }
    .lede { margin: 0 0 1rem; color: var(--muted); font-size: 0.95rem; }
    label { display: block; margin: 0 0 0.4rem; font-weight: 600; font-size: 0.92rem; }
    input[type="password"], select, textarea {
      display: block;
      width: 100%;
      min-height: var(--tap);
      padding: 0.65rem 0.8rem;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      color: var(--ink);
    }
    textarea { min-height: 5.5rem; resize: vertical; }
    .primary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: var(--tap);
      margin-top: 0.85rem;
      border: 0;
      border-radius: 8px;
      background: var(--navy);
      color: #fff;
      font-weight: 650;
      cursor: pointer;
    }
    .teams { display: flex; flex-wrap: wrap; gap: 0.45rem; margin: 0.85rem 0 0; padding: 0; list-style: none; }
    .teams a, .chip {
      display: inline-flex;
      align-items: center;
      min-height: var(--tap);
      padding: 0.35rem 0.8rem;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: #fff;
      color: var(--navy);
      text-decoration: none;
      font-weight: 600;
      font-size: 0.9rem;
    }
    .teams a[aria-current="page"] { background: var(--navy); color: #fff; border-color: var(--navy); }
    .home-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.55rem; }
    .home-list li {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
      align-items: center;
      justify-content: space-between;
      padding: 0;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: #fff;
    }
    .home-list a { color: var(--navy); font-weight: 650; text-decoration: none; }
    .home-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      flex: 1 1 auto;
      min-height: var(--tap);
      padding: 0.7rem 0.85rem;
    }
    .home-go { color: var(--muted); display: inline-flex; }
    .home-go svg { width: 1.1rem; height: 1.1rem; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .home-list .team-name { text-transform: capitalize; }
    .team-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.7rem;
      height: 1.7rem;
      border-radius: 999px;
      background: var(--navy);
      color: #fff;
      font-size: 0.68rem;
      font-weight: 700;
      flex: 0 0 auto;
    }
    .home-row .team-id { display: inline-flex; align-items: center; gap: 0.55rem; }
    .home-list .chip { margin: 0.45rem 0.7rem 0.45rem 0; }
    .note { margin: 0.75rem 0 0; color: var(--muted); font-size: 0.9rem; }
    .error {
      margin: 0.75rem 0 0.85rem;
      padding: 0.65rem 0.75rem;
      color: #b91c1c;
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 8px;
      font-size: 0.92rem;
    }
    a.primary { text-decoration: none; }
    table { border-collapse: collapse; width: 100%; background: white; }
    th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid var(--line); }
    .graphical-answer button { background: none; border: 0; padding: 0; color: inherit; text-decoration: underline; cursor: pointer; }
    .graphical-answer svg { max-width: 100%; height: auto; }
    .graphical-answer canvas { max-width: 36rem; }
    section[data-answer] { margin-top: 1rem; }
    #graphical-form { display: grid; gap: 0.45rem; }
    #graphical-log { display: grid; gap: 0.7rem; margin-top: 0.85rem; }
    .card:has(.home-list) { width: min(440px, 100%); }
  `;
}

function teamLabel(name: string): string {
  return name.slice(0, 1).toUpperCase() + name.slice(1);
}

function teamPills(team: string, teams: readonly string[]): string {
  return teams
    .map((name) => {
      const current = name === team ? ` aria-current="page"` : "";
      return `<li><a href="/team/${escapeHtml(name)}"${current}>${escapeHtml(teamLabel(name))}</a></li>`;
    })
    .join("");
}

function documentHtml(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>${portalStyles()}</style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  ${body}
</body>
</html>`;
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
  const panel = chat && teams.includes(team)
    ? `<p class="lede">Message the chief of staff for ${escapeHtml(team)}.</p>
    ${reply === "" ? "" : `<p id="reply">${escapeHtml(reply)}</p>`}
    <form method="post" action="/team/${escapeHtml(team)}/chat">
      <label for="message">Message</label>
      <textarea id="message" name="message"></textarea>
      <button class="primary" type="submit">Send</button>
    </form>`
    : `<p class="lede">Pick a team to message its chief of staff.</p>`;
  return documentHtml(
    team,
    `<main id="main" class="shell">
      <div class="card">
        <p class="brand">trio</p>
        ${main}
        <nav aria-label="Teams"><ul class="teams">${teamPills(team, teams)}</ul></nav>
        <aside id="chat" aria-label="Chat with the chief of staff">${panel}</aside>
      </div>
    </main>`,
  );
}

function renderGraphicalPage(team: string, main: string, teams: readonly string[]): string {
  const action = `/team/${escapeHtml(team)}/chat`;
  return documentHtml(
    team,
    `<main id="main" class="shell">
      <div class="card" style="width:min(760px,100%)">
        <p class="brand">trio</p>
        ${main}
        <nav aria-label="Teams"><ul class="teams">${teamPills(team, teams)}</ul></nav>
        <aside id="chat" aria-label="Chat with the chief of staff">
          <h2>Chief of staff</h2>
          <p class="lede">Ask for a list, a grouping, a chart, or a state diagram.</p>
          <form id="graphical-form" data-team="${escapeHtml(team)}" data-action="${action}">
            <label for="message">Message</label>
            <textarea id="message" name="message"></textarea>
            <button class="primary" type="submit" disabled>Send</button>
          </form>
          <div id="graphical-log"></div>
        </aside>
      </div>
    </main>
    <script type="module" src="/graphical/chat.js"></script>`,
  );
}

export function renderIndex(teams: readonly string[], webApps: ReadonlySet<string> = new Set()): string {
  const links = teams
    .map((name) => {
      const app = webApps.has(name) ? ` <a class="chip" href="/${escapeHtml(name)}">Open app</a>` : "";
      const mark = escapeHtml(teamLabel(name).slice(0, 2).toUpperCase());
      return `<li><a class="home-row" href="/team/${escapeHtml(name)}"><span class="team-id"><span class="team-mark" aria-hidden="true">${mark}</span><span class="team-name">${escapeHtml(teamLabel(name))}</span></span><span class="home-go" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M9.5 6l6 6-6 6"></path></svg></span></a>${app}</li>`;
    })
    .join("");
  return documentHtml(
    "trio",
    `<main id="main" class="shell">
      <div class="card">
        <p class="brand">trio</p>
        <h1>Teams</h1>
        <p class="lede">Open a team workspace to message its chief of staff.</p>
        <ul class="home-list">${links}</ul>
      </div>
    </main>`,
  );
}

export function renderNotFound(): string {
  return documentHtml(
    "Not found",
    `<main id="main" class="shell">
      <div class="card">
        <p class="brand">trio</p>
        <h1>Page not found</h1>
        <p class="lede">That workspace is not available. Return to the team list and open a workspace from there.</p>
        <p class="note"><a class="primary" href="/">Back to teams</a></p>
      </div>
    </main>`,
  );
}

export function renderPassword(team: string, teams: readonly string[], missing: readonly string[] = [], error = ""): string {
  const action = `/team/${escapeHtml(team)}`;
  const settings = missing.map((name) => `<p class="note">Set ${escapeHtml(name)}.</p>`).join("");
  const problem = error === "" ? "" : `<p class="error" role="alert">${escapeHtml(error)}</p>`;
  const options = teams
    .map((name) => `<option value="${escapeHtml(name)}"${name === team ? " selected" : ""}>${escapeHtml(teamLabel(name))}</option>`)
    .join("");
  return documentHtml(
    team,
    `<main id="main" class="shell">
      <form class="card" method="post" action="${action}">
        <p class="brand">trio</p>
        <h1>Sign in</h1>
        <p class="lede">Open the ${escapeHtml(teamLabel(team))} workspace.</p>
        ${settings}
        ${problem}
        <label for="team-pick">Team</label>
        <select id="team-pick" aria-label="Team" onchange="if(this.value) location.href='/team/'+this.value">${options}</select>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Team password">
        <button class="primary" type="submit">Open workspace</button>
      </form>
    </main>`,
  );
}
