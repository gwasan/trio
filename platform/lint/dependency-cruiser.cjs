const { readdirSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "../..");
const teams = readdirSync(join(root, "apis")).filter((name) =>
  statSync(join(root, "apis", name)).isDirectory(),
);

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
