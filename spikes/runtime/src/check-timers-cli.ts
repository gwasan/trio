import { repoRoot, scanConstructorSources, scanTimerSources } from "./check-timers.js";
import { fileURLToPath, path, readFileSync, readdirSync } from "./scheduler.js";

const root = repoRoot(path.dirname(fileURLToPath(import.meta.url)));

function directoryExists(dir: string): boolean {
  try {
    readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/** Paths in config/scan-roots.txt. Absent file keeps the built-in apps root. */
function configuredRoots(): string[] | undefined {
  try {
    return readFileSync(path.join(root, "config", "scan-roots.txt"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
  } catch {
    return undefined;
  }
}

function scanExisting(rels: readonly string[]) {
  const present = rels.filter((rel) => directoryExists(path.join(root, rel)));
  if (present.length === 0) return scanConstructorSources(path.join(root, rels[0] ?? "apps"));
  const hits: ReturnType<typeof scanConstructorSources> = [];
  for (const rel of present) hits.push(...scanConstructorSources(path.join(root, rel)));
  return hits;
}

function teamHits() {
  const configured = configuredRoots();
  if (configured !== undefined) return scanExisting(configured);
  return scanExisting(["apps", "template/fixtures/demo/apps"]);
}

const hits = [
  ...scanTimerSources(path.join(root, "spikes/runtime/src")),
  ...teamHits(),
];
if (hits.length > 0) {
  for (const hit of hits) {
    console.error(`${hit.file}:${hit.line}:${hit.column} ${hit.text}`);
  }
  console.error(
    "Fix: timer APIs are allowed only inside function nodeSchedule in spikes/runtime/src/scheduler.ts. globalThis, global, process, window, self, eval, and Function are allowed only in that same file. Imports must be a relative path inside src or an allow-listed package. require and createRequire are refused. constructor access and Reflect are refused in runtime src and team folders. A non-literal element access is refused outside scheduler.ts. A scan root that does not exist or contains no files fails.",
  );
  throw new Error("timer scan failed");
}
