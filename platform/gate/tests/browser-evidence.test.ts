import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import {
  browserEvidenceProblems,
  evidenceMagic,
  repoBrowserEvidenceProblems,
  screenChecksIn,
  type EvidenceFile,
} from "../src/check-browser.ts";
import { mcpSnapshotProblems } from "../src/check-mcp-snapshot.ts";
import { McpStepError, runMcpAcceptance } from "../src/run-mcp.ts";
import { browserDriverArgs, browserDriverFromYaml, runBrowserEvidence } from "../src/run-playwright.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const head = "a".repeat(40);
const other = "b".repeat(40);
const check = { id: "AC1", spec: "specs/payments/payments-20261217-02.md" };

function passedReport(): unknown {
  return {
    suites: [
      {
        specs: [{ title: "AC1", tests: [{ results: [{ status: "passed" }] }] }],
        suites: [],
      },
    ],
  };
}

function files(sha: string): EvidenceFile[] {
  return [
    { path: `test-results/${sha}/AC1-${sha}.png`, bytes: 12, magic: "png" },
    { path: `test-results/${sha}/AC1-${sha}.zip`, bytes: 40, magic: "zip" },
  ];
}

test("screen evidence for the head commit passes", () => {
  assert.deepEqual(
    browserEvidenceProblems({ head, checks: [check], report: passedReport(), files: files(head) }),
    [],
  );
});

test("a missing screenshot fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [{ path: `test-results/${head}/AC1-${head}.zip`, bytes: 40, magic: "zip" }],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 has no screenshot/);
  assert.doesNotMatch(problems, /no trace/);
  assert.doesNotMatch(problems, /no passing Playwright test/);
});

test("a missing trace fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [{ path: `test-results/${head}/AC1-${head}.png`, bytes: 12, magic: "png" }],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 has no trace/);
  assert.doesNotMatch(problems, /no screenshot/);
});

test("a wrong SHA fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: files(other),
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, new RegExp(`names commit ${other}, not ${head}`));
  assert.match(problems, /screenshot/);
  assert.match(problems, /trace/);
});

test("a missing test for a check id fails", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: {
      suites: [{ specs: [{ title: "AC1", tests: [{ results: [{ status: "failed" }] }] }], suites: [] }],
    },
    files: files(head),
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1 in specs\/payments\/payments-20261217-02\.md has no passing Playwright test/);
});

test("a fenced example is not a screen-facing check", () => {
  const text = "```markdown\n- { number: 1, says: \"shown\", screen: true }\n```\n";
  assert.deepEqual(screenChecksIn(text, "specs/payments/example.md").checks, []);
});

test("the payments spec marks AC1 screen-facing", () => {
  const spec = "template/fixtures/demo/specs/payments/payments-20261217-02.md";
  const parsed = screenChecksIn(readFileSync(join(root, spec), "utf8"), spec);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.checks, [
    {
      id: "AC1",
      spec,
      path: "/team/payments",
      see: [
        { kind: "role", role: "heading", name: "Payments" },
        { kind: "role", role: "cell", name: "pay_test_1001" },
        { kind: "text", text: "Test fare, harbour ferry" },
        { kind: "text", text: "AUD 25.00" },
        { kind: "role", role: "heading", name: "payments workspace" },
        { kind: "role", role: "complementary", name: "Chat with the chief of staff" },
        { kind: "text", text: "Message the chief of staff for payments." },
      ],
    },
  ]);
});

test("playwright keeps screenshots and traces for the commit", () => {
  const config = readFileSync(join(root, "playwright.config.ts"), "utf8");
  assert.match(config, /screenshot:\s*"on"/);
  assert.match(config, /trace:\s*"on"/);
  assert.match(config, /test-results\/\$\{sha\}/);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.match(workflow, /contents:\s*read/);
  assert.match(workflow, /pull-requests:\s*read/);
  assert.doesNotMatch(workflow, /actions:\s*write/);
  assert.doesNotMatch(workflow, /contents:\s*write/);
  assert.match(workflow, /upload-artifact@v4/);
  assert.match(workflow, /path:\s*test-results\//);
  assert.match(workflow, /playwright-mcp:/);
  assert.match(workflow, /pnpm test:smoke:mcp/);
  assert.match(workflow, /Check mcp snapshot/);
  assert.match(workflow, /check-mcp-snapshot\.ts/);
  assert.match(workflow, /require the status checks named gate and playwright-mcp/);
  const required = readFileSync(join(root, "scripts/required-status-checks.sh"), "utf8");
  assert.match(required, /checks\[\]\[context\]=gate\b/);
  assert.match(required, /checks\[\]\[context\]=playwright-mcp\b/);
  const readme = readFileSync(join(root, "README.md"), "utf8");
  assert.match(readme, /Require the `gate` and `playwright-mcp` status checks on `main`/);
});

test("evidence with no magic value is rejected", () => {
  const name = `AC1-${head}.png`;
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [
      { path: `test-results/${head}/${name}`, bytes: 12 },
      { path: `test-results/${head}/AC1-${head}.zip`, bytes: 40, magic: "zip" },
    ],
  });
  assert.ok(problems.some((problem) => problem.includes(name) && problem.includes("magic")));
});

