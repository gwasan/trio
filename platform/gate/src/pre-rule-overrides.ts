import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function preRuleOverrideAllows(root: string, sha: string): boolean {
  const dir = join(root, "docs", "decisions");
  if (!existsSync(dir)) return false;
  const override = new RegExp("^Attribution override: " + sha + "[ \\t]+\\S", "m");
  for (const name of readdirSync(dir)) {
    if (!/^\d{4}-.+\.md$/.test(name)) continue;
    const text = readFileSync(join(dir, name), "utf8");
    if (!/^## Date\s*\n\s*\d{4}-\d{2}-\d{2}\s*$/m.test(text)) continue;
    if (override.test(text)) return true;
  }
  return false;
}
