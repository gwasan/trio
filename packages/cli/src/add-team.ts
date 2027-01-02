import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parse, stringify } from "yaml";

import { assignTeamPorts, devPortsFile, readDevPorts, writeDevPorts } from "./dev-ports.ts";

import { externalRepoOnlyWorkspace } from "../../../platform/gate/src/external-workspace.ts";
import {
  areaRules,
  expectedScripts,
  profileApplies,
  stackProfiles,
  stacksDirectory,
  type PackageArea,
} from "../../../platform/gate/src/stack-profile.ts";
import { approvedTeams, TEAM_NAME } from "../../../platform/gate/src/teams.ts";
import { gatePackEnabled, sourceCheckout, useCommitTarball } from "./gate-pack.ts";
import { targetRepoYaml, type TargetRepo } from "./target-repo.ts";
import { trioRootFrom } from "./version.ts";

const reserved = new Set(["platform", "fixtures", "node_modules", "dist"]);

export type AreaStacks = {
  readonly web?: string;
  readonly api?: string;
};

export type AddTeamOptions = {
  readonly targetRepos?: readonly TargetRepo[];
};

type ResolvedAreas = {
  readonly web: string;
  readonly api: string;
};

type YamlRecord = Record<string, unknown>;

function readYaml(file: string): YamlRecord {
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new Error(`Fix: ${file} must be a mapping.`);
  }
  return document as YamlRecord;
}

function ownerLogin(root: string): string | undefined {
  const document = readYaml(join(root, "trio.config.yaml"));
  const identities = document.identities;
  const first = Array.isArray(identities) ? identities[0] : undefined;
  if (typeof first === "object" && first !== null && "login" in first && typeof first.login === "string" && first.login !== "") {
    return first.login;
  }
  return undefined;
}

function teamYaml(name: string, stack: string | AreaStacks, repos: readonly TargetRepo[]): string {
  const tail = `extra_checks: []\ntools: []\ntargetRepos:\n${targetRepoYaml(repos)}\n`;
  if (typeof stack === "string") {
    return stack === "plain" ? `team: ${name}\n${tail}` : `team: ${name}\nstack: ${stack}\n${tail}`;
  }
  const lines: string[] = [];
  if (stack.web !== undefined && stack.web !== "plain") lines.push(`  web: ${stack.web}`);
  if (stack.api !== undefined && stack.api !== "plain") lines.push(`  api: ${stack.api}`);
  if (lines.length === 0) return `team: ${name}\n${tail}`;
  return `team: ${name}\nstack:\n${lines.join("\n")}\n${tail}`;
}

function appRepo(root: string, name: string): string {
  const document = readYaml(join(root, "trio.config.yaml"));
  const git = asRecord(document.git);
  const url = typeof git.url === "string" ? git.url : "";
  const match = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (match?.[1] !== undefined) return match[1];
  return `example/${name}`;
}