const hexDigit = fc.constantFrom(..."0123456789abcdef");

test("any non-empty evidence file without magic is rejected", () => {
  const options = { seed: 20261216, numRuns: 100 };
  assert.equal(options.seed, 20261216);
  assert.ok(options.numRuns >= 100);
  fc.assert(
    fc.property(
      fc.constantFrom("png" as const, "zip" as const),
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.array(hexDigit, { minLength: 40, maxLength: 40 }),
      (extension, bytes, shaChars) => {
        const sha = shaChars.join("");
        const other = extension === "png" ? "zip" : "png";
        const name = `AC1-${sha}.${extension}`;
        const problems = browserEvidenceProblems({
          head: sha,
          checks: [check],
          report: passedReport(),
          files: [
            { path: `test-results/${sha}/${name}`, bytes },
            { path: `test-results/${sha}/AC1-${sha}.${other}`, bytes, magic: other },
          ],
        });
        return problems.some((problem) => problem.includes(name) && problem.includes("magic"));
      },
    ),
    options,
  );
});

test("png and zip magic bytes reject a text file", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  assert.equal(evidenceMagic(png), "png");
  assert.equal(evidenceMagic(zip), "zip");
  assert.equal(evidenceMagic(Buffer.from("this is text\n")), "other");
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [
      { path: `test-results/${head}/AC1-${head}.png`, bytes: 13, magic: "other" },
      { path: `test-results/${head}/AC1-${head}.zip`, bytes: 4, magic: "zip" },
    ],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /AC1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\.png is not a PNG file/);
  assert.doesNotMatch(problems, /no trace/);
});

test("a text file named .zip fails the magic check", () => {
  const problems = browserEvidenceProblems({
    head,
    checks: [check],
    report: passedReport(),
    files: [
      { path: `test-results/${head}/AC1-${head}.png`, bytes: 8, magic: "png" },
      { path: `test-results/${head}/AC1-${head}.zip`, bytes: 12, magic: "other" },
    ],
  }).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /is not a zip file/);
  assert.doesNotMatch(problems, /no screenshot/);
});

test("browser.driver changes which driver runs", () => {
  const dir = createTempDir("trio-driver-");
  mkdirSync(join(dir, "config"), { recursive: true });
  const seen: string[] = [];
  const runners = {
    playwright: () => {
      seen.push("playwright");
      return { status: 0, output: "" };
    },
    "playwright-mcp": () => {
      seen.push("playwright-mcp");
      return { status: 0, output: "" };
    },
  };
  writeFileSync(join(dir, "config/base.yaml"), "browser:\n  driver: playwright\n");
  runBrowserEvidence(dir, runners);
  writeFileSync(join(dir, "config/base.yaml"), "browser:\n  driver: playwright-mcp\n");
  runBrowserEvidence(dir, runners);
  assert.deepEqual(seen, ["playwright", "playwright-mcp"]);
  const playwright = browserDriverArgs("playwright", dir);
  const mcp = browserDriverArgs("playwright-mcp", dir);
  assert.deepEqual(playwright, ["pnpm", "exec", "playwright", "test"]);
  assert.match(mcp.join(" "), /run-mcp\.ts/);
  assert.doesNotMatch(mcp.join(" "), /playwright test/);
  const source = readFileSync(join(root, "platform/gate/src/run-mcp.ts"), "utf8");
  assert.match(source, /from "@playwright\/mcp"/);
  assert.match(source, /browser_take_screenshot/);
  assert.match(source, /browser_snapshot/);
  assert.doesNotMatch(source, /copyFileSync/);
  assert.doesNotMatch(source, /pay_test_1001/);
  const steps = readFileSync(join(root, "packages/cli/src/gate-steps.ts"), "utf8");
  assert.match(steps, /name: "smoke"[\s\S]*name: "browser-evidence"/);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies: { "@playwright/mcp": string };
  };
  assert.equal(pkg.dependencies["@playwright/mcp"], "0.0.87");
  assert.throws(
    () => browserDriverFromYaml("browser:\n  driver: other\n"),
    /Fix: browser.driver must be playwright or playwright-mcp/,
  );
});

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);

