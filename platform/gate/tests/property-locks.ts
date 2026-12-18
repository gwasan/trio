import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";

import { bugCases } from "../src/bug-properties.ts";
import { schemaWorkerCpuMicros } from "../src/schema-check.ts";

export const counterexamples: Record<string, string> = {
  "bug: PR2 retries stay within the bound": "[3]",
  "bug: PR3 team tsconfig cannot turn strict off": '["strict"]',
  "bug: PR4 extra CODEOWNERS line": '["*"]',
  "bug: PR4 repeated CODEOWNERS line": '["/platform/"]',
  "bug: PR4 stale approval": '[{"head":"aaaa1","other":"bbbb1"}]',
  "bug: PR4 author approval does not cover another team": '["a"]',
  "bug: PR4 secret value in config": '["value1000"]',
  "bug: PR4 raw token in config": '["AKIA0000000000000000"]',
  "bug: PR4 model ladder order":
    '[["qwen.qwen3-coder-30b-a3b-v1:0","openai.gpt-oss-20b-1:0","openai.gpt-oss-120b-1:0"]]',
  "bug: PR4 overlay cannot set approvals": '["approvals"]',
  "bug: PR4 createRequire cannot cross a team": '["import { createRequire } from \\"node:module\\";\\n"]',
  "bug: PR4 test.only fails the gate": '["test.only"]',
  "bug: PR4 skipped node test": '["test.skip"]',
  "bug: PR5 test.todo fails the gate": '["test.todo"]',
  "bug: PR5 Playwright retries stay at 0": "[1]",
  "bug: PR5 Playwright skip fails the run": "[1]",
  "bug: PR5 shadow CODEOWNERS file": '[".github/CODEOWNERS"]',
  "bug: PR5 dot folder under a team root": '[".hidden"]',
  "bug: PR5 path with dotdot": '["apps/payments/api/../orders/src/index.ts"]',
  "bug: PR5 cast still bans process": '["(process as any).binding(\\"fs\\")"]',
  "bug: PR5 team file must be TypeScript": '[".cjs"]',
  "bug: PR5 computed import": '["import(\\"node:\\" + \\"fs\\");\\n"]',
  "bug: PR7 duplicate spec ids": '["a"]',
  "bug: PR7 team source without a test": '["a"]',
  "bug: PR9 TLA move outside the yaml list": '["building"]',
  "bug: PR9 deadlock check stays on": '[" "]',
  "bug: PR10 destroy with no state": '["pw100000"]',
  "bug: PR10 outputs do not print a password": '["random_password"]',
  "bug: PR12 spike list matches transitions.yaml": '["Requested"]',
  "bug: PR12 local gate runs TLC": "[false]",
  "bug: PR12 workflow has no actions write": '["  "]',
  "bug: PR13 deleted test does not count": '["a"]',
  "bug: PR13 comment-only test file": '["a"]',
  "bug: PR13 plain rename is not a changed test": '["a"]',
  "bug: PR13 MD and specs root duplicates": '[{"id":"a","kind":"MD"}]',
  "bug: PR13 writeSpec removes cross-team copies": '[{"id":"a","ext":"md","folder":"orders"}]',
  "bug: PR13 aliased test import is a real call": '["check"]',
  "bug: PR16 spike guard is compared": '["\\"tester_fail\\", "]',
  "bug: PR16 spike retry bound is compared": "[4]",
  "bug: PR16 mutated tree exits 1": '["\\"tester_fail\\", "]',
  "bug: R099 rename still counts as a test": '[{"name":"a","kind":"comment"}]',
  "bug: aliased test import should count": '["check"]',
  "bug: issue 8 computed constructor": '["const k = \\"constructor\\";\\nf[k];\\n"]',
  "bug: constructor destructure or reassigned key":
    '["const { constructor: c } = obj;\\nexport const x = c;\\n"]',
  "bug: comment-only copy is not a new test": '[{"name":"a","kind":"comment"}]',
  "bug: PR15 spend never decreases": '[{"cap":1,"tokens":1}]',
  "bug: envValue is declared once and hides an empty value": '["a"]',
  "bug: unknown config key stays structural": '["a"]',
  "bug: a routine error does not repeat the entry": '["a"]',
  "bug: the packed spike compile can see the runtime package": '["a"]',
  "bug: the payments screen check matches the chat panel": '["a"]',
  "bug: a credential header must be an env reference": '["a"]',
  "bug: the unused trio bin is not a second step list": '["a"]',
  "bug: a registry rate limit is retried": '["a"]',
  "bug: an image digest is not an email": '["public.ecr.aws/docker/library/a:a@sha256:0000000000000000000000000000000000000000000000000000000000000000"]',
  "bug: the constructor scanner is not deleted with dist": '["a"]',
  "bug: issue 49 memory is sqlite": '[{"backend":"mem0","team":"a","other":"a","text":"a"}]',
  "bug: issue 57 provider comes from the registry": '[{"name":"openai-compatible","configured":[]}]',
  "bug: issue 69 a git tag prepare is approved":
    '[{"version":"12.29.0","commit":"0000000000000000000000000000000000000000","form":"clone"}]',
  "bug: issue 71 the portal starts without the runtime package": '[{"team":"a","kind":"health"}]',
  "bug: issue 72 the runtime tarball does not depend on itself":
    '[{"name":"yaml","spec":"^2.8.1","self":"file:../../platform/agent-runtime"}]',
  "bug: issue 107 a packed trio package does not depend on a tarball url":
    '[{"field":"dependencies","name":"@trio/runtime","spec":"https://github.com/gwasan/trio/releases/download/v0.0.0/trio-runtime-0.0.0.tgz"}]',
  "bug: issue 76 a new app starts from an empty folder": '["tarball"]',
  "bug: issue 87 a new app keeps the caller's git url and owner":
    '[{"name":"a","owner":"a","host":"a","supplied":false}]',
  "bug: issue 88 the generated README add command creates the team": '["a"]',
  "bug: issue 89 a release tarball install does not build cpu-features": '["a"]',
  "bug: issue 92 the gate installs the commit tarball": '["0.0.0"]',
  "bug: issue 112 add team installs declared dependencies":
    '[{"pnpm":"10.33.4","team":"a","stack":"nextjs"}]',
  "bug: issue 114 next dev does not write AGENTS.md": '[{"team":"ta","rooted":false}]',
  "bug: issue 117 stopping dev leaves no server": '[{"pnpm":"10.33.4","area":"api"}]',
  "bug: issue 119 a placeholder git url is refused before tofu":
    '[{"url":"https://example.invalid/a.git","reachable":false}]',
  "bug: issue 127 smoke streams each check result": '[{"failed":0,"status":500}]',
  "bug: issue 132 a umask 077 checkout stays readable by containers": '[{"files":[{"path":"a","executable":false},{"path":"deploy/aws/keep.txt"}],"renderUmask":18}]',
  "bug: issue 136 Bedrock signature double-encodes the canonical path": '[{"modelId":"openai.gpt-oss-20b-1:0","text":"","seconds":0}]',
  "bug: issue 124 a spend cap passes the app schema": '[{"kind":"positive","cents":1}]',
  "bug: issue 126 live deploy installs buildx 0.17.0 or later":
    '[{"machine":"aarch64","reported":"github.com/docker/buildx v0.0.0 abc","stock":"0.12.2"}]',
  "bug: issue 140 live stack serves portal at / and routes /<team> without blank pages": '[{"teams":["a0"]}]',
};

