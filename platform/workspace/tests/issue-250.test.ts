import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, repairHints } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

function writeFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function seedNextCheckout(prefix: string): string {
  const checkout = mkdtempSync(join(tmpdir(), prefix));
  writeFile(
    checkout,
    "package.json",
    JSON.stringify({
      name: "web",
      private: true,
      dependencies: { next: "15.5.9" },
      scripts: { test: "node --test" },
    }) + "\n",
  );
  writeFile(checkout, ".gitignore", "node_modules/\n.next/\n");
  writeFile(checkout, "app/page.tsx", "export default function Page() { return null; }\n");
  writeFile(checkout, "tests/lookup.test.js", "const test = require('node:test');\n");
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["config", "user.name", "Trio"]);
  git(checkout, ["config", "user.email", "trio@localhost"]);
  git(checkout, ["add", "-A"]);
  git(checkout, ["commit", "-q", "-m", "seed"]);
  return checkout;
}

test("issue 250: Next.js builder prompt reuses one already-built Next.js server per test file", async () => {
  const checkout = seedNextCheckout("trio-250-prompt-");
  try {
    const prompts: string[] = [];
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        prompts.push(request.message);
        return "not a manifest";
      },
    };
    await generateProduct({
      checkout,
      team: "team-c",
      title: "Create app/alerts/page.tsx, app/api/alerts/route.ts and tests/alerts.test.js.",
      plan: "Write tests/alerts.test.js against a started Next.js server.",
      provider,
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /node_modules\/next\/dist\/bin\/next/);
    assert.match(prompt, /one already-built/);
    assert.match(prompt, /Never use `next dev`/);
    assert.match(prompt, /30 seconds/);
    assert.match(prompt, /after\(\) or finally/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 250: Server start timeout adds the single next start repair hint", () => {
  const timeout = repairHints("error: 'Server start timeout'").join("\n");
  assert.match(timeout, /node_modules\/next\/dist\/bin\/next/);
  assert.match(timeout, /once per test file/);
  assert.match(timeout, /not `next dev`/);
  assert.match(timeout, /30 seconds/);
  const missed = repairHints("error: 'Next.js did not start'").join("\n");
  assert.match(missed, /node_modules\/next\/dist\/bin\/next/);
  assert.match(missed, /30 seconds/);
});