function git(dir: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function evidenceOnDisk(options: {
  readonly spec?: string;
  readonly status?: "passed" | "failed" | "missing";
  readonly png?: Buffer | "omit";
  readonly zip?: Buffer | "omit";
  readonly nameSha?: string;
  readonly commitAgain?: boolean;
  readonly extra?: { readonly extension: string; readonly body: Buffer };
}): { readonly problems: string; readonly head: string; readonly named: string } {
  const dir = createTempDir("trio-browser-files-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  mkdirSync(join(dir, "specs/payments"), { recursive: true });
  writeFileSync(
    join(dir, "specs/payments/payments-20261217-02.md"),
    options.spec ?? '- { number: 1, says: "shown", screen: true }\n',
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "spec"]);
  const named = git(dir, ["rev-parse", "HEAD"]);
  if (options.commitAgain === true) {
    writeFileSync(join(dir, "note.txt"), "again\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "again"]);
  }
  const head = git(dir, ["rev-parse", "HEAD"]);
  const sha = options.nameSha ?? named;
  const folder = join(dir, "test-results", sha);
  mkdirSync(folder, { recursive: true });
  if (options.png !== "omit") writeFileSync(join(folder, `AC1-${sha}.png`), options.png ?? pngBytes);
  if (options.zip !== "omit") writeFileSync(join(folder, `AC1-${sha}.zip`), options.zip ?? zipBytes);
  if (options.extra !== undefined) {
    writeFileSync(join(folder, `AC1-${sha}.${options.extra.extension}`), options.extra.body);
  }
  if (options.status !== "missing") {
    const status = options.status ?? "passed";
    writeFileSync(
      join(dir, "test-results/playwright.json"),
      JSON.stringify({
        suites: [{ specs: [{ title: "AC1", tests: [{ results: [{ status }] }] }], suites: [] }],
      }),
    );
  }
  return { problems: repoBrowserEvidenceProblems(dir).join("\n"), head, named };
}

test("real png and zip evidence for the head commit passes", () => {
  const result = evidenceOnDisk({});
  assert.equal(result.problems, "");
});

test("a deleted png fails on disk", () => {
  const result = evidenceOnDisk({ png: "omit" });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /AC1 has no screenshot/);
  assert.doesNotMatch(result.problems, /no trace/);
});

test("a deleted trace fails on disk", () => {
  const result = evidenceOnDisk({ zip: "omit" });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /AC1 has no trace/);
  assert.doesNotMatch(result.problems, /no screenshot/);
});

test("a wrong sha fails on disk", () => {
  const wrong = "b".repeat(40);
  const result = evidenceOnDisk({ nameSha: wrong });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, new RegExp(`names commit ${wrong}, not ${result.head}`));
});

test("0-byte evidence files fail on disk", () => {
  const result = evidenceOnDisk({ png: Buffer.alloc(0), zip: Buffer.alloc(0) });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /AC1 has no screenshot/);
  assert.match(result.problems, /AC1 has no trace/);
  assert.doesNotMatch(result.problems, /not a PNG file/);
});

test("an extra screen check with no evidence fails on disk", () => {
  const result = evidenceOnDisk({
    spec: '- { number: 1, says: "shown", screen: true }\n- { number: 2, says: "also", screen: true }\n',
  });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /AC2 in specs\/payments\/payments-20261217-02\.md has no passing Playwright test/);
  assert.match(result.problems, /AC2 has no screenshot/);
  assert.doesNotMatch(result.problems, /AC1 has no screenshot/);
});

test("a failed report fails on disk", () => {
  const result = evidenceOnDisk({ status: "failed" });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /has no passing Playwright test/);
  assert.doesNotMatch(result.problems, /no screenshot/);
  assert.doesNotMatch(result.problems, /report is missing/);
});