export const parallelPropertyFiles: Record<string, readonly string[]> = {
  "bug-properties-only.test.ts": ["bug: PR4 test.only fails the gate"],
  "bug-properties-skip.test.ts": ["bug: PR4 skipped node test"],
  "bug-properties-todo.test.ts": ["bug: PR5 test.todo fails the gate"],
  "bug-properties-cli.test.ts": ["bug: PR16 mutated tree exits 1"],
  "bug-properties-scan.test.ts": [
    "bug: PR4 createRequire cannot cross a team",
    "bug: PR5 cast still bans process",
    "bug: PR5 team file must be TypeScript",
    "bug: PR5 computed import",
  ],
  "bug-properties-constructor.test.ts": [
    "bug: issue 8 computed constructor",
    "bug: constructor destructure or reassigned key",
  ],
  "bug-properties-owners.test.ts": [
    "bug: PR4 extra CODEOWNERS line",
    "bug: PR4 repeated CODEOWNERS line",
    "bug: PR5 shadow CODEOWNERS file",
  ],
  "bug-properties-git.test.ts": ["bug: issue 69 a git tag prepare is approved"],
  "bug-properties-release.test.ts": [
    "bug: issue 71 the portal starts without the runtime package",
    "bug: issue 72 the runtime tarball does not depend on itself",
    "bug: issue 107 a packed trio package does not depend on a tarball url",
  ],
  "bug-properties-readme.test.ts": ["bug: issue 76 a new app starts from an empty folder"],
  "bug-properties-gate-pack.test.ts": ["bug: issue 92 the gate installs the commit tarball"],
  "bug-properties-provider.test.ts": [
    "bug: issue 49 memory is sqlite",
    "bug: issue 57 provider comes from the registry",
  ],
  "bug-properties-spike.test.ts": [
    "bug: PR12 spike list matches transitions.yaml",
    "bug: PR16 spike guard is compared",
    "bug: PR16 spike retry bound is compared",
  ],
  "bug-properties-identity.test.ts": ["bug: issue 87 a new app keeps the caller's git url and owner"],
  "bug-properties-commands.test.ts": ["bug: issue 88 the generated README add command creates the team"],
  "bug-properties-tarball.test.ts": ["bug: issue 89 a release tarball install does not build cpu-features"],
  "bug-properties-team-install.test.ts": ["bug: issue 112 add team installs declared dependencies"],
  "bug-properties-dev-stop.test.ts": ["bug: issue 117 stopping dev leaves no server"],
  "bug-properties-spend-cap.test.ts": ["bug: issue 124 a spend cap passes the app schema"],
  "bug-properties-buildx.test.ts": ["bug: issue 126 live deploy installs buildx 0.17.0 or later"],
  "bug-properties-smoke-stream.test.ts": ["bug: issue 127 smoke streams each check result"],
  "bug-properties-umask.test.ts": ["bug: issue 132 a umask 077 checkout stays readable by containers"],
  "bug-properties-sigv4.test.ts": ["bug: issue 136 Bedrock signature double-encodes the canonical path"],
  "bug-properties-portal.test.ts": ["bug: issue 140 live stack serves portal at / and routes /<team> without blank pages"],
};

