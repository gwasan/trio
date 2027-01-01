import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export async function loadLintModule(packageDir: string): Promise<unknown> {
  const resolved = spawnSync(process.execPath, ["-p", "require.resolve(process.argv[1])", packageDir], { encoding: "utf8" });
  if (resolved.status !== 0) throw new Error("Lint module could not be resolved: " + packageDir + "\n" + resolved.stderr);
  const loaded = (await import(pathToFileURL(resolved.stdout.trim()).href)) as { default?: unknown };
  return loaded.default ?? loaded;
}
