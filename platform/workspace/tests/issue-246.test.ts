import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function seedWebCheckout(prefix: string): string {
  const checkout = mkdtempSync(join(tmpdir(), prefix));
  writeFile(checkout, "package.json", JSON.stringify({ name: "web", private: true, scripts: { test: "node --test" } }) + "\n");
  writeFile(checkout, ".gitignore", "node_modules/\n.next/\n");
  writeFile(checkout, "app/page.tsx", "export default function Page() { return null; }\n");
  writeFile(checkout, "app/lookup/page.tsx", "export default function Lookup() { return null; }\n");
  writeFile(checkout, "tests/home.test.js", "import test from 'node:test';\n");
  writeFile(checkout, "tests/lookup.test.js", "import test from 'node:test';\n");
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["config", "user.name", "Trio"]);
  git(checkout, ["config", "user.email", "trio@localhost"]);
  git(checkout, ["add", "-A"]);
  git(checkout, ["commit", "-q", "-m", "seed"]);
  return checkout;
}

test("issue 246: code generation requests at least 16384 output tokens", async () => {
  const checkout = seedWebCheckout("trio-246-tokens-");
  try {
    const budgets: number[] = [];
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        budgets.push(request.maxTokens ?? 0);
        return "not a manifest";
      },
    };
    await generateProduct({ checkout, team: "team-c", title: "Add app/alerts/page.tsx", provider });
    assert.ok(budgets.length > 0);
    for (const budget of budgets) assert.ok(budget >= 16384, `maxTokens ${budget} is below 16384`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 246: builder prompt does not contradict a requested tests/*.test.ts path", async () => {
  const checkout = seedWebCheckout("trio-246-prompt-");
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
      title: "Create app/alerts/page.tsx, app/api/alerts/route.ts and tests/alerts.test.ts.",
      plan: "Write tests/alerts.test.ts with node:test.",
      provider,
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /tests\/alerts\.test\.ts/);
    assert.doesNotMatch(prompt, /write plain JavaScript tests under tests\/\*\.test\.js/);
    assert.doesNotMatch(prompt, /Place automated tests in tests\/\*\.test\.js/);
    assert.match(prompt, /write the test at that exact path, including its extension/);
    assert.match(prompt, /\.test\.ts tests when it uses \.test\.ts/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 246: server startup timeouts add a startup repair hint", () => {
  const started = repairHints("not ok 1 - alerts API and page work with mock backend\n  error: 'Next.js did not start'");
  assert.ok(started.some((hint) => /at least 15 seconds for server startup/.test(hint)));
  const refused = repairHints("Error: connect ECONNREFUSED 127.0.0.1:41234");
  assert.ok(refused.some((hint) => /at least 15 seconds for server startup/.test(hint)));
  assert.equal(repairHints("AssertionError: expected 200").some((hint) => /server startup/.test(hint)), false);
});

test("issue 246: a failed generation removes empty untracked directories and returns to clean main", async () => {
  const checkout = seedWebCheckout("trio-246-clean-");
  try {
    git(checkout, ["checkout", "-q", "-b", "trio/team-c/1196893004f6"]);
    writeFile(checkout, "node_modules/next/package.json", "{}\n");
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete() {
        mkdirSync(join(checkout, "app/alerts"), { recursive: true });
        mkdirSync(join(checkout, "app/api/alerts"), { recursive: true });
        writeFile(checkout, "tests/alerts.test.js", "import test from 'node:test';\n");
        return "not a manifest";
      },
    };
    const result = await generateProduct({
      checkout,
      team: "team-c",
      title: "Create app/alerts/page.tsx, app/api/alerts/route.ts and tests/alerts.test.ts.",
      provider,
    });
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(checkout, "app/alerts")), false);
    assert.equal(existsSync(join(checkout, "app/api/alerts")), false);
    assert.equal(existsSync(join(checkout, "tests/alerts.test.js")), false);
    assert.equal(existsSync(join(checkout, "node_modules/next/package.json")), true);
    assert.equal(git(checkout, ["branch", "--show-current"]), "main");
    assert.equal(git(checkout, ["status", "--porcelain"]), "");
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), git(checkout, ["rev-parse", "main"]));
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
