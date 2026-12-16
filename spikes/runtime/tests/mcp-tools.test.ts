import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadMcpTools, mcpServersFor } from "../src/tools/mcp.js";

const serverPath = fileURLToPath(new URL("../../tests/fixtures/mcp-stdio-server.mjs", import.meta.url));

test("tools config is per agent and rejects a raw env value", () => {
  const tools = {
    chief_of_staff: [{ name: "echo", command: "node", args: ["server.mjs"] }],
    tester: [{ name: "remote", url: "http://127.0.0.1:9/mcp" }],
  };
  const stdio = mcpServersFor(tools, "chief_of_staff")[0];
  assert.ok(stdio && "command" in stdio);
  assert.equal(stdio.command, "node");
  assert.deepEqual(mcpServersFor(tools, "engineer"), []);
  const http = mcpServersFor(tools, "tester")[0];
  assert.ok(http && "url" in http);
  assert.equal(http.url, "http://127.0.0.1:9/mcp");
  assert.deepEqual(mcpServersFor([], "chief_of_staff"), []);
  assert.throws(
    () =>
      mcpServersFor(
        { engineer: [{ name: "leak", command: "node", env: { TOKEN: "sk-live" } }] },
        "engineer",
      ),
    /env:NAME/,
  );
});

test("a configured stdio Model Context Protocol server lists a tool and calls it", async () => {
  const loaded = await loadMcpTools([
    { name: "tiny", command: process.execPath, args: [serverPath] },
  ]);
  try {
    assert.ok(loaded.tools.some((tool) => tool.server === "tiny" && tool.name === "ping"));
    assert.equal(await loaded.call("ping", { token: "gate" }), "pong:gate");
  } finally {
    await loaded.close();
  }
});
