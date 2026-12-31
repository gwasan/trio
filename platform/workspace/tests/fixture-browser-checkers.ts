import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const pinned = "1.66.0";

function installedPackage(name: string): string {
  const candidate = join(repoRoot, "node_modules", name);
  if (!existsSync(join(candidate, "package.json"))) throw new Error("Test dependency is missing: " + name);
  return realpathSync(candidate);
}

export function linkBrowserCheckers(root: string): void {
  if (!existsSync(join(root, "package.json"))) return;
  for (const name of ["@playwright/test", "@axe-core/playwright"]) {
    const target = join(root, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) continue;
    symlinkSync(installedPackage(name), target, "dir");
  }
}

export function assertFixtureLoadsPlaywright(root: string): void {
  const entry = join(root, "node_modules", "@playwright", "test");
  if (!existsSync(join(entry, "package.json"))) throw new Error("Fixture does not contain @playwright/test");
  const script = 'import { createRequire } from "node:module"; const require = createRequire(process.argv[1]); const loaded = require(process.argv[1].replace(/package.json$/, "index.js")); const candidate = loaded.chromium ? loaded : loaded.default; if (!candidate || !candidate.chromium) process.exit(2); process.stdout.write(require(process.argv[1]).version);';
  const loaded = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(entry, "package.json")], { encoding: "utf8" });
  if (loaded.status !== 0) throw new Error("Fixture could not load Playwright: " + String(loaded.stderr ?? ""));
  const version = String(loaded.stdout ?? "").trim();
  if (version !== pinned) throw new Error("Fixture Playwright version " + version + " is not the pinned " + pinned);
}

function realBinary(name: string): string {
  const found = spawnSync("sh", ["-c", "command -v " + name], { encoding: "utf8", env: process.env });
  const path = String(found.stdout ?? "").trim();
  if (path === "") throw new Error("Missing " + name);
  return path;
}

function installWrappers(): void {
  const binaries = ["npm", "pnpm"].map((name) => ({ name, real: realBinary(name) }));
  const dir = mkdtempSync(join(tmpdir(), "trio-fixture-browser-checkers-"));
  const linker = join(dir, "link.mjs");
  const linkerSource = [
    'import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'const root = process.argv[2] || process.cwd();',
    "const repoRoot = " + JSON.stringify(repoRoot) + ";",
    'if (!existsSync(join(root, "package.json")) || realpathSync(root) === realpathSync(repoRoot)) process.exit(0);',
    'for (const name of ["@playwright/test", "@axe-core/playwright"]) {',
    '  const source = join(repoRoot, "node_modules", name);',
    '  if (!existsSync(join(source, "package.json"))) continue;',
    '  const target = join(root, "node_modules", name);',
    '  if (process.argv[3] === "before") {',
    '    try {',
    '      if (lstatSync(target).isSymbolicLink() && realpathSync(target) === realpathSync(source)) unlinkSync(target);',
    '    } catch {}',
    '    continue;',
    '  }',
    '  mkdirSync(dirname(target), { recursive: true });',
    '  if (existsSync(target)) continue;',
    '  try {',
    '    symlinkSync(realpathSync(source), target, "dir");',
    '    const exclude = join(root, ".git", "info", "exclude");',
    '    if (existsSync(exclude)) {',
    '      const entry = "/node_modules/" + name;',
    '      const text = readFileSync(exclude, "utf8");',
    '      if (!text.split(/\\r?\\n/).includes(entry)) writeFileSync(exclude, text + (text.endsWith("\\n") || text === "" ? "" : "\\n") + entry + "\\n");',
    '    }',
    '  } catch {}',
    '}',
    '',
  ].join("\n");
  writeFileSync(linker, linkerSource);
  const call = JSON.stringify(process.execPath) + " " + JSON.stringify(linker) + ' "$PWD"';
  for (const { name, real } of binaries) {
    const script = [
      "#!/bin/sh",
      'case "$1" in',
      "  install|i|ci|add) " + call + " before ;;",
      "  *) " + call + " ;;",
      "esac",
      JSON.stringify(real) + ' "$@"',
      "status=$?",
      call,
      "exit $status",
      "",
    ].join("\n");
    const path = join(dir, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
  process.env.PATH = dir + delimiter + (process.env.PATH ?? "");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}

installWrappers();
