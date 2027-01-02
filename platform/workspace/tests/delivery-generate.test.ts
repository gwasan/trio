import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { runEngineer, runQualityAssurance } from "../src/delivery.ts";
import { checkoutPath } from "../src/config.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function repository(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "seed");
}

const forge = `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
if [ -f "$0.opened" ]; then
  echo 'a pull request for branch "x" into branch "main" already exists:' >&2
  echo https://github.com/example/shop/pull/2 >&2
  exit 1
fi
touch "$0.opened"
echo https://github.com/example/shop/pull/2
`;

const generatedApp = {
  files: [
    {
      path: "package.json",
      content: `${JSON.stringify({ type: "module", scripts: { test: "node --test tests/health.test.js", start: "node src/server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
    },
    {
      path: "src/server.js",
      content: `import { createServer } from "node:http";
const port = Number(process.env.PORT ?? 3000);
createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("lookup");
}).listen(port, "0.0.0.0");
`,
    },
    {
      path: "tests/health.test.js",
      content: `import assert from "node:assert/strict";
import { test } from "node:test";
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
    },
    {
      path: "Dockerfile",
      content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"src/server.js\"]\n",
    },
  ],
  summary: "Add a lookup HTTP service with /health, tests, and a Dockerfile.",
  testCommand: "node --test tests/health.test.js",
  dockerfilePath: "Dockerfile",
};

function stubProvider(script: (message: string, attempt: number) => string): ModelProvider {
  let attempt = 0;
  return {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      attempt += 1;
      return script(request.message, attempt);
    },
  };
}

function githubEnv(scratch: string, remotes: string): void {
  const bin = join(scratch, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), forge);
  chmodSync(join(bin, "gh"), 0o755);
  Object.assign(process.env, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    GITHUB_TOKEN: "stand-in",
    TRIO_DELIVERY_MODE: "github",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });
}

