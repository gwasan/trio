import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pathOwnershipProblems, preparePathOwnership } from "../src/path-ownership.ts";
import { attachProductGate, productGateScript } from "../src/product-gate.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function seededRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "trio-289-gate-"));
  write(repo, "package.json", JSON.stringify({ name: "web", private: true, scripts: { test: "node --test", start: "node server.js" } }, null, 2) + "\n");
  write(repo, "server.js", "console.log('ok');\n");
  write(repo, "apps/web/app/alpha/page.tsx", "export const alpha = 1;\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
  git(repo, "checkout", "-q", "-b", "trio/alpha/tiny-change");
  preparePathOwnership(repo, {
    team: "alpha",
    repo: "example/web",
    teamOwners: [
      { team: "alpha", paths: ["apps/web/app/alpha/**", "apps/web/tests/alpha/**"] },
      { team: "platform", paths: ["apps/web/app/page.tsx"] },
      { team: "delta", paths: ["docs/architecture/**"] },
    ],
    ownedPaths: ["apps/web/app/alpha/**", "apps/web/tests/alpha/**"],
    sharedPaths: [],
    defaultOwner: "delta",
  });
  return repo;
}

test("#289 product gate files written by Trio with generated content are not a team edit", () => {
  const repo = seededRepo();
  try {
    attachProductGate(repo, "node");
    write(repo, "apps/web/app/alpha/page.tsx", "export const alpha = 2;\n");
    const problems = pathOwnershipProblems(repo, undefined, "alpha");
    assert.deepEqual(problems, [], problems.join("\n"));
    const before = readFileSync(join(repo, "package.json"), "utf8");
    attachProductGate(repo, "node");
    assert.equal(readFileSync(join(repo, "package.json"), "utf8"), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("#289 a team hand edit to a Trio-managed gate file is still stopped", () => {
  const repo = seededRepo();
  try {
    attachProductGate(repo, "node");
    write(repo, "scripts/trio-product-gate.mjs", readFileSync(join(repo, "scripts/trio-product-gate.mjs"), "utf8") + "\nconsole.log('hand edit');\n");
    const script = pathOwnershipProblems(repo, undefined, "alpha");
    assert.equal(script.some((line) => line.includes("scripts/trio-product-gate.mjs") && line.includes("delta")), true, script.join("\n"));
    attachProductGate(repo, "node");
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as Record<string, unknown>;
    write(repo, "package.json", JSON.stringify({ ...pkg, description: "hand edit" }, null, 2) + "\n");
    const pkgProblems = pathOwnershipProblems(repo, undefined, "alpha");
    assert.equal(pkgProblems.some((line) => line.includes("package.json") && line.includes("delta")), true, pkgProblems.join("\n"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("#289 a hand edit to the gate script with a recomputed stamp is still stopped", () => {
  const repo = seededRepo();
  try {
    attachProductGate(repo, "node");
    const path = join(repo, "scripts/trio-product-gate.mjs");
    const edited = readFileSync(path, "utf8") + "\nconsole.log('hand edit');\n";
    const marker = "const TRIO_GATE_" + "SHA256 = ";
    const quote = String.fromCharCode(34);
    const body = edited.split("\n").map((line) => (line.startsWith(marker + quote) ? marker + quote + quote + ";" : line)).join("\n");
    const digest = createHash("sha256").update(body).digest("hex");
    const forged = edited.replace(/const TRIO_GATE_SHA256 = "[0-9a-f]*";/, marker + quote + digest + quote + ";");
    assert.notEqual(forged, edited);
    writeFileSync(path, forged);
    const problems = pathOwnershipProblems(repo, undefined, "alpha");
    assert.equal(problems.some((line) => line.includes("scripts/trio-product-gate.mjs") && line.includes("delta")), true, problems.join("\n"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("#289 a gate script generated for a different stack is stopped", () => {
  const repo = seededRepo();
  try {
    attachProductGate(repo, "node");
    write(repo, "scripts/trio-product-gate.mjs", productGateScript("nextjs"));
    const problems = pathOwnershipProblems(repo, undefined, "alpha");
    assert.equal(problems.some((line) => line.includes("scripts/trio-product-gate.mjs") && line.includes("delta")), true, problems.join("\n"));
    write(repo, "scripts/trio-product-gate.mjs", productGateScript("nestjs"));
    const nest = pathOwnershipProblems(repo, undefined, "alpha");
    assert.equal(nest.some((line) => line.includes("scripts/trio-product-gate.mjs") && line.includes("delta")), true, nest.join("\n"));
    write(repo, "scripts/trio-product-gate.mjs", productGateScript("node"));
    assert.deepEqual(pathOwnershipProblems(repo, undefined, "alpha"), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
