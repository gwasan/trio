import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";

import { parse, parseAllDocuments } from "yaml";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DIGEST = /@sha256:[a-f0-9]{64}$/;
const skipped = new Set(["node_modules", ".git", ".venv", ".turbo", ".pnpm-store", ".pnpm-shared-store", "test-results", "dist", ".next", ".tools"]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function repositoryFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(join(root, dir))) return;
    for (const name of readdirSync(join(root, dir)).sort()) {
      const rel = dir === "" ? name : dir + "/" + name;
      if (skipped.has(name)) continue;
      const stat = lstatSync(join(root, rel));
      if (stat.isDirectory()) walk(rel);
      else if (stat.isFile()) files.push(rel);
    }
  };
  walk("");
  return files;
}

export function exactDependency(value: unknown, file: string, name?: string): boolean {
  if (typeof value !== "string") return false;
  if (EXACT.test(value) || value === "workspace:*") return true;
  if (value.startsWith("workspace:") && EXACT.test(value.slice(10))) return true;
  if ((value.startsWith("file:") || value.startsWith("link:")) && value.slice(5).length > 0) return true;
  if (localTarball(value)) return true;
  if (/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(?:[0-9a-f]{40}|v?\d+\.\d+\.\d+)$/.test(value)) return true;
  if (/^(?:git\+)?https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?#[0-9a-f]{40}$/.test(value)) return true;
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/v\d+\.\d+\.\d+\/[A-Za-z0-9_.-]+\.tgz$/.test(value)) return true;
  return file === "template/app/package.json" && name === "trio" && value === "github:gwasan/trio#v__TRIO_VERSION__";
}