test("a deleted report fails on disk", () => {
  const result = evidenceOnDisk({ status: "missing" });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /the Playwright JSON report is missing/);
  assert.match(result.problems, /has no passing Playwright test/);
});

test("a text file named .png fails on disk", () => {
  const result = evidenceOnDisk({ png: Buffer.from("not a png\n") });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /is not a PNG file/);
  assert.doesNotMatch(result.problems, /no trace/);
});

test("a text file named .zip fails on disk", () => {
  const result = evidenceOnDisk({ zip: Buffer.from("not a zip\n") });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /is not a zip file/);
  assert.doesNotMatch(result.problems, /no screenshot/);
});

test("stale evidence after a new commit fails", () => {
  const result = evidenceOnDisk({ commitAgain: true });
  assert.notEqual(result.named, result.head);
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, new RegExp(`names commit ${result.named}, not ${result.head}`));
});

test("an unrecorded evidence file type is rejected", () => {
  const result = evidenceOnDisk({ extra: { extension: "txt", body: Buffer.from("notes\n") } });
  assert.match(result.problems, /Fix:/);
  assert.match(result.problems, /is not a recorded file type/);
  assert.match(result.problems, /\.txt/);
});

function mcpRepo(spec: string): string {
  const dir = createTempDir("trio-mcp-");
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  mkdirSync(join(dir, "specs/payments"), { recursive: true });
  writeFileSync(join(dir, "specs/payments/payments-20261217-02.md"), spec);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "spec"]);
  return dir;
}

test("a planted break in the playwright-mcp branch is caught", async () => {
  const dir = mcpRepo(`---
identifier: payments-20261217-02
team: payments
checks:
  - { number: 1, says: shown, screen: true, path: /team/payments, see: [{ text: broken }] }
---
`);
  const error = await runMcpAcceptance(dir, async (name) => {
    if (name === "browser_verify_text_visible") throw new Error("caller failed");
    return "ok";
  }).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof McpStepError);
  assert.equal(error.checkId, "AC1");
  assert.equal(error.step, "browser_verify_text_visible");
  assert.equal(error.exitCode, 1);
  const report = JSON.parse(readFileSync(join(dir, "test-results/playwright.json"), "utf8")) as {
    suites: { specs: { tests: { results: { status: string }[] }[] }[] }[];
  };
  assert.equal(report.suites[0]?.specs[0]?.tests[0]?.results[0]?.status, "failed");
});

test("mcp assertions come from the acceptance spec", async () => {
  const dir = mcpRepo(`---
identifier: payments-20261217-02
team: payments
checks:
  - { number: 1, says: one, screen: true, path: /team/payments, see: [{ text: fare }] }
  - { number: 2, says: two, screen: true, path: /team/orders, see: [{ text: order }] }
---
`);
  const shots: string[] = [];
  const snaps: string[] = [];
  const texts: string[] = [];
  await runMcpAcceptance(dir, async (name, args) => {
    if (name === "browser_take_screenshot") shots.push(String(args.filename));
    if (name === "browser_snapshot") snaps.push(String(args.filename));
    if (name === "browser_verify_text_visible") texts.push(String(args.text));
    return "ok";
  });
  assert.deepEqual(texts, ["fare", "order"]);
  assert.equal(shots.length, 2);
  assert.equal(snaps.length, 2);
  assert.notEqual(shots[0], shots[1]);
  assert.match(shots[0] ?? "", /AC1-/);
  assert.match(shots[1] ?? "", /AC2-/);
  assert.match(snaps[0] ?? "", /\/mcp\/AC1-/);
  assert.match(snaps[1] ?? "", /\/mcp\/AC2-/);
});

test("a planted omission in the mcp snapshot is caught", () => {
  const dir = mcpRepo(`---
identifier: payments-20261217-02
team: payments
checks:
  - { number: 1, says: shown, screen: true, path: /team/payments, see: [{ text: fare }] }
---
`);
  const sha = git(dir, ["rev-parse", "HEAD"]);
  const folder = join(dir, "test-results", sha, "mcp");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `AC1-${sha}.snapshot.md`), "the page is blank\n");
  const problems = mcpSnapshotProblems(dir).join("\n");
  assert.match(problems, /Fix:/);
  assert.match(problems, /does not show fare/);
});
