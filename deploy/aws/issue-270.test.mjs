import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("agent images install the OpenCode command line and select the opencode builder driver", () => {
  for (const file of ["deploy/aws/agent.Dockerfile", "template/app/deploy/agent.Dockerfile", "deploy/runtime/Dockerfile"]) {
    const text = readFileSync(join(root, file), "utf8");
    assert.match(text, /npm install -g opencode-ai@\d+\.\d+\.\d+/);
    assert.match(text, /^ENV TRIO_BUILDER_DRIVER=opencode$/m);
    assert.equal(text.indexOf("opencode-ai") < text.indexOf("USER node"), true, file);
  }
});
