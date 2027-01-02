import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { bootProductHttp } from "../platform/workspace/src/product-gate.ts";
import { preRunProductGate, prepareMonorepoBaseline } from "../platform/workspace/src/scaffold-prepare.ts";
import { replayFourthBuilder } from "./replay-fourth-builder.ts";
import { replaySixthBuilder } from "./replay-sixth-builder.ts";
import { applyReplay, cloneBaseline, command, commitChanges, fixtureMetadata, removeClone, type ReplayName } from "./replay-builder.ts";

function relevant(findings: string[]): string[] {
  const lines = findings.flatMap((finding, index) => {
    const parts = finding.split(String.fromCharCode(10));
    return parts.filter((line, i) => i === 0 || line.includes("Fix:") || line.includes("error TS") || line.includes("Error:") || line.includes("No tests found")).map((line) => String(index + 1) + ": " + line.trim());
  });
  return [...new Set(lines)];
}

export async function rehearseBuilderReplays(baseline: string, output?: string) {
  const evidence: Record<string, unknown> = { baseline: command(baseline, "git", ["rev-parse", "HEAD"]).out.trim(), modelCalls: 0 };
  const save = () => {
    if (output !== undefined) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      writeFileSync(resolve(output), JSON.stringify(evidence, null, 2) + String.fromCharCode(10));
    }
  };
  const install = (dir: string) => command(dir, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
  const gate = (dir: string) => command(dir, process.execPath, ["scripts/trio-product-gate.mjs"], true);

  const original = cloneBaseline(baseline, "f44f177");
  try {
    prepareMonorepoBaseline(original);
    const prepared = original;
    for (const app of ["truecontact-api", "truecontact-web"]) {
      const dir = join(prepared, "apps", app);
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string };
      const docker = readFileSync(join(dir, "Dockerfile"), "utf8");
      assert.ok(docker.includes("turbo prune " + pkg.name + " --docker"), docker);
    }
    evidence.preparedOriginal = { ok: true };
  } finally {
    removeClone(original);
  }

  const base = cloneBaseline(baseline);
  try {
    const preOutput: string[] = [];
    const pre = await preRunProductGate(base, (output) => preOutput.push(output));
    console.log("baseline pre-run", JSON.stringify({ ok: pre.ok, findings: relevant(pre.findings) }));
    if (!pre.ok) console.log(["baseline pre-run full output", ...preOutput, "baseline pre-run findings", ...pre.findings].join(String.fromCharCode(10)));
    evidence.baselinePreRun = pre;
    save();
    assert.equal(pre.ok, true, relevant(pre.findings).join(String.fromCharCode(10)));
    install(base);
    command(base, "pnpm", ["run", "build"]);
    const boot = await bootProductHttp(base);
    const currentGate = gate(base);
    console.log("baseline boot", JSON.stringify(boot));
    console.log("baseline gate", JSON.stringify(currentGate));
    evidence.baselineBoot = boot;
    evidence.baselineGate = currentGate;
    save();
    assert.equal(boot.ok, true, boot.out);
    assert.equal(boot.out.includes("favicon"), false);
    assert.equal(currentGate.status, 0, currentGate.out);
  } finally {
    removeClone(base);
  }

  for (const name of ["first-f44f177", "second-8f14ba2"] as ReplayName[]) {
    const dir = cloneBaseline(baseline);
    try {
      const conflicts = applyReplay(dir, name, false);
      commitChanges(dir, "Replay recorded builder change " + name);
      install(dir);
      const initialGate = gate(dir);
      const pre = await preRunProductGate(dir);
      const preText = pre.findings.join(String.fromCharCode(10));
      const entry: Record<string, unknown> = {
        recordedFailures: fixtureMetadata(name).recordedFailures,
        conflictsResolvedToRecordedBuilderContent: conflicts,
        gate: initialGate,
        preRun: pre,
      };
      evidence[name] = entry;
      save();
      console.log(name + " gate", JSON.stringify(initialGate));
      console.log(name + " pre-run", JSON.stringify({ ok: pre.ok, findings: relevant(pre.findings) }));
      assert.equal(pre.ok, false, name + " must be rejected");
      assert.notEqual(initialGate.status, 0, name + " gate must reject");
      assert.equal(preText.includes("Serve HTTP 204 for GET /favicon.ico"), false);

      if (name === "first-f44f177") {
        assert.ok(initialGate.out.includes("apps/truecontact-web/Dockerfile runs turbo prune truecontact-web"), initialGate.out);
        assert.ok(preText.includes("@nestjs/terminus"), preText);
        command(dir, "git", ["checkout", "origin/main", "--", "apps/truecontact-api/Dockerfile", "apps/truecontact-web/Dockerfile"]);
        commitChanges(dir, "Compare replay with prepared Dockerfiles");
        const withPrepared = gate(dir);
        entry.gateWithPreparedDockerfiles = withPrepared;
        console.log(name + " gate with prepared Dockerfiles", JSON.stringify(withPrepared));
        assert.notEqual(withPrepared.status, 0);
        assert.equal(withPrepared.out.includes("runs turbo prune"), false);
      } else {
        const report = "apps/truecontact-web/playwright-report/index.html";
        assert.equal(existsSync(join(dir, report)), true);
        assert.equal(command(dir, "git", ["check-ignore", "-q", report], true).status, 0);
        assert.ok(initialGate.out.includes("Next.js products require Playwright journey tests"), initialGate.out);
        assert.ok(preText.includes("Playwright does not discover journey tests in apps/truecontact-web"), preText);
        assert.equal((preText + initialGate.out).includes(report + " is missing the mobile viewport meta tag"), false);
        command(dir, "git", ["add", "-f", report]);
        commitChanges(dir, "Check that a tracked report is rejected");
        const tracked = gate(dir);
        entry.gateWithTrackedReport = tracked;
        console.log(name + " gate with tracked report", JSON.stringify(tracked));
        command(dir, "git", ["rm", "-q", "--cached", report]);
        commitChanges(dir, "Remove report from tracking");
        const after = gate(dir);
        assert.equal(after.out, initialGate.out);
      }
      save();
    } finally {
      removeClone(dir);
    }
  }
  evidence["fourth-8c914bb"] = replayFourthBuilder(baseline);
  save();
  console.log("fourth-8c914bb replay: ok");
  evidence["sixth-094cc77"] = replaySixthBuilder(baseline);
  save();
  console.log("sixth-094cc77 replay: ok");
  return evidence;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseline = process.argv[2] ?? process.env.TRIO_REPLAY_BASELINE;
  if (!baseline) throw new Error("Usage: rehearse-builder-replays.ts <prepared-baseline> [output.json]");
  await rehearseBuilderReplays(resolve(baseline), process.argv[3]);
}