function localTarball(value: string): boolean {
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/[^\s?#]+\.tgz$/.test(value)) return true;
  const path = value.startsWith("file:") ? value.slice(5) : value;
  if (!isAbsolute(path) || !path.endsWith(".tgz")) return false;
  const target = resolve(path);
  return [tmpdir(), "/tmp", "/var/tmp"].some((base) => target.startsWith(resolve(base) + sep));
}

function prefix0(base: string): string {
  return base === "" ? "" : base + "/";
}

function dockerProblems(file: string, text: string, embedded: boolean): string[] {
  const problems: string[] = [];
  const stages = new Set<string>();
  const pattern = new RegExp("(?:^|['\"\\x60]|\\\\n)\\s*FROM\\s+(?:--platform=\\S+\\s+)?([^\\s'\"\\x60\\\\]+)(?:\\s+AS\\s+([\\w.-]+))?", embedded ? "g" : "gi");
  text.split("\n").forEach((line, index) => {
    if (!embedded && line.trimStart().startsWith("#")) return;
    if (embedded && /^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    const source = embedded ? line : line.trimStart();
    for (const match of source.matchAll(pattern)) {
      if (!embedded && match.index !== 0) continue;
      const image = match[1] ?? "";
      const lower = image.toLowerCase();
      if (embedded) {
        const before = source.slice(0, (match.index ?? 0) + 1);
        if (/\.(?:startsWith|includes|endsWith|indexOf)\(\s*['"\x60]$/.test(before)) continue;
      }
      if (embedded && !/[.:@/$]/.test(image) && !stages.has(lower) && lower !== "scratch") continue;
      if (lower !== "scratch" && !stages.has(lower) && !DIGEST.test(image)) {
        problems.push("Fix: " + file + ":" + String(index + 1) + " FROM " + image + " must pin the image by @sha256 digest.");
      }
      if (match[2] !== undefined) stages.add(match[2].toLowerCase());
    }
    if (!embedded) {
      for (const copy of line.matchAll(/--from=([^\s]+)/g)) {
        const image = copy[1] ?? "";
        if (!/^\d+$/.test(image) && !stages.has(image.toLowerCase()) && !DIGEST.test(image)) {
          problems.push("Fix: " + file + ":" + String(index + 1) + " copies from unpinned image " + image + ".");
        }
      }
    }
  });
  return problems;
}

function actionProblems(file: string, action: string, line: string, number: number): string[] {
  const where = file + (number > 0 ? ":" + String(number) : "");
  if (action.startsWith("./")) return [];
  if (action.startsWith("docker://")) {
    return DIGEST.test(action) ? [] : ["Fix: " + where + " uses " + action + ". Pin Docker actions by @sha256 digest."];
  }
  if (!/^[^\s@]+@[0-9a-f]{40}$/.test(action)) {
    return ["Fix: " + where + " uses " + action + ". Pin GitHub Actions to a full 40-character commit SHA followed by # vX."];
  }
  if (number > 0 && !/#\s*v\d+(?:\.\d+)*(?:\s|$)/.test(line)) {
    return ["Fix: " + where + " must record the action version after it as # vX."];
  }
  return [];
}

function installProblems(file: string, script: string): string[] {
  const problems: string[] = [];
  for (const line of script.replace(/\\\n/g, " ").split("\n")) {
    if (/^\s*(?:#|echo\s)/.test(line)) continue;
    for (const part of line.split(/&&|\|\||;|\bthen\b|\belse\b/)) {
      const cmd = part.trim();
      if (/\bpnpm\s+(?:install|i)\b/.test(cmd) && !/--frozen-lockfile\b/.test(cmd)) {
        problems.push("Fix: " + file + " must install with pnpm install --frozen-lockfile: " + cmd);
      }
      if (/\bnpm\s+(?:install|i)\b/.test(cmd)) {
        const args = cmd.slice(cmd.search(/\bnpm\s+/)).split(/\s+/).slice(2);
        const packages = args.filter((arg) => !arg.startsWith("-"));
        const pinned = args.includes("--no-save") && packages.length > 0 &&
          packages.every((arg) => /@\d+\.\d+\.\d+$/.test(arg.startsWith("@") ? arg.slice(1) : arg));
        if (!pinned) problems.push("Fix: " + file + " must use npm ci or exact --no-save packages: " + cmd);
      }
      if (/\bnpx\s+/.test(cmd) && !/\bnpx\s+--no-install\s+/.test(cmd)) {
        const tool = cmd.slice(cmd.search(/\bnpx\s+/)).split(/\s+/)[1] ?? "";
        if (!/@\d+\.\d+\.\d+$/.test(tool.startsWith("@") ? tool.slice(1) : tool)) {
          problems.push("Fix: " + file + " must use an exact pinned version with npx: " + cmd);
        }
      }
    }
  }
  return problems;
}

function workflowProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return ["Fix: " + file + " is not valid YAML: " + (error instanceof Error ? error.message : String(error))];
  }
  const seen = new Set<string>();
  text.split("\n").forEach((line, index) => {
    if (line.trimStart().startsWith("#")) return;
    const match = /(?:^|[\s{,])-?\s*["']?uses["']?\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#,}]+))/.exec(line);
    if (match !== null) {
      const action = match[1] ?? match[2] ?? match[3] ?? "";
      seen.add(action);
      problems.push(...actionProblems(file, action, line, index + 1));
    }
  });
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!record(value)) return;
    if (typeof value.uses === "string" && !seen.has(value.uses)) {
      problems.push(...actionProblems(file, value.uses, "", 0));
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "container" || key === "services") {
        const containers = key === "services" && record(child) ? Object.values(child) : [child];
        for (const container of containers) {
          const image = typeof container === "string" ? container : record(container) ? container.image : undefined;
          if (typeof image === "string" && !DIGEST.test(image)) {
            problems.push("Fix: " + file + " container " + image + " must be pinned by @sha256 digest.");
          }
        }
      }
      if (key === "node-version" && !EXACT.test(String(child))) {
        problems.push("Fix: " + file + " node-version " + String(child) + " must be an exact Node version.");
      }
      if (key === "run" && typeof child === "string") problems.push(...installProblems(file, child));
      visit(child);
    }
  };
  visit(doc);
  return problems;
}

function checkDependencies(file: string, group: string, values: unknown, problems: string[]): void {
  if (!record(values)) return;
  for (const [name, value] of Object.entries(values)) {
    if (record(value) && group.startsWith("overrides")) {
      checkDependencies(file, group + "." + name, value, problems);
    } else if (!exactDependency(value, file, name)) {
      problems.push("Fix: " + file + " " + group + " " + name + " is " + JSON.stringify(value) + ". Use an exact version.");
    }
  }
}

function readJson(root: string, file: string, problems: string[]): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(root, file), "utf8"));
    if (record(value)) return value;
  } catch {
    problems.push("Fix: " + file + " is not valid JSON.");
    return undefined;
  }
  problems.push("Fix: " + file + " must contain a JSON object.");
  return undefined;
}

