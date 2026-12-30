import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { supportedPnpm } from "../src/git-build.ts";
import { initWorkspace } from "../src/init.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const version = trioVersion(trio);

function userEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TRIO_GATE_PACK;
  return env;
}

function trioSpecifier(dir: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return pkg.dependencies?.trio ?? "";
}

function lockfileSpecifier(dir: string): string | undefined {
  const file = join(dir, "pnpm-lock.yaml");
  if (!existsSync(file)) return undefined;
  return /specifier: (.+)$/m.exec(readFileSync(file, "utf8"))?.[1];
}

test("trio init without --tgz-dir keeps the github pin and matches pnpm-lock.yaml", () => {
  const parent = createTempDir("trio-init-github-");
  const runner = join(parent, "runner");
  const dir = join(parent, "app");
  mkdirSync(join(runner, "tgz"), { recursive: true });
  writeFileSync(join(runner, "tgz", `trio-${version}.tgz`), "tarball\n");
  writeFileSync(
    join(runner, "package.json"),
    `${JSON.stringify({ dependencies: { trio: `file:tgz/trio-${version}.tgz` } }, null, 2)}\n`,
  );
  try {
    assert.equal(
      initWorkspace(
        [dir, "--teams", "team-a", "--git-url", "https://github.com/example/example-app.git", "--app", "example-app"],
        userEnv(),
        runner,
      ),
      0,
    );
    const spec = trioSpecifier(dir);
    assert.equal(spec.includes("file:tgz/"), false, spec);
    assert.equal(spec, `github:gwasan/trio#v${version}`);
    assert.equal(lockfileSpecifier(dir), spec);
    assert.equal(existsSync(join(dir, "tgz")), false);
  } finally {
    deleteTempDir(parent);
  }
});

test("trio init --tgz-dir copies release tarballs and pins file:tgz", () => {
  const parent = createTempDir("trio-init-tgz-");
  const tgzDir = join(parent, "downloads");
  const dir = join(parent, "app");
  mkdirSync(tgzDir);
  for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
    writeFileSync(join(tgzDir, name), `${name}\n`);
  }
  try {
    assert.equal(
      initWorkspace(
        [
          dir,
          "--teams",
          "team-a",
          "--tgz-dir",
          tgzDir,
          "--git-url",
          "https://github.com/example/example-app.git",
          "--app",
          "example-app",
        ],
        userEnv(),
        parent,
      ),
      0,
    );
    assert.equal(existsSync(join(dir, "tgz", `trio-${version}.tgz`)), true);
    assert.equal(existsSync(join(dir, "tgz", `trio-runtime-${version}.tgz`)), true);
    assert.equal(existsSync(join(dir, "tgz", `trio-gate-${version}.tgz`)), true);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies.trio, `file:tgz/trio-${version}.tgz`);
    assert.equal(pkg.dependencies["@trio/runtime"], `file:tgz/trio-runtime-${version}.tgz`);
    assert.equal(pkg.dependencies["@trio/gate"], `file:tgz/trio-gate-${version}.tgz`);
    const lock = existsSync(join(dir, "pnpm-lock.yaml")) ? readFileSync(join(dir, "pnpm-lock.yaml"), "utf8") : "";
    assert.equal(lock.includes("github:gwasan/trio"), false, lock);
    assert.equal(lock.includes(`file:tgz/trio-${version}.tgz`) || lock === "", true, lock);
  } finally {
    deleteTempDir(parent);
  }
});

test("trio init writes pnpm-workspace.yaml identical to the template", () => {
  const parent = createTempDir("trio-init-workspace-");
  const tgzDir = join(parent, "downloads");
  const withTgz = join(parent, "with-tgz");
  const withoutTgz = join(parent, "without-tgz");
  mkdirSync(tgzDir);
  for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
    writeFileSync(join(tgzDir, name), `${name}\n`);
  }
  const template = readFileSync(join(trio, "template/app/pnpm-workspace.yaml"), "utf8");
  try {
    assert.equal(
      initWorkspace(
        [
          withTgz,
          "--teams",
          "team-a",
          "--tgz-dir",
          tgzDir,
          "--git-url",
          "https://github.com/example/example-app.git",
          "--app",
          "example-app",
        ],
        userEnv(),
        parent,
      ),
      0,
    );
    assert.equal(readFileSync(join(withTgz, "pnpm-workspace.yaml"), "utf8"), template);
    assert.equal(
      initWorkspace(
        [withoutTgz, "--teams", "team-a", "--git-url", "https://github.com/example/example-app.git", "--app", "example-app"],
        userEnv(),
        parent,
      ),
      0,
    );
    assert.equal(readFileSync(join(withoutTgz, "pnpm-workspace.yaml"), "utf8"), template);
  } finally {
    deleteTempDir(parent);
  }
});

test("the pnpm version validator accepts later 10.x releases and pnpm 12", () => {
  assert.equal(supportedPnpm("10.33.4"), "10.33.4");
  assert.equal(supportedPnpm("10.34.6"), "10.33.4");
  assert.equal(supportedPnpm("12.0.0"), "12");
  assert.equal(supportedPnpm("10.33.3"), undefined);
  assert.equal(supportedPnpm("9.15.0"), undefined);
});

test("trio init --teams writes the first team name into the generated README", () => {
  const parent = createTempDir("trio-init-readme-");
  const dir = join(parent, "app");
  try {
    assert.equal(
      initWorkspace(
        [dir, "--teams", "team-a,team-b", "--git-url", "https://github.com/example/example-app.git", "--app", "example-app"],
        userEnv(),
        parent,
      ),
      0,
    );
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    assert.match(readme, /pnpm exec trio add team team-a --web-stack nextjs --api-stack nestjs/);
    assert.match(readme, /pnpm exec trio run team-a "add GET \/refunds\/:id"/);
    assert.equal(readme.includes("payments"), false, readme);
  } finally {
    deleteTempDir(parent);
  }
});