// Linux records waited children in /proc/self/stat. Userland CLK_TCK is 100.
const linuxClockTicks = 100;

function waitedChildCpuMicros(): number {
  if (process.platform !== "linux") return 0;
  const text = readFileSync("/proc/self/stat", "utf8");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const cutime = Number(fields[13]);
  const cstime = Number(fields[14]);
  if (!Number.isFinite(cutime) || !Number.isFinite(cstime)) {
    throw new Error("could not read waited child CPU time from /proc/self/stat");
  }
  return ((cutime + cstime) * 1_000_000) / linuxClockTicks;
}

function propertyCpuMicros(): number {
  const usage = process.cpuUsage();
  return usage.user + usage.system + waitedChildCpuMicros() + schemaWorkerCpuMicros();
}

/** Waiting inflates the clock. Parallel children inflate the CPU sum. The file's own cost is the lesser. */
export function propertyFileChargeMs(wallMs: number, cpuMs: number): number {
  return Math.min(wallMs, cpuMs);
}

function propertyFileLabel(): string {
  for (let i = process.argv.length - 1; i >= 0; i -= 1) {
    const arg = process.argv[i];
    if (arg !== undefined && arg.endsWith(".ts")) return arg.split("/").pop() ?? arg;
  }
  return "property-locks.ts";
}

// Seed 20261216 and 100 runs: the scanner file is about 7s and the main
// property file is about 5s. 30s is more than twice that cost. The same
// budget covers the property files beside it. A caller can tighten it, not raise it.
export const PROPERTY_FILE_BUDGET_MS = 30_000;

export function watchPropertyFile(budgetMs = PROPERTY_FILE_BUDGET_MS): void {
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > PROPERTY_FILE_BUDGET_MS) {
    throw new Error(`property file budget must be a whole number from 1 to ${PROPERTY_FILE_BUDGET_MS}ms`);
  }
  const startedCpu = propertyCpuMicros();
  const startedWall = Date.now();
  after(() => {
    const cpuMs = Math.round((propertyCpuMicros() - startedCpu) / 1000);
    const wallMs = Date.now() - startedWall;
    const chargedMs = propertyFileChargeMs(wallMs, cpuMs);
    process.stderr.write(
      `property-budget file=${propertyFileLabel()} hook=property-locks.ts wall=${wallMs} cpu=${cpuMs} charged=${chargedMs}\n`,
    );
    assert.ok(
      chargedMs < budgetMs,
      `this property file took ${chargedMs}ms (wall ${wallMs}ms, process CPU ${cpuMs}ms). Budget is ${budgetMs}ms.`,
    );
  });
}

export function registerProperties(names: readonly string[]): void {
  watchPropertyFile();
  const byName = new Map(bugCases.map((bug) => [bug.name, bug]));
  for (const name of names) {
    const bug = byName.get(name);
    test(name, () => {
      assert.ok(bug, `${name} is not a property`);
      assert.equal(bug.run(), counterexamples[name]);
    });
  }
}
