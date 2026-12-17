const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { parse } = require("yaml");

const trioRoot = resolve(__dirname, "../..");
const scanRoot = process.env.TRIO_CHECK_ROOT ? resolve(process.env.TRIO_CHECK_ROOT) : process.cwd();

function readYaml(file) {
  return parse(readFileSync(file, "utf8"));
}

function loadProfiles() {
  const dir = join(trioRoot, "config/stacks");
  const map = new Map();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".yaml")) continue;
    const doc = readYaml(join(dir, name));
    map.set(doc.id, doc);
  }
  return map;
}

const profiles = loadProfiles();

function rulesFor(stackId, area) {
  const plain = profiles.get("plain");
  const profile = profiles.get(stackId) ?? plain;
  if (profile.area === "both" || profile.area === area) return profile;
  return plain;
}

function teamStack(team, area) {
  const file = join(scanRoot, "config/teams", team, "team.yaml");
  if (!existsSync(file)) return "plain";
  let id = "plain";
  try {
    const doc = readYaml(file);
    const stack = doc && doc.stack;
    if (typeof stack === "string") id = stack;
    else if (stack && typeof stack === "object" && typeof stack[area] === "string") id = stack[area];
  } catch {
    return "plain";
  }
  const profile = profiles.get(id);
  if (profile === undefined) return "plain";
  if (profile.area === "both" || profile.area === area) return id;
  return "plain";
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function teamNames() {
  const apps = join(scanRoot, "apps");
  if (!existsSync(apps)) return [];
  return readdirSync(apps).filter((name) => {
    try {
      return statSync(join(apps, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

function publicPattern() {
  const parts = [];
  for (const team of teamNames()) {
    for (const area of ["api", "web"]) {
      if (!existsSync(join(scanRoot, "apps", team, area))) continue;
      const profile = rulesFor(teamStack(team, area), area);
      const entries = profile.public_entries ?? { files: ["src/public.ts"], directories: [] };
      const base = `apps/${team}/${area}`;
      for (const file of entries.files ?? []) parts.push(`^${escapeRegExp(`${base}/${file}`)}$`);
      for (const dir of entries.directories ?? []) parts.push(`^${escapeRegExp(`${base}/${dir}`)}(?:/|$)`);
    }
  }
  return parts.length === 0 ? "(?!)" : parts.join("|");
}

function buildOutputExclude() {
  const parts = ["(^|/)fixtures(/|$)"];
  for (const team of teams) {
    for (const area of ["api", "web"]) {
      if (!existsSync(join(scanRoot, "apps", team, area))) continue;
      const outputs = rulesFor(teamStack(team, area), area).build_output;
      if (!Array.isArray(outputs)) continue;
      for (const output of outputs) {
        if (typeof output !== "string" || output === "") continue;
        parts.push(`^${escapeRegExp(`apps/${team}/${area}/${output}`)}(?:/|$)`);
      }
    }
  }
  return parts.join("|");
}

const teams = teamNames();
const publicEntry = publicPattern();
const buildOutput = buildOutputExclude();
const fix = "Fix: import the other team only through src/public.ts. That is the only public file its stack profile lists.";

const forbidden = teams.map((team) => ({
  name: "no-cross-team-internal",
  comment: fix,
  severity: "error",
  from: { path: `^apps/${team}/` },
  to: {
    path: `^apps/(?!${team}/)`,
    pathNot: publicEntry,
  },
}));

forbidden.push({
  name: "no-cross-team-internal",
  comment: fix,
  severity: "error",
  from: { path: "^platform/" },
  to: {
    path: "^apps/",
    pathNot: publicEntry,
  },
});

forbidden.push({
  name: "no-platform-import-from-spikes",
  comment: "Fix: platform code must not import from spikes/.",
  severity: "error",
  from: { path: "^platform/" },
  to: { path: "(^|/)spikes/" },
});

const createRequireFix =
  "Fix: do not use createRequire. Importing node:module lets a file load another team's internal module and skip the public entry point.";

forbidden.push({
  name: "no-create-require",
  comment: createRequireFix,
  severity: "error",
  from: { path: "^(apps|platform)/" },
  to: {
    path: "^module$",
    dependencyTypes: ["core"],
  },
});

module.exports = {
  forbidden,
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: buildOutput },
    tsPreCompilationDeps: true,
  },
};
