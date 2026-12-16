const { existsSync, readdirSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");

function teamNames(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => {
    try {
      return statSync(join(dir, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

const scanRoot = process.env.TRIO_CHECK_ROOT ? resolve(process.env.TRIO_CHECK_ROOT) : process.cwd();
const teams = [...new Set([...teamNames(join(scanRoot, "apis")), ...teamNames(join(scanRoot, "screens"))])];

const publicEntry = "^(apis|screens)/[^/]+/src/index\\.ts$";
const fix =
  "Fix: import the other team only through its public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).";

const forbidden = teams.map((team) => ({
  name: "no-cross-team-internal",
  comment: fix,
  severity: "error",
  from: { path: `^(apis|screens)/${team}/` },
  to: {
    path: `^(apis|screens)/(?!${team}/)`,
    pathNot: publicEntry,
  },
}));

forbidden.push({
  name: "no-cross-team-internal",
  comment: fix,
  severity: "error",
  from: { path: "^platform/" },
  to: {
    path: "^(apis|screens)/",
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
  "Fix: do not use createRequire. Importing node:module lets a file load another team's internal module and skip the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).";

forbidden.push({
  name: "no-create-require",
  comment: createRequireFix,
  severity: "error",
  from: { path: "^(apis|screens|platform)/" },
  to: {
    path: "^module$",
    dependencyTypes: ["core"],
  },
});

module.exports = {
  forbidden,
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)fixtures(/|$)" },
    tsPreCompilationDeps: true,
  },
};
