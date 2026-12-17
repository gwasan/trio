import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const bin = join(root, "node_modules/.bin/depcruise");
const config = join(root, "platform/lint/dependency-cruiser.cjs");

function cruise(fixture: string, entry = "apps") {
  return cruiseFile(join(root, "platform/lint/fixtures", fixture), config, entry);
}

function cruiseFile(cwd: string, configPath: string, entry: string) {
  return spawnSync(bin, ["--config", configPath, "--output-type", "err-long", entry], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_PATH: join(root, "node_modules") },
  });
}

test("an import of another team's internal file fails and names the fix", () => {
  const result = cruise("illegal-internal-import");
  const output = `${result.stdout}\n${result.stderr}`;
  const flat = output.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, output);
  assert.match(flat, /no-cross-team-internal/);
  assert.match(
    flat,
    /Fix: import the other team only through src\/public\.ts\. That is the only public file its stack profile lists\./,
  );
});

test("an import through the other team's public entry point passes", () => {
  const result = cruise("legal-public-entry");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("platform code cannot import from spikes", () => {
  const result = cruise("platform-imports-spike", "platform");
  const flat = `${result.stdout}\n${result.stderr}`.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, flat);
  assert.match(flat, /no-platform-import-from-spikes/);
  assert.match(flat, /Fix: platform code must not import from spikes/);
});

test("dependency-cruiser uses the stack profile of each area", () => {
  const dir = createTempDir("trio-area-cruise-");
  const configDir = join(dir, "platform/lint");
  const stacks = join(dir, "config/stacks");
  try {
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stacks, { recursive: true });
    copyFileSync(config, join(configDir, "dependency-cruiser.cjs"));
    writeFileSync(
      join(stacks, "plain.yaml"),
      'id: plain\narea: both\npublic_entries:\n  files: ["src/public.ts"]\n  directories: []\nbuild_output: []\n',
    );
    writeFileSync(
      join(stacks, "screen.yaml"),
      'id: screen\narea: web\npublic_entries:\n  files: ["src/screen.ts"]\n  directories: []\nbuild_output: []\n',
    );
    writeFileSync(
      join(stacks, "service.yaml"),
      'id: service\narea: api\npublic_entries:\n  files: ["src/handler.ts"]\n  directories: []\nbuild_output: []\n',
    );
    for (const name of ["payments", "orders"]) {
      const team = join(dir, "config/teams", name);
      mkdirSync(team, { recursive: true });
      writeFileSync(join(team, "team.yaml"), `team: ${name}\nstack:\n  web: screen\n  api: service\n`);
    }
    mkdirSync(join(dir, "apps/orders/web/src"), { recursive: true });
    mkdirSync(join(dir, "apps/orders/api/src"), { recursive: true });
    writeFileSync(join(dir, "apps/orders/web/src/screen.ts"), "export const screen = true;\n");
    writeFileSync(join(dir, "apps/orders/web/src/index.ts"), "export const internal = true;\n");
    writeFileSync(join(dir, "apps/orders/api/src/handler.ts"), "export const handler = true;\n");
    writeFileSync(join(dir, "apps/orders/api/src/screen.ts"), "export const screen = true;\n");
    mkdirSync(join(dir, "apps/payments/web/src"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
    writeFileSync(
      join(dir, "apps/payments/web/src/use-screen.ts"),
      'import { screen } from "../../../orders/web/src/screen.ts";\nexport const used = screen;\n',
    );
    writeFileSync(
      join(dir, "apps/payments/api/src/use-handler.ts"),
      'import { handler } from "../../../orders/api/src/handler.ts";\nexport const used = handler;\n',
    );
    writeFileSync(
      join(dir, "apps/payments/api/src/use-screen.ts"),
      'import { screen } from "../../../orders/api/src/screen.ts";\nexport const used = screen;\n',
    );
    const copied = join(configDir, "dependency-cruiser.cjs");
    const web = cruiseFile(dir, copied, "apps/payments/web/src/use-screen.ts");
    assert.equal(web.status, 0, `${web.stdout}\n${web.stderr}`);
    const api = cruiseFile(dir, copied, "apps/payments/api/src/use-handler.ts");
    assert.equal(api.status, 0, `${api.stdout}\n${api.stderr}`);
    const wrong = cruiseFile(dir, copied, "apps/payments/api/src/use-screen.ts");
    const wrongOutput = `${wrong.stdout}\n${wrong.stderr}`;
    assert.notEqual(wrong.status, 0, wrongOutput);
    assert.match(wrongOutput, /no-cross-team-internal/);
  } finally {
    deleteTempDir(dir);
  }
});

test("createRequire cannot load another team's internal file", () => {
  const result = cruise("create-require-internal");
  const flat = `${result.stdout}\n${result.stderr}`.replaceAll(/\s+/g, " ");
  assert.notEqual(result.status, 0, flat);
  assert.match(flat, /createRequire/);
  assert.match(flat, /Fix:/);
});
