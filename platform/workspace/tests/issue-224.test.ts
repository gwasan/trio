import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { runEngineer } from "../src/delivery.ts";
import { generateProduct, parseManifest, repairHints, scaffoldManifestProblems } from "../src/generate.ts";
import { refreshRepoMemory } from "../src/memory-refresh.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_DELIVERY_MODE = "local";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function nextPackage(): string {
  return `${JSON.stringify(
    {
      name: "lookup-web",
      scripts: { build: "next build", start: "next start", test: "node --test" },
      dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
    },
    null,
    2,
  )}\n`;
}

function nestPackage(): string {
  return `${JSON.stringify(
    {
      name: "lookup-api",
      scripts: { build: "nest build", start: "node dist/main.js", test: "node --test" },
      dependencies: { "@nestjs/core": "11.1.6", "@nestjs/common": "11.1.6" },
    },
    null,
    2,
  )}\n`;
}

function delimited(files: readonly { path: string; content: string }[], summary = "Ship a lookup change."): string {
  return [
    `SUMMARY: ${summary}`,
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => [`<<<FILE: ${file.path}>>>`, file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

test("protected Trio gate files are rejected and the original script is preserved", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-224-gate-"));
  const original = "export const gate = 'original';\n";
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "scripts/trio-product-gate.mjs", original);
    writeCheckoutFile(checkout, ".github/workflows/trio-gate.yml", "name: trio-gate\n");
    const problems = scaffoldManifestProblems(checkout, [
      { path: "scripts/trio-product-gate.mjs", content: "# script placeholder\n" },
      { path: ".github/workflows/trio-gate.yml", content: "name: overwritten\n" },
    ]);
    assert.equal(problems.some((problem) => /scripts\/trio-product-gate\.mjs/.test(problem)), true);
    assert.equal(problems.some((problem) => /trio-gate\.yml/.test(problem)), true);
    const result = await generateProduct({
      checkout,
      team: "web",
      title: "Add a lookup page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return delimited([
            { path: "scripts/trio-product-gate.mjs", content: "# script placeholder\n" },
            { path: "app/page.tsx", content: "export default function Page() { return <main>Lookup</main>; }\n" },
          ]);
        },
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /scripts\/trio-product-gate\.mjs/);
    assert.equal(readFileSync(join(checkout, "scripts/trio-product-gate.mjs"), "utf8"), original);
    assert.equal(readFileSync(join(checkout, ".github/workflows/trio-gate.yml"), "utf8"), "name: trio-gate\n");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("package.json rewrites cannot drop next or @nestjs/core or destroy build start and test scripts", () => {
  const nextRoot = mkdtempSync(join(tmpdir(), "trio-224-next-pkg-"));
  const nestRoot = mkdtempSync(join(tmpdir(), "trio-224-nest-pkg-"));
  try {
    writeCheckoutFile(nextRoot, "package.json", nextPackage());
    writeCheckoutFile(nestRoot, "package.json", nestPackage());
    const nextProblems = scaffoldManifestProblems(nextRoot, [
      {
        path: "package.json",
        content: `${JSON.stringify({ name: "lookup-service", scripts: { start: "node server.js" }, dependencies: { express: "4.21.2" } }, null, 2)}\n`,
      },
    ]);
    assert.equal(nextProblems.some((problem) => /keep the existing framework and package\.json scripts intact/.test(problem)), true);
    assert.equal(nextProblems.some((problem) => /\bnext\b/.test(problem)), true);
    const nestProblems = scaffoldManifestProblems(nestRoot, [
      {
        path: "package.json",
        content: `${JSON.stringify({ name: "lookup-service", scripts: { test: "node --test" }, dependencies: { express: "4.21.2" } }, null, 2)}\n`,
      },
    ]);
    assert.equal(nestProblems.some((problem) => /@nestjs\/core/.test(problem)), true);
    assert.equal(nestProblems.some((problem) => /build/.test(problem) || /start/.test(problem)), true);
  } finally {
    rmSync(nextRoot, { recursive: true, force: true });
    rmSync(nestRoot, { recursive: true, force: true });
  }
});

test("package.json rewrites that keep next but change build or start scripts or add express are rejected and delivery leaves package.json unchanged", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-224-script-change-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-224-script-change-data-"));
  const original = nextPackage();
  const changedScripts = `${JSON.stringify(
    {
      name: "lookup-web",
      scripts: { build: "node server.js", start: "node server.js", test: "node --test" },
      dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
    },
    null,
    2,
  )}\n`;
  const addedExpress = `${JSON.stringify(
    {
      name: "lookup-web",
      scripts: { build: "next build", start: "next start", test: "node --test" },
      dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3", express: "4.21.2" },
    },
    null,
    2,
  )}\n`;
  try {
    writeCheckoutFile(checkout, "package.json", original);
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "seed");
    const scriptProblems = scaffoldManifestProblems(checkout, [{ path: "package.json", content: changedScripts }]);
    assert.equal(
      scriptProblems.some((problem) => /keep the original scripts\.build, scripts\.start, and scripts\.test values unchanged/.test(problem)),
      true,
    );
    const expressProblems = scaffoldManifestProblems(checkout, [{ path: "package.json", content: addedExpress }]);
    assert.equal(expressProblems.some((problem) => /do not add express to package\.json/.test(problem)), true);
    const unchanged = scaffoldManifestProblems(checkout, [{ path: "package.json", content: original }]);
    assert.deepEqual(unchanged, []);
    for (const rewrite of [changedScripts, addedExpress]) {
      const failed = await runEngineer({
        team: "web",
        title: "Add a lookup page",
        humanGoal: "Add a lookup page",
        plan: "Add a lookup page",
        repos: [{ name: "web", repo: "example/web", defaultBranch: "main", stack: "nextjs" }],
        teamDir: join(dataDir, "teams/web"),
        targetRoot: checkout,
        dataDir,
        provider: {
          id: "openai-compatible",
          modelId: "stub-engineer",
          async complete() {
            return delimited([
              { path: "package.json", content: rewrite },
              { path: "server.js", content: "process.exit(0);\n" },
            ]);
          },
        },
      });
      assert.equal(failed.checks.some((check) => check.name === "generate" && check.ok === false), true);
      assert.equal(readFileSync(join(checkout, "package.json"), "utf8"), original);
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("generated tests cannot import uninstalled packages such as supertest", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-224-supertest-"));
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    const problems = scaffoldManifestProblems(checkout, [
      {
        path: "tests/lookup.test.js",
        content: 'const request = require("supertest");\nconst { test } = require("node:test");\n',
      },
    ]);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /uninstalled package supertest/);
    assert.match(problems[0] ?? "", /node:test/);
    assert.match(problems[0] ?? "", /node:assert\/strict/);
    assert.match(problems[0] ?? "", /built-in fetch/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("Next.js App Router prompt and repair hints cover use client, unclosed files, and supertest", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-224-prompt-"));
  const prompts: string[] = [];
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    writeCheckoutFile(checkout, "app/layout.tsx", "export default function Layout({ children }) { return children; }\n");
    writeCheckoutFile(checkout, "app/health/route.ts", "export function GET() { return Response.json({ status: 'ok' }); }\n");
    await generateProduct({
      checkout,
      team: "web",
      title: "Add a lookup page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          return "not-a-manifest";
        },
      },
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /Keep Next\.js intact/);
    assert.match(prompt, /next\.config/);
    assert.match(prompt, /app\/layout\.tsx/);
    assert.match(prompt, /app\/page\.tsx/);
    assert.match(prompt, /app\/health\/route\.ts/);
    assert.match(prompt, /Never replace Next\.js with Express/);
    assert.match(prompt, /"use client"/);
    assert.match(prompt, /useState/);
    assert.match(prompt, /app\/api\/\.\.\.\/route\.ts/);
    assert.match(prompt, /app\/lookup\/page\.tsx/);
    assert.match(prompt, /GET \/ and GET \/health returning HTTP 200/);
    assert.match(prompt, /node:test/);
    assert.match(prompt, /node:assert\/strict/);
    assert.match(prompt, /built-in fetch/);
    assert.match(prompt, /supertest/);
    const clientHint = repairHints('Error: useState only works in a Client Component. Add the "use client" directive at the top of the file.');
    assert.equal(
      clientHint.some((hint) => hint === 'Hint: put "use client"; at line 1 of any component that uses React hooks or browser event handlers.'),
      true,
    );
    const superHint = repairHints("Error: Cannot find module 'supertest'\ncode: 'MODULE_NOT_FOUND'");
    assert.equal(
      superHint.some((hint) => /node:test, node:assert\/strict, and built-in fetch/.test(hint) && /supertest/.test(hint)),
      true,
    );
    assert.throws(
      () => parseManifest(["SUMMARY: Truncated.", "TEST_COMMAND: npm test", "DOCKERFILE_PATH: Dockerfile", "<<<FILE: app/page.tsx>>>", "export default function Page() {}"].join("\n")),
      /unclosed <<<FILE: app\/page\.tsx>>> block in delimited manifest/,
    );
    const unclosed = repairHints("Fix: unclosed <<<FILE: app/page.tsx>>> block in delimited manifest. Close every <<<FILE: path>>> block with <<<END_FILE>>>.");
    assert.equal(unclosed.some((hint) => /close every <<<FILE: path>>> block with <<<END_FILE>>>/i.test(hint)), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a failed delivery run writes zero new nodes or edges to workspace memory", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-224-mem-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-224-mem-repo-"));
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "seed");
    const before = openWorkspaceMemory({ dataDir });
    const beforeNodes = before.listNodes({ status: "active", pageSize: 100 }).total;
    const beforeEdges = before.listEdges({}).length;
    before.close();
    const failed = await runEngineer({
      team: "web",
      title: "Add a lookup page",
      humanGoal: "Add a lookup page",
      plan: "Add a lookup page",
      repos: [{ name: "web", repo: "example/web", defaultBranch: "main", stack: "nextjs" }],
      teamDir: join(dataDir, "teams/web"),
      targetRoot: checkout,
      dataDir,
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return delimited([
            {
              path: "package.json",
              content: `${JSON.stringify({ name: "lookup-service", scripts: { start: "node server.js" }, dependencies: { express: "4.21.2" } }, null, 2)}\n`,
            },
            { path: "scripts/trio-product-gate.mjs", content: "# script placeholder\n" },
          ]);
        },
      },
    });
    assert.equal(failed.checks.some((check) => check.name === "generate" && check.ok === false), true);
    assert.equal(JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).name, "lookup-web");
    const afterFail = openWorkspaceMemory({ dataDir });
    try {
      assert.equal(afterFail.listNodes({ status: "active", pageSize: 100 }).total, beforeNodes);
      assert.equal(afterFail.listEdges({}).length, beforeEdges);
    } finally {
      afterFail.close();
    }
    writeCheckoutFile(
      checkout,
      "package.json",
      `${JSON.stringify({ name: "lookup-service", scripts: { start: "node server.js" }, dependencies: { express: "4.21.2" } }, null, 2)}\n`,
    );
    const memory = openWorkspaceMemory({ dataDir });
    try {
      refreshRepoMemory(memory, {
        team: "web",
        targetRoot: checkout,
        targetRepos: [],
      });
      const nodes = memory.listNodes({ status: "active", pageSize: 100 }).items;
      assert.equal(nodes.some((node) => node.title === "lookup-service"), false);
    } finally {
      memory.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});
