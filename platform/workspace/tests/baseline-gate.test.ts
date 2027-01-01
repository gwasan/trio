import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { preRunProductGate } from "../src/scaffold-prepare.ts";
import { prepareRecordedBaseline, recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

const stock = recordedCheckout(recordedCommits.scaffold, true);
const prepared = recordedCheckout(recordedCommits.prepared6, true);
prepareRecordedBaseline(prepared);

function copyRepo(source: string): string {
  const dest = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-baseline-gate-"));
  cpSync(source, dest, {
    recursive: true,
    filter: (path) => !path.split("/").includes("node_modules") && !path.split("/").includes(".next"),
  });
  return dest;
}

test("prepared baseline follows the stock @repo/ui client Button and passes the product gate", () => {
  assert.equal(existsSync(join(prepared, "packages/ui/src/button.tsx")), true);
  const button = readFileSync(join(prepared, "packages/ui/src/button.tsx"), "utf8");
  assert.match(button, /^"use client";/);
  const page = readFileSync(join(prepared, "apps/truecontact-web/app/page.tsx"), "utf8");
  assert.match(page, /@repo\/ui\/button/);
  const gate = readFileSync(join(prepared, "scripts/trio-product-gate.mjs"), "utf8");
  assert.match(gate, /resolveWorkspaceImport/);
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: prepared,
    encoding: "utf8",
    timeout: 300000,
    env: { ...process.env, TURBO_CONCURRENCY: "2", NODE_OPTIONS: "--max-old-space-size=1536" },
  });
  const out = String(ran.stdout ?? "") + String(ran.stderr ?? "");
  assert.equal(ran.status, 0, out);
  assert.doesNotMatch(out, /outside a <form>/);
  assert.match(out, /trio-product-gate: ok/);
});

test("prepare Dockerfiles follow the upstream with-docker prune stages and digest-pinned bases", () => {
  const web = readFileSync(join(prepared, "apps/truecontact-web/Dockerfile"), "utf8");
  const api = readFileSync(join(prepared, "apps/truecontact-api/Dockerfile"), "utf8");
  assert.match(web, /turbo prune web --docker/);
  assert.match(api, /turbo prune truecontact-api --docker/);
  assert.match(web, /node:24\.21\.0-slim@sha256:[0-9a-f]{64}/);
  assert.match(web, /node:24\.21\.0-alpine@sha256:[0-9a-f]{64}/);
  assert.match(api, /node:24\.22\.1-slim@sha256:[0-9a-f]{64}/);
  assert.match(api, /AS prepare/);
  assert.match(api, /AS builder/);
  assert.match(api, /AS runner/);
});

test("the layout gate accepts create-turbo check-types", () => {
  const turbo = JSON.parse(readFileSync(join(prepared, "turbo.json"), "utf8")) as { tasks: Record<string, unknown> };
  const root = JSON.parse(readFileSync(join(prepared, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(turbo.tasks.typecheck, undefined);
  assert.notEqual(turbo.tasks["check-types"], undefined);
  assert.match(root.scripts["check-types"] ?? "", /turbo run check-types/);
  assert.equal(root.scripts.typecheck, undefined);
});

test("pre-run product gate refuses f44f177 and passes the prepared baseline", async () => {
  const untouched = copyRepo(stock);
  const baseline = copyRepo(prepared);
  try {
    const refused = await preRunProductGate(untouched);
    assert.equal(refused.ok, false, refused.findings.join("\n"));
    assert.equal(refused.findings.length > 0, true);
    const passed = await preRunProductGate(baseline);
    assert.equal(passed.ok, true, passed.findings.join("\n"));
  } finally {
    rmSync(untouched, { recursive: true, force: true });
    rmSync(baseline, { recursive: true, force: true });
  }
});
