import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { addTeam, type AreaStacks } from "../../../packages/cli/src/add-team.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

export type TeamInstallSample = {
  readonly pnpm: string;
  readonly team: string;
  readonly stack: string;
};

const repo = fileURLToPath(new URL("../../..", import.meta.url));

type StackProfile = {
  readonly id: string;
  readonly area: string;
  readonly deps: boolean;
};

let loaded: StackProfile[] | undefined;

function stackProfiles(): StackProfile[] {
  if (loaded !== undefined) return loaded;
  const dir = join(repo, "config/stacks");
  loaded = readdirSync(dir)
    .filter((name) => name.endsWith(".yaml"))
    .map((name) => {
      const doc = parse(readFileSync(join(dir, name), "utf8")) as { id?: unknown; area?: unknown };
      const id = typeof doc.id === "string" ? doc.id : "";
      const area = typeof doc.area === "string" ? doc.area : "";
      let deps = false;
      try {
        const pkg = JSON.parse(readFileSync(join(dir, id, "package.json"), "utf8")) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        deps = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length > 0;
      } catch {
        deps = false;
      }
      return { id, area, deps };
    })
    .filter((profile) => profile.id !== "");
  return loaded;
}

function profileId(area: "web" | "api"): string {
  const found = stackProfiles().find((profile) => profile.area === area && profile.deps);
  if (found === undefined) throw new Error(`Fix: no ${area} stack declares dependencies.`);
  return found.id;
}

/** Web stack, api stack, both areas, then plain. Shrink keeps the web stack first. */
export function teamInstallStackChoices(): readonly [string, string, string, string] {
  return [profileId("web"), profileId("api"), "both", "plain"];
}

const reserved = new Set(["platform", "fixtures", "node_modules", "dist"]);

let fakePnpm: string | undefined;

function fakePnpmDir(): string {
  if (fakePnpm !== undefined) return fakePnpm;
  const dir = createTempDir("trio-fake-team-pnpm-");
  // A full install links the new package. --lockfile-only records the lockfile and leaves node_modules missing.
  writeFileSync(
    join(dir, "pnpm"),
    `#!/bin/sh
lock=0
for arg in "$@"; do
  if [ "$arg" = "--lockfile-only" ]; then
    lock=1
  fi
done
if [ "$1" != "install" ] || [ "$lock" = "1" ]; then
  exit 0
fi
for pkg in apps/*/*/package.json; do
  [ -f "$pkg" ] || continue
  if grep -q '"dependencies"' "$pkg" || grep -q '"devDependencies"' "$pkg"; then
    mkdir -p "$(dirname "$pkg")/node_modules"
  fi
done
exit 0
`,
  );
  chmodSync(join(dir, "pnpm"), 0o755);
  fakePnpm = dir;
  return dir;
}

function stackArg(stack: string): string | AreaStacks {
  if (stack === "both") return { web: profileId("web"), api: profileId("api") };
  return stack;
}

function hasModules(root: string, team: string, area: "web" | "api"): boolean {
  return existsSync(join(root, "apps", team, area, "node_modules"));
}

/**
 * `trio add team` leaves every scaffold that declares dependencies installed.
 * pnpm 10.33.4 does not install those packages on the next command. pnpm 12.29.0 does.
 * The command itself has to install them on both.
 */
export function addedTeamPackagesInstalled(sample: TeamInstallSample): boolean {
  if (sample.pnpm !== "10.33.4" && sample.pnpm !== "12.29.0") return false;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(sample.team) || reserved.has(sample.team)) return false;
  const root = createTempDir("trio-team-install-");
  const previous = process.env.PATH;
  process.env.PATH = `${fakePnpmDir()}:${previous ?? ""}`;
  try {
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(root, "CODEOWNERS"), "\n");
    writeFileSync(
      join(root, "package.json"),
      `${JSON.stringify({ name: "app", private: true, dependencies: { trio: "file:./trio.tgz" } }, null, 2)}\n`,
    );
    writeFileSync(join(root, "trio.config.yaml"), "identities:\n  - login: app-owner\nteams: []\nsecrets: {}\n");
    if (addTeam(sample.team, root, stackArg(sample.stack)) !== 0) return false;
    const web = hasModules(root, sample.team, "web");
    const api = hasModules(root, sample.team, "api");
    if (sample.stack === "plain") return !web && !api;
    if (sample.stack === profileId("web")) return web && !api;
    if (sample.stack === profileId("api")) return !web && api;
    return web && api;
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    deleteTempDir(root);
  }
}

/** The old command was `pnpm install --lockfile-only`. pnpm 12 installed on the next command. pnpm 10.33.4 did not. */
export function oldAddedTeamPackagesInstalled(sample: TeamInstallSample): boolean {
  if (sample.stack === "plain") return true;
  return sample.pnpm !== "10.33.4";
}