test("GitHub delivery generates product files, runs tests, passes Quality Assurance, and commits them", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-generate-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), { "README.md": "shop\n" });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    githubEnv(scratch, remotes);
    const prompts: string[] = [];
    const teamDir = join(scratch, "data/teams/team-a");
    const result = await runEngineer({
      team: "team-a",
      title: "Add a lookup health service",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir,
      provider: stubProvider((message) => {
        prompts.push(message);
        return JSON.stringify(generatedApp);
      }),
    });
    assert.deepEqual(result.checks.filter((check) => !check.ok), []);
    const checkout = checkoutPath(teamDir, { name: "shop", repo: "example/shop", defaultBranch: "main" });
    assert.equal(existsSync(join(checkout, "Dockerfile")), true);
    assert.equal(existsSync(join(checkout, "tests/health.test.js")), true);
    assert.equal(existsSync(join(checkout, "src/server.js")), true);
    assert.equal(git(remote, "cat-file", "-e", `${result.branch}:Dockerfile`), "");
    assert.equal(git(remote, "cat-file", "-e", `${result.branch}:tests/health.test.js`), "");
    assert.match(git(remote, "show", `${result.branch}:.trio-delivery/${result.branch.split("/").at(-1)}.json`), /lookup/);
    const qa = await runQualityAssurance({ commit: result.commit, checks: result.checks, urls: [] });
    assert.equal(qa.verdict, "pass");
    assert.match(prompts[0] ?? "", /Inverse Pyramid/);
    assert.match(prompts[0] ?? "", /Dockerfile/);
    assert.match(prompts[0] ?? "", /README.md/);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("delivery inspects latest origin/main and keeps earlier teams' files", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-multiteam-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    const seed = join(scratch, "seed");
    repository(seed, {
      "README.md": "shop\n",
      "team-a/contacts.js": "const team = 'team-a';\nvoid team;\n",
    });
    git(scratch, "clone", "--bare", seed, remote);
    githubEnv(scratch, remotes);
    writeFileSync(join(seed, "team-a/contacts.js"), "const team = 'team-a';\nconst ready = true;\nvoid team;\nvoid ready;\n");
    git(seed, "add", "team-a/contacts.js");
    git(seed, "commit", "-m", "team-a landed on main");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "origin", "main");

    const prompts: string[] = [];
    const teamDir = join(scratch, "data/teams/team-b");
    const result = await runEngineer({
      team: "team-b",
      title: "Add team-b on top of team-a",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir,
      provider: stubProvider((message) => {
        prompts.push(message);
        return JSON.stringify({
          ...generatedApp,
          files: [
            ...generatedApp.files,
            { path: "team-b/check.js", content: "const team = 'team-b';\nvoid team;\n" },
          ],
        });
      }),
    });
    assert.equal(result.checks.every((check) => check.ok), true);
    const checkout = checkoutPath(teamDir, { name: "shop", repo: "example/shop", defaultBranch: "main" });
    assert.equal(readFileSync(join(checkout, "team-a/contacts.js"), "utf8").includes("ready = true"), true);
    assert.equal(existsSync(join(checkout, "team-b/check.js")), true);
    assert.match(prompts[0] ?? "", /team-a\/contacts\.js/);
    assert.equal(git(remote, "show", `${result.branch}:team-a/contacts.js`).includes("ready = true"), true);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("delivery repairs an invalid manifest and rejects path traversal", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-repair-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), { "README.md": "shop\n" });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    githubEnv(scratch, remotes);
    const teamDir = join(scratch, "data/teams/team-a");
    const repaired = await runEngineer({
      team: "team-a",
      title: "Repair a broken lookup build",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir,
      provider: stubProvider((_message, attempt) => (attempt === 1 ? "not-json" : JSON.stringify(generatedApp))),
    });
    assert.equal(repaired.checks.every((check) => check.ok), true);

    const blocked = await runEngineer({
      team: "team-a",
      title: "Refuse a traversal write",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-c"),
      provider: stubProvider(() =>
        JSON.stringify({
          ...generatedApp,
          files: [{ path: "../escape.js", content: "export {};\n" }, ...generatedApp.files],
        }),
      ),
    });
    assert.equal(blocked.checks.some((check) => check.ok === false), true);
    const checkout = checkoutPath(join(scratch, "data/teams/team-c"), {
      name: shopRepo.name,
      repo: shopRepo.repo,
      defaultBranch: shopRepo.defaultBranch,
    });
    assert.equal(existsSync(join(checkout, "..", "escape.js")), false);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a failing gh issue list does not block generation or the pull request", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-issues-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), { "README.md": "shop\n" });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    githubEnv(scratch, remotes);
    writeFileSync(
      join(scratch, "bin", "gh"),
      `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo 'gh: issue list is unavailable' >&2; exit 1; fi
if [ "$1 $2" = "pr create" ]; then echo https://github.com/example/shop/pull/2; exit 0; fi
exit 1
`,
    );
    chmodSync(join(scratch, "bin", "gh"), 0o755);
    const result = await runEngineer({
      team: "team-a",
      title: "Generate despite a missing issue list",
      repos: [shopRepo],
      teamDir: join(scratch, "data/teams/team-a"),
      provider: stubProvider(() => JSON.stringify(generatedApp)),
    });
    assert.equal(result.checks.every((check) => check.ok), true);
    assert.equal(result.pullUrl, "https://github.com/example/shop/pull/2");
    assert.equal(git(remote, "cat-file", "-e", `${result.branch}:Dockerfile`), "");
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("missing model credentials fall back to marker delivery, and a live generation error does not", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-creds-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), {
      "README.md": "shop\n",
      Dockerfile: "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n",
      "tests/app.test.ts": "export {};\n",
      "package.json": `${JSON.stringify({ scripts: { test: "node --test" } })}\n`,
    });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    githubEnv(scratch, remotes);

    const fallback = await runEngineer({
      team: "team-a",
      title: "Deliver without live credentials",
      repos: [shopRepo],
      teamDir: join(scratch, "data/teams/team-a"),
      provider: {
        id: "bedrock",
        modelId: "openai.gpt-oss-20b-1:0",
        async complete() {
          throw new Error("Fix: the instance role credentials could not be read.");
        },
      },
    });
    assert.equal(fallback.checks.every((check) => check.ok), true);
    assert.equal(fallback.pullUrl, "https://github.com/example/shop/pull/2");
    assert.equal(fallback.checks.some((check) => check.name === "generate"), false);

    const failed = await runEngineer({
      team: "team-a",
      title: "Keep a live generation error blocked",
      repos: [shopRepo],
      teamDir: join(scratch, "data/teams/team-c"),
      provider: {
        id: "bedrock",
        modelId: "openai.gpt-oss-20b-1:0",
        async complete() {
          throw new Error("Fix: Bedrock returned 429.");
        },
      },
    });
    assert.equal(failed.checks.some((check) => check.name === "generate" && check.ok === false), true);
    assert.equal(failed.checks.some((check) => check.name === "github-pr"), false);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("GitHub delivery installs generated dependencies and never commits node_modules", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-install-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    const seed = join(scratch, "seed");
    repository(seed, {
      "README.md": "shop\n",
      "vendor/tiny/package.json": `${JSON.stringify({ name: "tiny", version: trioVersion, type: "module", main: "index.js" })}\n`,
      "vendor/tiny/index.js": "export const ready = true;\n",
    });
    git(scratch, "clone", "--bare", seed, remote);
    githubEnv(scratch, remotes);
    const teamDir = join(scratch, "data/teams/team-a");
    const result = await runEngineer({
      team: "team-a",
      title: "Add a lookup service that uses a local dependency",
      repos: [shopRepo],
      teamDir,
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify(
                {
                  type: "module",
                  dependencies: { tiny: "file:./vendor/tiny" },
                  scripts: { test: "node --test tests/dep.test.js", start: "node src/server.js" },
                  devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" },
                },
                null,
                2,
              )}\n`,
            },
            {
              path: "src/server.js",
              content: generatedApp.files[1]?.content ?? "",
            },
            {
              path: "tests/dep.test.js",
              content: `import assert from "node:assert/strict";
import { test } from "node:test";
import { ready } from "tiny";
test("installed dependency is importable", () => {
  assert.equal(ready, true);
});
`,
            },
            generatedApp.files[3] ?? { path: "Dockerfile", content: "FROM scratch\n" },
          ],
          summary: "Add a lookup service that imports an installed dependency.",
          testCommand: "node --test tests/dep.test.js",
          dockerfilePath: "Dockerfile",
        }),
      ),
    });
    assert.deepEqual(result.checks.filter((check) => !check.ok), []);
    const checkout = checkoutPath(teamDir, shopRepo);
    assert.equal(existsSync(join(checkout, "node_modules/tiny/index.js")), true);
    assert.match(readFileSync(join(checkout, ".gitignore"), "utf8"), /(?:^|\n)node_modules\/?(?:\n|$)/);
    const committed = git(remote, "ls-tree", "-r", "--name-only", result.branch);
    assert.equal(committed.split("\n").some((file) => file === "node_modules" || file.startsWith("node_modules/")), false);
    assert.equal(committed.split("\n").includes(".gitignore"), true);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("prepareCheckout cleans leftover untracked files before starting a new delivery branch", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-clean-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), { "README.md": "shop\n" });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    githubEnv(scratch, remotes);
    const teamDir = join(scratch, "data/teams/team-a");
    const first = await runEngineer({
      team: "team-a",
      title: "Add a lookup health service",
      repos: [shopRepo],
      teamDir,
      provider: stubProvider(() => JSON.stringify(generatedApp)),
    });
    assert.equal(first.checks.every((check) => check.ok), true);
    const checkout = checkoutPath(teamDir, shopRepo);
    writeFileSync(join(checkout, "leftover-from-failed-run.js"), "export const dirty = true;\n");
    writeFileSync(join(checkout, "README.md"), "dirty tracked file\n");
    const second = await runEngineer({
      team: "team-a",
      title: "Add a second lookup health service",
      repos: [shopRepo],
      teamDir,
      provider: stubProvider(() => JSON.stringify(generatedApp)),
    });
    assert.equal(second.checks.every((check) => check.ok), true);
    assert.equal(existsSync(join(checkout, "leftover-from-failed-run.js")), false);
    const committed = git(remote, "ls-tree", "-r", "--name-only", second.branch);
    assert.equal(committed.split("\n").includes("leftover-from-failed-run.js"), false);
    assert.equal(git(remote, "show", `${second.branch}:README.md`).includes("dirty tracked file"), false);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

const trioVersion = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../package.json"), "utf8")) as { version: string }).version;
const shopRepo = { name: "shop", repo: "example/shop", defaultBranch: "main" };