function teamFiles(
  name: string,
  stack: string | AreaStacks,
  repos: readonly TargetRepo[],
  external: boolean,
): ReadonlyArray<readonly [string, string]> {
  const title = name;
  const config: Array<readonly [string, string]> = [
    [`specs/${name}/.gitkeep`, ""],
    [`config/teams/${name}/team.yaml`, teamYaml(name, stack, repos)],
    [`config/teams/${name}/routines.yaml`, `team: ${name}\nroutines: []\n`],
  ];
  if (external) return config;
  return [
    [
      `apps/${name}/api/package.json`,
      `${JSON.stringify({ name: `@app/${name}-api`, private: true, type: "module", exports: { ".": "./src/index.ts" } }, null, 2)}\n`,
    ],
    [
      `apps/${name}/api/tsconfig.json`,
      `${JSON.stringify(
        {
          extends: "../../../node_modules/trio/platform/tsconfig/base.json",
          compilerOptions: { types: ["node"] },
          include: ["src", "tests"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      `apps/${name}/api/openapi.yaml`,
      `openapi: 3.0.3\ninfo:\n  title: ${title}\n  version: 0.0.1\npaths: {}\n`,
    ],
    [`apps/${name}/api/src/index.ts`, `export const team = "${name}" as const;\n\nexport function health(): { readonly status: "ok" } {\n  return { status: "ok" };\n}\n`],
    [`apps/${name}/api/src/public.ts`, "export {};\n"],
    [
      `apps/${name}/api/tests/entry.test.ts`,
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { health, team } from "../src/index.ts";\n\ntest("the public entry point names the team", () => {\n  assert.equal(team, "${name}");\n  assert.deepEqual(health(), { status: "ok" });\n});\n`,
    ],
    [
      `apps/${name}/web/package.json`,
      `${JSON.stringify({ name: `@app/${name}-web`, private: true, type: "module", exports: { ".": "./src/index.ts" } }, null, 2)}\n`,
    ],
    [
      `apps/${name}/web/tsconfig.json`,
      `${JSON.stringify(
        {
          extends: "../../../node_modules/trio/platform/tsconfig/base.json",
          compilerOptions: { types: ["node"] },
          include: ["src", "tests"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      `apps/${name}/web/src/index.ts`,
      `export const team = "${name}" as const;\n\nexport function renderScreen(): string {\n  return \`<h1>${name}</h1><p>No screen in this step.</p>\`;\n}\n`,
    ],
    [`apps/${name}/web/src/public.ts`, "export {};\n"],
    [
      `apps/${name}/web/tests/entry.test.ts`,
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { renderScreen, team } from "../src/index.ts";\n\ntest("the screen names the team", () => {\n  assert.equal(team, "${name}");\n  assert.match(renderScreen(), /No screen in this step/);\n});\n`,
    ],
    ...config,
  ];
}

function addCodeowners(root: string, name: string, login: string): void {
  const file = join(root, "CODEOWNERS");
  const text = readFileSync(file, "utf8");
  const lines = [
    `/apps/${name}/ @${login}`,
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

function addDevPorts(root: string, name: string): void {
  const file = devPortsFile(root);
  const current = existsSync(file)
    ? readDevPorts(file)
    : { portal: 8080, webBase: 19000, apiBase: 19100, teams: {} };
  writeDevPorts(file, assignTeamPorts(current, name));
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

function readTargetRepos(root: string, team: string): TargetRepo[] | undefined {
  const file = join(root, "config/teams", team, "team.yaml");
  if (!existsSync(file)) return undefined;
  const document = parse(readFileSync(file, "utf8")) as { targetRepos?: unknown };
  if (!Array.isArray(document.targetRepos) || document.targetRepos.length === 0) return undefined;
  const repos: TargetRepo[] = [];
  for (const entry of document.targetRepos) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const record = entry as { name?: unknown; repo?: unknown; defaultBranch?: unknown };
    if (typeof record.name !== "string" || typeof record.repo !== "string" || typeof record.defaultBranch !== "string") {
      return undefined;
    }
    repos.push({ name: record.name, repo: record.repo, defaultBranch: record.defaultBranch });
  }
  return repos;
}

function sameRepos(left: readonly TargetRepo[], right: readonly TargetRepo[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function inheritedTargetRepos(root: string): readonly TargetRepo[] | undefined {
  const teams = approvedTeams(root);
  if (teams.length === 0) return undefined;
  const first = readTargetRepos(root, teams[0] ?? "");
  if (first === undefined) return undefined;
  for (const team of teams.slice(1)) {
    const next = readTargetRepos(root, team);
    if (next === undefined || !sameRepos(first, next)) return undefined;
  }
  return first;
}

function localTeamApps(root: string): boolean {
  const apps = join(root, "apps");
  if (!existsSync(apps)) return false;
  for (const name of readdirSync(apps)) {
    if (name.startsWith(".") || name === "node_modules" || name === "platform") continue;
    if (existsSync(join(apps, name, "api")) || existsSync(join(apps, name, "web"))) return true;
  }
  return false;
}

function externalAdd(root: string, requested: readonly TargetRepo[] | undefined): readonly TargetRepo[] | undefined | false {
  if (requested !== undefined) {
    if (localTeamApps(root)) {
      console.error("Fix: --target-repo needs a workspace with no local apps/<team> folders.");
      return false;
    }
    return requested;
  }
  if (existsSync(join(root, "apps"))) return undefined;
  if (approvedTeams(root).length === 0) return undefined;
  if (!externalRepoOnlyWorkspace(root)) {
    console.error("Fix: --target-repo is required when the workspace has no apps/ directory.");
    return false;
  }
  const inherited = inheritedTargetRepos(root);
  if (inherited === undefined) {
    console.error("Fix: --target-repo is required because existing teams do not share one targetRepos list.");
    return false;
  }
  return inherited;
}

export function addTeam(
  name: string | undefined,
  root: string,
  stack: string | AreaStacks = "plain",
  options: AddTeamOptions = {},
): number {
  if (name === undefined || !TEAM_NAME.test(name) || reserved.has(name)) {
    console.error("Fix: team name must match [a-z][a-z0-9-]{0,31} and must not be platform, fixtures, node_modules, or dist.");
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
  const external = externalAdd(root, options.targetRepos);
  if (external === false) return 1;
  const repos = external ?? [{ name, repo: appRepo(root, name), defaultBranch: "main" }];
  if (external === undefined) {
    const areas = resolveAreas(stack);
    if (areas === undefined) return 1;
    if (!scaffoldsReady(areas)) return 1;
    for (const [relative, contents] of teamFiles(name, stack, repos, false)) {
      const path = join(root, relative);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, contents);
    }
    for (const area of ["web", "api"] as const) {
      const id = areas[area];
      if (id === "plain") continue;
      const destination = join(root, "apps", name, area);
      const scaffold = join(stacksDirectory(), id);
      copyScaffold(scaffold, destination, name);
      writeScaffoldEntryTest(scaffold, destination, area, name);
    }
    applyScripts(root, name, areas);
    if (ensureTurbo(root) !== 0) return 1;
    if (recordLockfile(root, name) !== 0) return 1;
  } else {
    for (const [relative, contents] of teamFiles(name, "plain", repos, true)) {
      const path = join(root, relative);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, contents);
    }
    const apps = join(root, "apps");
    if (existsSync(apps) && !localTeamApps(root)) rmSync(apps, { recursive: true, force: true });
    if (ensureTurbo(root) !== 0) return 1;
  }
  const login = ownerLogin(root);
  if (login === undefined) {
    console.error("Fix: set identities[0].login in trio.config.yaml. create-trio --owner <login> writes it.");
    return 1;
  }
  addCodeowners(root, name, login);
  addPassword(root, name);
  addLink(root, name);
  addHelm(root, name);
  addDevPorts(root, name);
  console.log(`added team ${name}; password reference secret://team-${name}-password (AWS Parameter Store at deploy, not git)`);
  return 0;
}

function profileList(): string {
  return [...stackProfiles().keys()].sort().join(", ");
}

function resolveAreas(stack: string | AreaStacks): ResolvedAreas | undefined {
  if (typeof stack === "string") {
    if (!stackProfiles().has(stack)) {
      console.error(`Fix: stack ${stack} is not a profile. Profiles: ${profileList()}.`);
      return undefined;
    }
    return {
      web: profileApplies(stack, "web") ? stack : "plain",
      api: profileApplies(stack, "api") ? stack : "plain",
    };
  }
  const web = stack.web ?? "plain";
  const api = stack.api ?? "plain";
  for (const [area, id] of [
    ["web", web],
    ["api", api],
  ] as const) {
    if (!knownAreaStack(id, area)) return undefined;
  }
  return { web, api };
}

function knownAreaStack(id: string, area: PackageArea): boolean {
  if (!stackProfiles().has(id)) {
    console.error(`Fix: stack ${id} is not a profile. Profiles: ${profileList()}.`);
    return false;
  }
  if (profileApplies(id, area)) return true;
  const profile = stackProfiles().get(id);
  console.error(`Fix: stack ${id} applies to ${profile?.area}. ${area} needs a profile for that area.`);
  return false;
}

function scaffoldsReady(areas: ResolvedAreas): boolean {
  for (const id of new Set([areas.web, areas.api])) {
    if (id === "plain") continue;
    if (existsSync(join(stacksDirectory(), id))) continue;
    console.error(`Fix: config/stacks/${id}/ scaffold is missing. The profile is valid. Add that directory, or scaffold the team by hand.`);
    return false;
  }
  return true;
}

function declaredDependencies(file: string): boolean {
  if (!existsSync(file)) return false;
  const pkg = JSON.parse(readFileSync(file, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length > 0;
}

function recordLockfile(root: string, name: string): number {
  if (!existsSync(join(root, "pnpm-lock.yaml"))) return 0;
  const packages = ["api", "web"].map((area) => join(root, "apps", name, area, "package.json"));
  if (!packages.some(declaredDependencies)) return 0;
  const trio = trioRootFrom(import.meta.url);
  // Inside this repo's gate the app must not ask GitHub for a tag that the bump has not pushed.
  if (gatePackEnabled() && sourceCheckout(trio) && useCommitTarball(root, trio) !== 0) return 1;
  // CI installs with a frozen lockfile, so the new package.json files have to
  // be recorded here. pnpm 10.33.4 does not install missing packages on the
  // next command, so the same install has to link them. pnpm 12.29.0 would
  // link them later; this command does it on both.
  const result = spawnSync("pnpm", ["install", "--config.frozen-lockfile=false"], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status === 0) return 0;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`.trim();
  if (output !== "") console.error(output);
  console.error("Fix: pnpm could not install the team dependencies.");
  return 1;
}

function applyScripts(root: string, name: string, areas: ResolvedAreas): void {
  for (const area of ["api", "web"] as const) {
    const file = join(root, "apps", name, area, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> };
    pkg.scripts = { ...expectedScripts(areaRules(areas[area], area)) };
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

function writeScaffoldEntryTest(from: string, dir: string, area: PackageArea, team: string): void {
  const file = join(dir, "tests", "entry.test.ts");
  const scaffoldTest = join(from, "tests", "entry.test.ts");
  if (existsSync(scaffoldTest)) {
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(file, readFileSync(scaffoldTest, "utf8").replaceAll("{{team}}", team));
    return;
  }
  if (existsSync(file)) return;
  mkdirSync(join(dir, "tests"), { recursive: true });
  const body =
    area === "web"
      ? `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { health, team, title } from "../src/index.ts";\n\ntest("the screen names the team", () => {\n  assert.equal(team, "${team}");\n  assert.equal(title(), "${team}");\n  assert.deepEqual(health(), { status: "ok" });\n});\n`
      : `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\nimport { health, team } from "../src/index.ts";\n\ntest("the public entry point names the team", () => {\n  assert.equal(team, "${team}");\n  assert.deepEqual(health(), { status: "ok" });\n});\n`;
  writeFileSync(file, body);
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
