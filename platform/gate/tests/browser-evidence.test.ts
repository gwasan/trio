import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  browserEvidenceProblems,
  evidenceMagic,
  repoBrowserEvidenceProblems,
  screenChecksIn,
  type EvidenceFile,
} from "../src/check-browser.ts";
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
    { path: `test-results/${sha}/AC1-${sha}.png`, bytes: 12 },
    { path: `test-results/${sha}/AC1-${sha}.zip`, bytes: 40 },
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
    files: [{ path: `test-results/${head}/AC1-${head}.zip`, bytes: 40 }],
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
    files: [{ path: `test-results/${head}/AC1-${head}.png`, bytes: 12 }],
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
  const spec = "specs/payments/payments-20261217-02.md";
  const parsed = screenChecksIn(readFileSync(join(root, spec), "utf8"), spec);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.checks, [{ id: "AC1", spec }]);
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
  assert.match(source, /browser_start_tracing/);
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
