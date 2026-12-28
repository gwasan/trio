import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("#276 portal image installs procps so pkill and ps are available", () => {
  const text = readFileSync(join(root, "template/app/deploy/portal.Dockerfile"), "utf8");
  assert.match(text, /apt-get install -y --no-install-recommends[^\n]*\bprocps\b/);
});
