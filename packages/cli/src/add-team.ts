import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parse, stringify } from "yaml";

import { areaRules, commandScript, stackProfiles, stacksDirectory } from "../../../platform/gate/src/stack-profile.ts";
import { TEAM_NAME } from "../../../platform/gate/src/teams.ts";

const reserved = new Set(["platform", "fixtures", "node_modules", "dist"]);

type YamlRecord = Record<string, unknown>;

function readYaml(file: string): YamlRecord {
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new Error(`Fix: ${file} must be a mapping.`);
  }
  return document as YamlRecord;
}

function ownerLogin(root: string): string {
  const document = readYaml(join(root, "trio.config.yaml"));
  const identities = document.identities;
  const first = Array.isArray(identities) ? identities[0] : undefined;
  if (typeof first === "object" && first !== null && "login" in first && typeof first.login === "string" && first.login !== "") {
    return first.login;
  }
  return "gwasan";
}

function teamFiles(name: string, stack: string): ReadonlyArray<readonly [string, string]> {
  const title = name;
  return [
    [
      `apis/${name}/package.json`,
      `${JSON.stringify({ name: `@app/${name}-api`, private: true, type: "module", exports: { ".": "./src/index.ts" } }, null, 2)}\n`,
    ],
    [
      `apis/${name}/tsconfig.json`,
      `${JSON.stringify(
        {
          extends: "../../node_modules/trio/platform/tsconfig/base.json",
          compilerOptions: { types: ["node"] },
          include: ["src", "tests"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      `apis/${name}/openapi.yaml`,
      `openapi: 3.0.3\ninfo:\n  title: ${title}\n  version: 0.0.1\npaths: {}\n`,
    ],
    [`apis/${name}/src/index.ts`, `export const team = "${name}" as const;\n\nexport function health(): { readonly status: "ok" } {\n  return { status: "ok" };\n}\n`],
    [
      `apis/${name}/tests/entry.test.ts`,
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { health, team } from "../src/index.ts";\n\ntest("the public entry point names the team", () => {\n  assert.equal(team, "${name}");\n  assert.deepEqual(health(), { status: "ok" });\n});\n`,
    ],
    [
      `screens/${name}/package.json`,
      `${JSON.stringify({ name: `@app/${name}-screen`, private: true, type: "module", exports: { ".": "./src/index.ts" } }, null, 2)}\n`,
    ],
    [
      `screens/${name}/tsconfig.json`,
      `${JSON.stringify(
        {
          extends: "../../node_modules/trio/platform/tsconfig/base.json",
          compilerOptions: { types: ["node"] },
          include: ["src", "tests"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      `screens/${name}/src/index.ts`,
      `export const team = "${name}" as const;\n\nexport function renderScreen(): string {\n  return \`<h1>${name}</h1><p>No screen in this step.</p>\`;\n}\n`,
    ],
    [
      `screens/${name}/tests/entry.test.ts`,
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { renderScreen, team } from "../src/index.ts";\n\ntest("the screen names the team", () => {\n  assert.equal(team, "${name}");\n  assert.match(renderScreen(), /No screen in this step/);\n});\n`,
    ],
    [`specs/${name}/.gitkeep`, ""],
    [
      `config/teams/${name}/team.yaml`,
      stack === "plain" ? `team: ${name}\nextra_checks: []\ntools: []\n` : `team: ${name}\nstack: ${stack}\nextra_checks: []\ntools: []\n`,
    ],
    [`config/teams/${name}/routines.yaml`, `team: ${name}\nroutines: []\n`],
  ];
}

function addCodeowners(root: string, name: string, login: string): void {
  const file = join(root, "CODEOWNERS");
  const text = readFileSync(file, "utf8");
  const lines = [
    `/apis/${name}/ @${login}`,
    `/screens/${name}/ @${login}`,
    `/specs/${name}/ @${login}`,
    `/config/teams/${name}/ @${login}`,
  ];
  const missing = lines.filter((line) => !text.split("\n").includes(line));
  if (missing.length === 0) return;
  const suffix = text.endsWith("\n") || text === "" ? "" : "\n";
  writeFileSync(file, `${text}${suffix}${missing.join("\n")}\n`);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return { ...(value as Record<string, unknown>) };
}

function addPassword(root: string, name: string): void {
  const file = join(root, "trio.config.yaml");
  const document = readYaml(file);
  const block = asRecord(document.secrets);
  const current: Record<string, string> = {};
  for (const [key, value] of Object.entries(asRecord(block.team_passwords))) {
    if (typeof value === "string") current[key] = value;
  }
  current[name] = `secret://team-${name}-password`;
  block.team_passwords = current;
  document.secrets = block;
  const teams = Array.isArray(document.teams) ? document.teams.filter((item): item is string => typeof item === "string") : [];
  if (!teams.includes(name)) teams.push(name);
  teams.sort();
  document.teams = teams;
  writeFileSync(file, stringify(document));
}

function addLink(root: string, name: string): void {
  const file = join(root, "config/portal.yaml");
  const document = existsSync(file) ? readYaml(file) : { links: [] };
  const links = Array.isArray(document.links) ? [...document.links] : [];
  links.push({
    team: name,
    path: `/team/${name}`,
    password_secret: `secret://team-${name}-password`,
  });
  links.sort((left, right) => {
    const a = typeof left === "object" && left !== null && "team" in left ? String(left.team) : "";
    const b = typeof right === "object" && right !== null && "team" in right ? String(right.team) : "";
    return a < b ? -1 : a > b ? 1 : 0;
  });
  document.links = links;
  writeFileSync(file, stringify(document));
}

function addHelm(root: string, name: string): void {
  const file = join(root, "deploy/helm/values.yaml");
  if (!existsSync(file)) return;
  const document = readYaml(file);
  const secrets = asRecord(document.secrets);
  const passwords = asRecord(secrets.teamPasswords);
  passwords[name] = {
    awsSecretId: `team-${name}-password`,
    envFileKey: `team-${name}-password`,
  };
  secrets.teamPasswords = passwords;
  document.secrets = secrets;
  writeFileSync(file, stringify(document));
}

export function addTeam(name: string | undefined, root: string, stack = "plain"): number {
  if (name === undefined || !TEAM_NAME.test(name) || reserved.has(name)) {
    console.error("Fix: team name must match [a-z][a-z0-9-]{0,31} and must not be platform, fixtures, node_modules, or dist.");
    return 1;
  }
  if (!stackProfiles().has(stack)) {
    console.error(`Fix: stack ${stack} is not a profile. Profiles: ${[...stackProfiles().keys()].sort().join(", ")}.`);
    return 1;
  }
  const scaffold = join(stacksDirectory(), stack);
  if (stack !== "plain" && !existsSync(scaffold)) {
    console.error(`Fix: config/stacks/${stack}/ scaffold is missing. The profile is valid. Add that directory, or scaffold the team by hand.`);
    return 1;
  }
  if (!existsSync(join(root, "trio.config.yaml"))) {
    console.error("Fix: run trio add team inside an app created by create-trio.");
    return 1;
  }
  if (existsSync(join(root, "config/teams", name))) {
    console.error(`Fix: team ${name} already exists.`);
    return 1;
  }
  for (const [relative, contents] of teamFiles(name, stack)) {
    const path = join(root, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, contents);
  }
  const profile = stackProfiles().get(stack);
  if (profile !== undefined && profile.area !== "both") copyScaffold(scaffold, join(root, profile.area, name), name);
  applyScripts(root, name, stack);
  if (ensureTurbo(root) !== 0) return 1;
  const login = ownerLogin(root);
  addCodeowners(root, name, login);
  addPassword(root, name);
  addLink(root, name);
  addHelm(root, name);
  console.log(`added team ${name}; password reference secret://team-${name}-password (AWS Secrets Manager at deploy, not git)`);
  return 0;
}

function applyScripts(root: string, name: string, stack: string): void {
  for (const area of ["apis", "screens"] as const) {
    const file = join(root, area, name, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> };
    const rules = areaRules(stack, area);
    const scripts = { ...(pkg.scripts ?? {}) };
    scripts.test = commandScript(rules.test);
    scripts.lint = commandScript(rules.lint);
    scripts.typecheck = commandScript(rules.typecheck);
    scripts.build = commandScript(rules.build);
    pkg.scripts = scripts;
    writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  }
}

function ensureTurbo(root: string): number {
  const destination = join(root, "turbo.json");
  if (existsSync(destination)) return 0;
  const source = join(dirname(dirname(stacksDirectory())), "template/app/turbo.json");
  if (!existsSync(source)) {
    console.error("Fix: template/app/turbo.json is missing. create-trio and add-team keep a turbo.json with build, test, lint, and typecheck.");
    return 1;
  }
  writeFileSync(destination, readFileSync(source, "utf8"));
  return 0;
}

function copyScaffold(from: string, to: string, team: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const destination = join(to, entry.name);
    if (entry.isDirectory()) {
      copyScaffold(source, destination, team);
      continue;
    }
    if (/\.(?:png|ico|woff2)$/.test(entry.name)) {
      copyFileSync(source, destination);
      continue;
    }
    writeFileSync(destination, readFileSync(source, "utf8").replaceAll("{{team}}", team));
  }
}
