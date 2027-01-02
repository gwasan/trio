import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { capRepairExcerpt, generateProduct, repairHints } from "../src/generate.ts";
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
  writeFile(checkout, "tests/home.test.js", "import test from 'node:test';\n");
  git(checkout, ["init", "-q", "-b", "main"]);
  git(checkout, ["config", "user.name", "Trio"]);
  git(checkout, ["config", "user.email", "trio@localhost"]);
  git(checkout, ["add", "-A"]);
  git(checkout, ["commit", "-q", "-m", "seed"]);
  return checkout;
}

test("issue 248: builder prompt includes force-dynamic guidance for Next.js API routes", async () => {
  const checkout = seedNextCheckout("trio-248-prompt-");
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
      plan: "Write app/api/alerts/route.ts with GET and POST handlers.",
      provider,
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /force-dynamic/);
    assert.match(prompt, /app\/api\/\*\*\/route\.ts/);
    assert.match(prompt, /typed module-level const/);
    assert.match(prompt, /globalThis/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 248: typeof globalThis and no-explicit-any errors trigger the typed-state repair hint", () => {
  const globalThisError =
    "Type error: Element implicitly has an 'any' type because type 'typeof globalThis' has no index signature.";
  const anyError = "12:27  Error: Unexpected any. Specify a different type.  @typescript-eslint/no-explicit-any";
  for (const output of [globalThisError, anyError]) {
    const hints = repairHints(output).join("\n");
    assert.match(hints, /typed module-level const/);
    assert.match(hints, /globalThis or as any/);
    assert.match(hints, /force-dynamic/);
  }
  assert.equal(repairHints("ok 1 passing").some((hint) => hint.includes("typed module-level const")), false);
});

test("issue 248: assertion failure after POST then GET on an API route adds the force-dynamic repair hint", () => {
  const output = [
    "not ok 1 - alerts API and page work",
    "AssertionError",
    "ERR_ASSERTION",
    "assert.ok(after.some((a) => a.org === \"Test Org\"))",
    "const posted = await fetch(\"http://127.0.0.1:1/api/alerts\", { method: \"POST\" });",
    "const after = await fetch(\"http://127.0.0.1:1/api/alerts\");",
    "GET /api/alerts",
  ].join("\n");
  const hints = repairHints(output).join("\n");
  assert.match(hints, /force-dynamic/);
  assert.match(hints, /statically cached/);
});

test("issue 248: repair excerpts keep the relevant error tail within 1200 characters", () => {
  const head = "HEAD-MARKER " + "passing noise ".repeat(200);
  const tail = "AssertionError: posted alert missing from GET /api/alerts";
  const capped = capRepairExcerpt(`${head}\n${tail}`);
  assert.equal(capped.length <= 1200, true);
  assert.equal(capped.includes(tail), true);
  assert.equal(capped.includes("HEAD-MARKER"), false);
  assert.equal(capRepairExcerpt("short failure"), "short failure");
});
