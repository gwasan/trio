import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const pinned = "1.66.0";

export function fixtureCheckerSourceRoot(): string {
  const injected = process.env.TRIO_CHECKER_SOURCE;
  if (injected !== undefined && injected !== "") return injected;
  return join(repoRoot, "node_modules");
}

function installedPackage(name: string): string | undefined {
  const candidate = join(fixtureCheckerSourceRoot(), name);
  if (!existsSync(join(candidate, "package.json"))) return undefined;
  return realpathSync(candidate);
}

export function linkBrowserCheckers(root: string): void {
  if (!existsSync(join(root, "package.json"))) return;
  for (const name of ["@playwright/test", "@axe-core/playwright", "playwright", "axe-core"]) {
    const source = installedPackage(name);
    if (source === undefined) continue;
    const target = join(root, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) continue;
    symlinkSync(source, target, "dir");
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
  const decision = join(here, "../src/browser-checker-link.ts");
  writeFileSync(linker, [
    'import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    "import { browserCheckerLinkRoots, browserCheckersFor, checkerPresent, productCheckerInstalled, productDeclaresBrowserChecker } from " + JSON.stringify(decision) + ";",
    'if (process.env.TRIO_SKIP_BROWSER_CHECKERS === "1") process.exit(0);',
    'const root = process.argv[2] || process.cwd();',
    "const repoRoot = " + JSON.stringify(repoRoot) + ";",
    'const sourceRoot = process.env.TRIO_CHECKER_SOURCE && process.env.TRIO_CHECKER_SOURCE !== "" ? process.env.TRIO_CHECKER_SOURCE : join(repoRoot, "node_modules");',
    'if (!existsSync(join(root, "package.json")) || realpathSync(root) === realpathSync(repoRoot)) process.exit(0);',
    "for (const linkRoot of browserCheckerLinkRoots(root)) {",
    "  for (const name of browserCheckersFor(linkRoot, root)) {",
    "    const source = join(sourceRoot, ...name.split('/'));",
    '    if (!checkerPresent(sourceRoot, name)) continue;',
    '    const target = join(linkRoot, "node_modules", ...name.split("/"));',
    '    if (process.argv[3] === "before") {',
    "      try {",
    "        if (lstatSync(target).isSymbolicLink() && realpathSync(target) === realpathSync(source)) unlinkSync(target);",
    "      } catch {}",
    "      continue;",
    "    }",
    '    if (process.argv[3] === "declared" && !productDeclaresBrowserChecker(root, name)) continue;',
    "    mkdirSync(dirname(target), { recursive: true });",
    "    if (productCheckerInstalled(linkRoot, name)) continue;",
    '    try { symlinkSync(realpathSync(source), target, "dir"); } catch {}',
    "  }",
    "}",
    "",
  ].join("\n"));
  const call = JSON.stringify(process.execPath) + " --experimental-strip-types " + JSON.stringify(linker) + ' "$PWD"';
  for (const { name, real } of binaries) {
    const path = join(dir, name);
    writeFileSync(path, [
      "#!/bin/sh",
      'case "$1" in',
      "  install|i|ci|add) " + call + " before ;;",
      "  *) " + call + " declared ;;",
      "esac",
      JSON.stringify(real) + ' "$@"',
      "status=$?",
      'case "$1" in',
      "  install|i|ci|add) " + call + " ;;",
      "esac",
      "exit $status",
      "",
    ].join("\n"));
    chmodSync(path, 0o755);
  }
  process.env.PATH = dir + delimiter + (process.env.PATH ?? "");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}

installWrappers();
