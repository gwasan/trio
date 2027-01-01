import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, OPENCODE_BUILDER_RULES } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

const provider: ModelProvider = {
  id: "openai-compatible",
  modelId: "stub-engineer",
  async complete() {
    return "";
  },
};

async function capturedPrompt(driver: "opencode" | "tool-loop"): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "trio-276-prompt-"));
  const previous = {
    driver: process.env.TRIO_BUILDER_DRIVER,
    bin: process.env.TRIO_OPENCODE_BIN,
    record: process.env.RECORD_PATH,
  };
  try {
    const checkout = join(root, "checkout");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(checkout);
    writeFileSync(join(checkout, "README.md"), "sample\n");
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "sample", scripts: { test: "node --test" } }) + "\n");
    const recordPath = join(root, "prompt.txt");
    const bin = join(root, "fake-opencode.mjs");
    writeFileSync(
      bin,
      [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs";',
        "appendFileSync(process.env.RECORD_PATH, process.argv.slice(2).join(\"\\n\"));",
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    process.env.TRIO_BUILDER_DRIVER = driver;
    process.env.TRIO_OPENCODE_BIN = bin;
    process.env.RECORD_PATH = recordPath;
    await generateProduct({
      checkout,
      team: "alpha",
      title: "Build a customer home page",
      provider,
      dataDir: join(root, "data"),
    });
    return existsSync(recordPath) ? readFileSync(recordPath, "utf8") : "";
  } finally {
    if (previous.driver === undefined) delete process.env.TRIO_BUILDER_DRIVER;
    else process.env.TRIO_BUILDER_DRIVER = previous.driver;
    if (previous.bin === undefined) delete process.env.TRIO_OPENCODE_BIN;
    else process.env.TRIO_OPENCODE_BIN = previous.bin;
    if (previous.record === undefined) delete process.env.RECORD_PATH;
    else process.env.RECORD_PATH = previous.record;
    rmSync(root, { recursive: true, force: true });
  }
}

test("#276 the OpenCode builder prompt carries the port, form, and self-check gate rules", async () => {
  const prompt = await capturedPrompt("opencode");
  assert.notEqual(prompt, "");
  for (const rule of OPENCODE_BUILDER_RULES) assert.equal(prompt.includes(rule), true, rule);
  assert.match(prompt, /Never bind port 8080/);
  assert.match(prompt, /ephemeral port 0/);
  assert.match(prompt, /Write ZERO code comments/);
  assert.match(prompt, /Every HTML <form> on any rendered route must be wired to a real handler/);
  assert.match(prompt, /dead form whose submission leaves the page text unchanged/);
  assert.match(prompt, /Before finishing your turn, run npm run build, npm test, and node scripts\/trio-product-gate\.mjs/);
  assert.match(prompt, /fix every Fix: error/);
});
