import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelCompletion, ModelProvider, ModelRequest } from "../../model-provider/src/index.ts";
import { generateProduct, repairHints, untrackLegacyBuildArtefacts } from "../src/generate.ts";
import { generateProductRepo } from "../src/generate-products.ts";
import { committedBuildArtefactProblems } from "../src/product-gate.ts";
import "./fixture-browser-checkers.ts";

function git(cwd: string, args: readonly string[]): string {
  const ran = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost" },
  });
  assert.equal(ran.status, 0, "git " + args.join(" ") + ": " + ran.stderr);
  return String(ran.stdout).trim();
}

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function nextCheckout(prefix: string): string {
  const checkout = mkdtempSync(join(tmpdir(), prefix));
  writeCheckoutFile(checkout, "package.json", JSON.stringify({ name: "alerts-web", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeCheckoutFile(checkout, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1\nCMD [\"npm\", \"start\"]\n");
  writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Alerts</main>; }\n");
  return checkout;
}

function delimited(files: readonly { path: string; content: string }[]): string {
  return [
    "SUMMARY: Add alerts.",
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => ["<<<FILE: " + file.path + ">>>", file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

function failingTest(message: string): string {
  return ['import { test } from "node:test";', "", 'test("alerts", () => {', "  console.error(" + JSON.stringify(message) + ");", "  process.exitCode = 1;", "});", ""].join("\n");
}

type Recorder = { prompts: string[]; provider: ModelProvider };

function recorder(replies: readonly ModelCompletion[]): Recorder {
  const prompts: string[] = [];
  const next = (request: ModelRequest): ModelCompletion => {
    prompts.push(request.message);
    return replies[Math.min(prompts.length - 1, replies.length - 1)] ?? { text: "" };
  };
  return {
    prompts,
    provider: {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        return next(request).text;
      },
      async completeDetailed(request) {
        return next(request);
      },
    },
  };
}

test("issue 240: the Next.js engineer prompt asks for runtime tests and bans eslint-disable comments", async () => {
  const checkout = nextCheckout("trio-240-prompt-");
  try {
    const rec = recorder([{ text: "not a manifest" }]);
    await generateProduct({ checkout, team: "team-c", title: "Add alerts page", stack: "nextjs", provider: rec.provider });
    const prompt = rec.prompts[0] ?? "";
    assert.notEqual(prompt, "");
    assert.doesNotMatch(prompt, /inspect contract and source files/i);
    assert.doesNotMatch(prompt, /same way the existing tests\/\*\.test\.js sample does/i);
    assert.match(prompt, /NEVER add eslint-disable comments/);
    assert.match(prompt, /even when the comment includes a URL/);
    assert.match(prompt, /Write real runtime node:test tests/);
    assert.match(prompt, /NEVER import a Next\.js App Router route\.ts or page\.tsx directly from plain node --test/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 240: an unclosed FILE block sends the END_FILE hint, the stopReason, and the reply tail to the retry", async () => {
  const checkout = nextCheckout("trio-240-unclosed-");
  try {
    const truncated = [
      "SUMMARY: Add alerts.",
      "TEST_COMMAND: npm test",
      "DOCKERFILE_PATH: Dockerfile",
      "",
      "<<<FILE: app/alerts/page.tsx>>>",
      "export default function Page() { return <main>Alerts list</main>; }",
      "const tailMarker240 = true;",
    ].join("\n");
    const rec = recorder([{ text: truncated, stopReason: "max_tokens" }, { text: "still not a manifest" }]);
    const result = await generateProduct({ checkout, team: "team-c", title: "Add alerts page", stack: "nextjs", provider: rec.provider });
    assert.equal(result.ok, false);
    assert.ok(rec.prompts.length >= 2);
    const retry = rec.prompts[1] ?? "";
    assert.match(retry, /Previous reply was cut off or missed <<<END_FILE>>>\. Keep files concise and close every <<<FILE:\.\.\.>>> block with <<<END_FILE>>>\./);
    assert.match(retry, /Model stopReason: max_tokens/);
    assert.match(retry, /Previous reply tail:/);
    assert.match(retry, /const tailMarker240 = true;/);
    assert.match(result.detail, /Model stopReason: max_tokens/);
    assert.match(result.detail, /const tailMarker240 = true;/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 240: repair hints cover an unused request parameter and App Router imports from node --test", async () => {
  const unused = repairHints("/app/api/v1/alerts/route.ts\n  1:35  error  'request' is defined but never used  @typescript-eslint/no-unused-vars");
  assert.equal(unused.some((hint) => /export async function GET\(\)/.test(hint) && /unused NextRequest import/.test(hint)), true);
  const unusedImport = repairHints("app/api/v1/alerts/route.ts:1:10  error  'NextRequest' is defined but never used");
  assert.equal(unusedImport.some((hint) => /export async function GET\(\)/.test(hint)), true);
  const missing = repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/app/api/v1/alerts/route' imported from /work/tests/alerts.test.ts");
  assert.equal(missing.some((hint) => /do not directly import/.test(hint) && /npm start/.test(hint)), true);
  assert.equal(repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '../dist/alerts.js'").some((hint) => /do not directly import/.test(hint)), false);
  assert.equal(repairHints("error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any").some((hint) => /replace every any/.test(hint)), true);

  const checkout = nextCheckout("trio-240-runtime-");
  try {
    const rec = recorder([
      { text: delimited([{ path: "tests/alerts.test.js", content: failingTest("'request' is defined but never used  @typescript-eslint/no-unused-vars") }]) },
      { text: delimited([{ path: "tests/alerts.test.js", content: failingTest("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/app/api/v1/alerts/route' imported from /work/tests/alerts.test.ts") }]) },
      { text: "not a manifest" },
    ]);
    await generateProduct({ checkout, team: "team-c", title: "Add alerts page", stack: "nextjs", provider: rec.provider });
    assert.ok(rec.prompts.length >= 3, rec.prompts.join("\n=====\n"));
    assert.match(rec.prompts[1] ?? "", /declare it with no parameter, for example export async function GET\(\)/);
    assert.match(rec.prompts[2] ?? "", /do not directly import \.ts\/\.tsx Next\.js App Router route or page files from node --test/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 240: a legacy repo that tracks tsconfig.tsbuildinfo is untracked and passes the build-artefact gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-240-legacy-"));
  try {
    generateProductRepo(dir, { name: "alerts", repo: "example/alerts", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "." });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    writeFileSync(join(dir, "tsconfig.tsbuildinfo"), "{}");
    mkdirSync(join(dir, ".next"), { recursive: true });
    writeFileSync(join(dir, ".next/build-manifest.json"), "{}");
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["add", "-A"]);
    git(dir, ["add", "-f", "tsconfig.tsbuildinfo", ".next/build-manifest.json"]);
    git(dir, ["commit", "-q", "-m", "legacy"]);
    assert.equal(committedBuildArtefactProblems(dir).length > 0, true);

    const removed = untrackLegacyBuildArtefacts(dir);
    assert.deepEqual([...removed].sort(), [".next/build-manifest.json", "tsconfig.tsbuildinfo"]);
    const tracked = git(dir, ["ls-files", "--cached"]);
    assert.doesNotMatch(tracked, /tsbuildinfo/);
    assert.doesNotMatch(tracked, /\.next\//);
    const ignore = readFileSync(join(dir, ".gitignore"), "utf8");
    assert.match(ignore, /^\*\.tsbuildinfo$/m);
    assert.match(ignore, /^\.next\/$/m);
    assert.equal(existsSync(join(dir, "tsconfig.tsbuildinfo")), true);
    assert.deepEqual(committedBuildArtefactProblems(dir), []);
    git(dir, ["add", "-A"]);
    assert.doesNotMatch(git(dir, ["ls-files", "--cached"]), /tsbuildinfo|\.next\//);
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: dir, encoding: "utf8", timeout: 110_000 });
    const out = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.doesNotMatch(out, /is a committed build artefact/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
