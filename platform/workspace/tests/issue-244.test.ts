import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, requestedFilePaths } from "../src/generate.ts";
import { draftEngineeringBrief } from "../src/planning.ts";
import { indexRepository } from "../src/repo-index.ts";
import "./fixture-browser-checkers.ts";

function writeFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function git(root: string, args: string[]): void {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("issue 244: requested file paths ignore historical chat when only the goal and plan are passed", () => {
  const goal = "Add three new files: app/alerts/page.tsx, app/api/alerts/route.ts, and tests/alerts.test.ts.";
  const plan = "Work in app/alerts/page.tsx, app/api/alerts/route.ts, tests/alerts.test.ts.";
  const history = [
    "Build app/alerts/page.tsx and app/api/v1/alerts/route.ts.",
    "The web route should be app/api/alerts/route.ts, not app/api/v1/alerts/route.ts.",
    "Keep app/lookup/page.tsx and app/api/v1/lookup/route.ts working.",
  ].join("\n");
  assert.deepEqual(requestedFilePaths([goal, plan].join("\n")), [
    "app/alerts/page.tsx",
    "app/api/alerts/route.ts",
    "tests/alerts.test.ts",
  ]);
  assert.equal(requestedFilePaths([goal, plan, history].join("\n")).includes("app/api/v1/alerts/route.ts"), false);
});

test("issue 244: requested file paths ignore negated mentions", () => {
  assert.deepEqual(
    requestedFilePaths("use app/api/alerts/route.ts, not app/api/v1/alerts/route.ts"),
    ["app/api/alerts/route.ts"],
  );
  assert.deepEqual(
    requestedFilePaths("write app/api/alerts/route.ts instead of app/api/v1/alerts/route.ts"),
    ["app/api/alerts/route.ts"],
  );
  assert.deepEqual(
    requestedFilePaths("write app/api/alerts/route.ts rather than app/api/v1/alerts/route.ts"),
    ["app/api/alerts/route.ts"],
  );
  assert.deepEqual(
    requestedFilePaths("use app/api/alerts/route.ts and do not touch app/lookup/page.tsx"),
    ["app/api/alerts/route.ts"],
  );
  assert.deepEqual(
    requestedFilePaths("use app/api/alerts/route.ts and don't edit app/lookup/page.tsx"),
    ["app/api/alerts/route.ts"],
  );
});

test("issue 244: pickFiles excludes build artefacts and includes new requested paths", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-244-plan-"));
  try {
    writeFile(checkout, "package.json", '{"name":"web","private":true}\n');
    writeFile(checkout, "app/lookup/page.tsx", "export default function Lookup() { return null; }\n");
    writeFile(checkout, "app/api/v1/lookup/route.ts", "export async function GET() { return Response.json({}); }\n");
    writeFile(checkout, "tests/lookup.test.js", "import test from 'node:test';\n");
    writeFile(checkout, "tests/home.test.js", "import test from 'node:test';\n");
    writeFile(checkout, "tsconfig.tsbuildinfo", "{}\n");
    writeFile(checkout, ".next/cache.txt", "cache\n");
    const index = indexRepository(checkout);
    const goal =
      "Build the Status notices web page. Add three new files: app/alerts/page.tsx, app/api/alerts/route.ts, and tests/alerts.test.ts. Keep lookup working.";
    const brief = draftEngineeringBrief({ request: goal, index });
    assert.equal(brief.files.includes("tsconfig.tsbuildinfo"), false);
    assert.equal(brief.files.some((file) => file.includes(".next/")), false);
    assert.equal(brief.files.includes("app/alerts/page.tsx"), true);
    assert.equal(brief.files.includes("app/api/alerts/route.ts"), true);
    assert.equal(brief.files.includes("tests/alerts.test.ts"), true);
    assert.match(brief.briefText, /app\/alerts\/page\.tsx/);
    assert.match(brief.briefText, /app\/api\/alerts\/route\.ts/);
    assert.match(brief.briefText, /tests\/alerts\.test\.ts/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 244: a failed generation restores a staged tsconfig.tsbuildinfo deletion", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-244-clean-"));
  try {
    writeFile(checkout, "package.json", JSON.stringify({ name: "web", private: true, scripts: { test: "node --test" } }) + "\n");
    writeFile(checkout, "tsconfig.tsbuildinfo", "{\"version\":\"1\"}\n");
    writeFile(checkout, "app/page.tsx", "export default function Page() { return null; }\n");
    git(checkout, ["init", "-q"]);
    git(checkout, ["config", "user.name", "Trio"]);
    git(checkout, ["config", "user.email", "trio@localhost"]);
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-q", "-m", "seed"]);
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete() {
        return "not a manifest";
      },
    };
    const result = await generateProduct({
      checkout,
      team: "team-c",
      title: "Add app/alerts/page.tsx",
      plan: "Add app/alerts/page.tsx",
      requirements: "Earlier run asked for app/api/v1/alerts/route.ts",
      provider,
    });
    assert.equal(result.ok, false);
    const status = spawnSync("git", ["-C", checkout, "status", "--porcelain"], { encoding: "utf8" });
    assert.equal(status.status, 0);
    assert.doesNotMatch(status.stdout, /tsconfig\.tsbuildinfo/);
    const cached = spawnSync("git", ["-C", checkout, "ls-files", "--cached", "tsconfig.tsbuildinfo"], { encoding: "utf8" });
    assert.match(cached.stdout, /tsconfig\.tsbuildinfo/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 244: builder prompt tells the builder to use built-in Node fetch", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-244-prompt-"));
  try {
    writeFile(checkout, "package.json", JSON.stringify({ name: "web", private: true, scripts: { test: "node --test" } }) + "\n");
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
      title: "Add app/alerts/page.tsx",
      provider,
    });
    assert.match(prompts[0] ?? "", /Use built-in Node fetch \(Node 22\+\) and never import uninstalled packages such as node-fetch\./);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
