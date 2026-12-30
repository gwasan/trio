import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

function say(fd, line) {
  writeSync(fd, line + "\n");
}

const backup = argument("--backup");
const smokeArgs = process.argv.slice(2).filter((arg, index, all) => arg !== "--backup" && all[index - 1] !== "--backup");
const smoke = spawnSync(process.execPath, [new URL("./smoke-run.mjs", import.meta.url).pathname, ...smokeArgs], { encoding: "utf8", env: process.env });
say(1, String(smoke.stdout ?? "").trimEnd());
if (smoke.status === 0) {
  say(1, "post-deploy smoke passed");
  process.exit(0);
}
say(2, String(smoke.stderr ?? "").trimEnd());
say(2, "Fix: post-deploy smoke failed.");
if (backup === "" || !existsSync(join(backup, "restore.sh"))) {
  say(2, "Fix: no pre-deploy backup with restore.sh was given, so nothing was restored.");
  process.exit(1);
}
const restore = spawnSync("sh", [join(backup, "restore.sh"), backup], { encoding: "utf8", env: process.env });
say(1, String(restore.stdout ?? "").trimEnd());
if (restore.status === 0) {
  say(2, "Restored the pre-deploy backup (portal image and config) from " + backup + ".");
} else {
  say(2, "Fix: restoring the pre-deploy backup failed. " + String(restore.stderr ?? "").trimEnd());
}
process.exit(1);