export function pinningProblems(root: string): string[] {
  const problems: string[] = [];
  const files = repositoryFiles(root);
  const present = new Set(files);
  const json = new Map<string, Record<string, unknown>>();
  for (const file of files) {
    if (basename(file) === "package.json") {
      const pkg = readJson(root, file, problems);
      if (pkg !== undefined) json.set(file, pkg);
    }
  }

  for (const base of ["", "template/app"]) {
    if (!present.has(prefix0(base) + "package.json")) continue;
    const prefix = base === "" ? "" : base + "/";
    const npmrc = prefix + ".npmrc";
    const entries = present.has(npmrc)
      ? readFileSync(join(root, npmrc), "utf8").split("\n").map((line) => line.trim()).filter((line) => /^save-exact\s*=/.test(line))
      : [];
    if (!/^save-exact\s*=\s*true$/.test(entries[entries.length - 1] ?? "")) {
      problems.push("Fix: " + npmrc + " must set save-exact=true.");
    }
    const manifest = prefix + "package.json";
    const pkg = json.get(manifest);
    if (pkg === undefined) {
      problems.push("Fix: " + manifest + " is missing.");
      continue;
    }
    const manager = pkg.packageManager;
    const engines = record(pkg.engines) ? pkg.engines : {};
    if (typeof manager !== "string" || !/^pnpm@\d+\.\d+\.\d+$/.test(manager)) {
      problems.push("Fix: " + manifest + " packageManager must pin pnpm to an exact version.");
    } else if (engines.pnpm !== manager.slice(5)) {
      problems.push("Fix: " + manifest + " engines.pnpm must match packageManager " + manager + ".");
    }
    if (typeof engines.node !== "string" || engines.node === "") {
      problems.push("Fix: " + manifest + " must declare engines.node.");
    }
    if (!present.has(prefix + "pnpm-lock.yaml")) problems.push("Fix: commit " + prefix + "pnpm-lock.yaml.");
  }

  const compare = (lockFile: string, manifest: string, actualGroup: (group: string, name: string) => unknown): void => {
    const pkg = json.get(manifest);
    if (pkg === undefined) return;
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const declared = pkg[group];
      if (!record(declared)) continue;
      for (const [name, spec] of Object.entries(declared)) {
        const expected = manifest === "template/app/package.json" && spec === "github:gwasan/trio#v__TRIO_VERSION__"
          ? "github:gwasan/trio#v" + String(json.get("package.json")?.version)
          : spec;
        if (actualGroup(group, name) !== expected) {
          problems.push("Fix: " + lockFile + " does not match " + manifest + " " + group + " " + name + ".");
        }
      }
    }
  };

  for (const file of files) {
    const pkg = json.get(file);
    if (pkg !== undefined) {
      for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"]) {
        checkDependencies(file, group, pkg[group], problems);
      }
      if (record(pkg.pnpm)) checkDependencies(file, "pnpm.overrides", pkg.pnpm.overrides, problems);
      continue;
    }

    const name = basename(file);
    const tracked = workflowFile(file);
    if (name === "pnpm-lock.yaml") {
      try {
        const documents = parseAllDocuments(readFileSync(join(root, file), "utf8")).map((document) => document.toJS() as unknown);
        const lock = documents.find((document) => record(document) && record(document.importers));
        if (!record(lock) || !record(lock.importers)) {
          problems.push("Fix: " + file + " must contain pnpm workspace importers.");
          continue;
        }
        const base = dirname(file) === "." ? "" : dirname(file) + "/";
        const importers = lock.importers;
        for (const manifest of json.keys()) {
          const relative = manifest.startsWith(base) ? manifest.slice(base.length) : undefined;
          if (relative === undefined) continue;
          const importer = relative === "package.json" ? "." : posix.dirname(relative);
          const value = importers[importer];
          if (value === undefined) continue;
          compare(file, manifest, (group, dependency) => {
            if (!record(value) || !record(value[group])) return undefined;
            const entry = (value[group] as Record<string, unknown>)[dependency];
            return record(entry) ? entry.specifier : entry;
          });
        }
      } catch (error) {
        problems.push("Fix: " + file + " could not be checked: " + (error instanceof Error ? error.message : String(error)));
      }
    } else if (name === "package-lock.json") {
      const lock = readJson(root, file, problems);
      const packages = lock?.packages;
      const lockedRoot = record(packages) ? packages[""] : undefined;
      const dir = dirname(file);
      compare(file, dir === "." ? "package.json" : dir + "/package.json", (group, dependency) => {
        if (!record(lockedRoot) || !record(lockedRoot[group])) return undefined;
        return (lockedRoot[group] as Record<string, unknown>)[dependency];
      });
    } else if (name === "pnpm-workspace.yaml") {
      const workspace: unknown = parse(readFileSync(join(root, file), "utf8"));
      if (record(workspace)) {
        checkDependencies(file, "overrides", workspace.overrides, problems);
        checkDependencies(file, "catalog", workspace.catalog, problems);
        if (record(workspace.catalogs)) {
          for (const [catalog, values] of Object.entries(workspace.catalogs)) {
            checkDependencies(file, "catalogs." + catalog, values, problems);
          }
        }
      }
    } else if (tracked) {
      problems.push(...workflowProblems(file, readFileSync(join(root, file), "utf8")));
    } else if (name === "Dockerfile" || name.startsWith("Dockerfile.") || name.endsWith(".Dockerfile") || name === "Containerfile") {
      problems.push(...dockerProblems(file, readFileSync(join(root, file), "utf8"), false));
    } else if (
      /^(?:platform|packages|scripts|config\/stacks)\//.test(file) &&
      /\.(?:ts|mjs|js|cjs|sh)$/.test(file) &&
      !/(?:^|\/)(?:tests|fixtures)\//.test(file) &&
      !/\.(?:test|spec)\./.test(file) &&
      file !== "platform/gate/src/check-pinning.ts"
    ) {
      const text = readFileSync(join(root, file), "utf8");
      problems.push(...dockerProblems(file, text, true));
      text.split("\n").forEach((line, index) => {
        if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
        for (const match of line.matchAll(/\buses:\s*([A-Za-z0-9_.-]+\/[^\s'"\x60\\#,]+|docker:\/\/[^\s'"\x60\\#,]+)/g)) {
          problems.push(...actionProblems(file, match[1] ?? "", line, index + 1));
        }
      });
    }
  }
  return problems;
}

function workflowFile(file: string): boolean {
  return /(?:^|\/)\.github\/(?:workflows\/[^/]+|actions\/.+)\.ya?ml$/.test(file) || /(?:^|\/)action\.ya?ml$/.test(file);
}

if (isDirectRun(import.meta.url)) {
  const requested = process.argv.slice(2).find((arg) => arg !== "--");
  const problems = pinningProblems(requested ?? repoRoot(import.meta.url));
  if (problems.length === 0) console.log("pinning: ok");
  else {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
  }
}
