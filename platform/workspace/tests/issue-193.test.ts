import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { start } from "../../portal/src/server.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { CHARTER_SLOTS } from "../src/charter.ts";
import { renderStack } from "../../../template/app/deploy/app-stack.mjs";

const demo = join(repoRoot(import.meta.url), "template/fixtures/demo");

test("generated stack.compose.yaml mounts the whole /var/lib/trio data directory", () => {
  const rendered = renderStack({
    appName: "trio-app",
    teams: ["team-a"],
    host: "13-55-44-133.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
  });
  assert.equal(rendered.compose.includes("/var/lib/trio:/var/lib/trio"), true);
  assert.equal(rendered.compose.includes("/var/lib/trio/passwords.json:/run/trio/passwords.json:ro"), true);
});

test("portal startup seeds unset charter placeholders once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-193-charter-"));
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  const server = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  try {
    const memory = openWorkspaceMemory({ dataDir: dir });
    try {
      const first = memory.listNodes({ status: "active", pageSize: 100 }).items;
      for (const slot of CHARTER_SLOTS) {
        const node = first.find((item) => item.nodeKey === slot.nodeKey);
        assert.equal(node?.content, "unset");
      }
    } finally {
      memory.close();
    }
  } finally {
    server.close();
    await once(server, "close");
  }

  const again = start(0, { root: demo, secretsFile: secrets, dataDir: dir });
  await once(again, "listening");
  try {
    const memory = openWorkspaceMemory({ dataDir: dir });
    try {
      const nodes = memory.listNodes({ status: "active", pageSize: 100 }).items.filter((item) =>
        CHARTER_SLOTS.some((slot) => slot.nodeKey === item.nodeKey),
      );
      assert.equal(nodes.length, CHARTER_SLOTS.length);
    } finally {
      memory.close();
    }
  } finally {
    again.close();
    await once(again, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});
