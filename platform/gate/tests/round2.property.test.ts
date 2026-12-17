import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { DOCKER_FIX, requireDocker } from "../../agent-runtime/src/docker-required.ts";
import { specAttemptOutcome, specFileReady } from "../../agent-runtime/src/spec-claim.ts";
import { runFailureLine } from "../../../packages/cli/src/cli.ts";
import { createApp } from "../../../packages/cli/src/new-app.ts";
import { assignTeamPorts, planDev, portalPort, type DevPackage, type DevPorts } from "../../../packages/cli/src/dev-ports.ts";
import { missingPortalSettings } from "../../portal/src/access.ts";
import { renderPassword } from "../../portal/src/page.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;
const letters = fc.constantFrom(..."abcdefghij");
const teamName = fc.string({ minLength: 1, maxLength: 8, unit: letters }).map((value) => `t${value}`);

test("a claimed spec is success only when the file exists", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    team: teamName,
    id: teamName,
    claimedWritten: fc.boolean(),
    fileExists: fc.boolean(),
    rung: fc.integer({ min: 0, max: 4 }),
    ladderLength: fc.integer({ min: 1, max: 5 }),
  });
  fc.assert(
    fc.property(arbitrary, (sample) => {
      const dir = createTempDir("trio-spec-claim-");
      try {
        if (sample.fileExists) {
          mkdirSync(join(dir, "specs", sample.team), { recursive: true });
          writeFileSync(
            join(dir, "specs", sample.team, `${sample.id}.md`),
            `identifier: ${sample.id}\nchecks:\n  - { number: 1, says: "shows", test: "apps/${sample.team}/api/tests/check-1.test.ts" }\n`,
          );
        }
        const ready = specFileReady(dir, sample.team, sample.id);
        if (ready !== sample.fileExists) return false;
        const result = specAttemptOutcome({
          claimedWritten: sample.claimedWritten,
          fileExists: ready,
          rung: sample.rung,
          ladderLength: sample.ladderLength,
        });
        if (sample.claimedWritten && ready) return result === "written";
        if (!ready && sample.rung + 1 < sample.ladderLength) return result === "retry";
        if (!ready && sample.claimedWritten) return result === "escalate";
        return result === "stall";
      } finally {
        deleteTempDir(dir);
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(arbitrary, (sample) => {
      if (!(sample.claimedWritten && !sample.fileExists)) return true;
      return (
        specAttemptOutcome({
          claimedWritten: true,
          fileExists: false,
          rung: sample.rung,
          ladderLength: sample.ladderLength,
        }) === "written"
      );
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

test("a missing Docker daemon is not a successful engineer start", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const secret = fc.string({ minLength: 8, maxLength: 12, unit: fc.constantFrom(..."xyz") });
  fc.assert(
    fc.property(fc.boolean(), secret, (present, token) => {
      if (present) {
        requireDocker(true);
        return !DOCKER_FIX.includes(token);
      }
      try {
        requireDocker(false);
        return false;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return message.includes("Docker") && message.includes("Fix:") && message.includes("Install Docker") && !message.includes(token);
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(fc.boolean(), (present) => {
      if (present) return true;
      try {
        requireDocker(false);
        return true;
      } catch {
        return false;
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

test("a failed run prints one Fix line and leaves the secret out", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const secret = fc.string({ minLength: 8, maxLength: 16, unit: fc.constantFrom(..."xyz") });
  fc.assert(
    fc.property(secret, fc.boolean(), (token, docker) => {
      const failure = docker ? new Error(`${DOCKER_FIX}\n${token}\n    at run (cli.ts:1:1)`) : new Error(`boom ${token}`);
      const line = runFailureLine(failure);
      if (line.includes("\n") || line.includes(token) || line.includes("at run")) return false;
      if (docker) return line === DOCKER_FIX;
      return line === "Fix: the work item did not finish.";
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(secret, (token) => runFailureLine(new Error(`${DOCKER_FIX}\n${token}`)).includes(token)),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

test("the generated app ignores the sqlite memory file", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const dir = createTempDir("trio-memory-ignore-");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
    const ignored = (relative: string): boolean =>
      spawnSync("git", ["check-ignore", "-q", "--", relative], { cwd: dir }).status === 0;
    const folder = fc.string({ minLength: 1, maxLength: 8, unit: letters }).filter((value) => !value.includes("/"));
    fc.assert(
      fc.property(folder, (name) => {
        const memory = ignored(`${name}/memory.sqlite`) && ignored("memory.sqlite");
        const other = ignored(`${name}/note-${name}.txt`);
        return memory && !other;
      }),
      { seed: SEED, numRuns: RUNS },
    );
    const slipped = fc.check(
      fc.property(folder, (name) => ignored(`${name}/memory.sqlite`) === false),
      { seed: SEED, numRuns: RUNS },
    );
    assert.equal(slipped.failed, true);
  } finally {
    deleteTempDir(dir);
  }
});

test("dev starts the portal and each package that has a dev script on the configured port", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    portal: fc.integer({ min: 2000, max: 9000 }),
    webBase: fc.integer({ min: 2000, max: 9000 }),
    apiBase: fc.integer({ min: 2000, max: 9000 }),
    teams: fc.uniqueArray(teamName, { minLength: 1, maxLength: 4 }),
    dev: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
    envPort: fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 65535 }).map(String)),
  });
  fc.assert(
    fc.property(arbitrary, (sample) => {
      let ports: DevPorts = { portal: sample.portal, webBase: sample.webBase, apiBase: sample.apiBase, teams: {} };
      for (const team of sample.teams) ports = assignTeamPorts(ports, team);
      const again = sample.teams.reduce((doc, team) => assignTeamPorts(doc, team), ports);
      const used = new Set<number>([ports.portal]);
      for (const entry of Object.values(ports.teams)) {
        if (used.has(entry.web) || used.has(entry.api) || entry.web === entry.api) return false;
        if (entry.web <= ports.webBase || entry.api <= ports.apiBase) return false;
        used.add(entry.web);
        used.add(entry.api);
      }
      if (JSON.stringify(again.teams) !== JSON.stringify(ports.teams)) return false;
      const packages: DevPackage[] = [];
      sample.teams.forEach((team, index) => {
        packages.push({
          team,
          area: "web",
          hasDevScript: sample.dev[index] === true,
          cwd: `/app/apps/${team}/web`,
        });
        packages.push({
          team,
          area: "api",
          hasDevScript: sample.dev[index] !== true,
          cwd: `/app/apps/${team}/api`,
        });
      });
      const chosen = portalPort(ports.portal, sample.envPort);
      const plan = planDev({ ...ports, portal: chosen }, packages, {
        cwd: "/app",
        command: "node",
        args: ["server.js"],
      });
      const portal = plan[0];
      if (portal === undefined || portal.role !== "portal" || portal.port !== chosen) return false;
      const started = plan.slice(1);
      const expected = packages.filter((pkg) => pkg.hasDevScript);
      if (started.length !== expected.length) return false;
      return expected.every((pkg, index) => {
        const proc = started[index];
        const teamPorts = ports.teams[pkg.team];
        if (proc === undefined || teamPorts === undefined) return false;
        const port = pkg.area === "web" ? teamPorts.web : teamPorts.api;
        return proc.role === pkg.area && proc.team === pkg.team && proc.port === port && proc.cwd === pkg.cwd && proc.args.join(" ") === "run dev";
      });
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(arbitrary, (sample) => {
      let ports: DevPorts = { portal: sample.portal, webBase: sample.webBase, apiBase: sample.apiBase, teams: {} };
      for (const team of sample.teams) ports = assignTeamPorts(ports, team);
      const packages: DevPackage[] = sample.teams.map((team) => ({
        team,
        area: "web" as const,
        hasDevScript: true,
        cwd: `/app/apps/${team}/web`,
      }));
      const plan = planDev(ports, packages, { cwd: "/app", command: "node", args: ["server.js"] });
      return plan.every((proc) => proc.role === "portal");
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

test("a 401 names each missing portal setting and never the secret", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    secretsFileSet: fc.boolean(),
    devSecretsOn: fc.boolean(),
    secretsFileExists: fc.boolean(),
    secret: fc.string({ minLength: 8, maxLength: 16, unit: fc.constantFrom(..."xyz") }),
    team: teamName,
  });
  fc.assert(
    fc.property(arbitrary, (sample) => {
      const missing = missingPortalSettings(sample);
      const html = renderPassword(sample.team, [sample.team], missing);
      const names = missing.every((name) => html.includes(`Set ${name}.`));
      const hidden = !html.includes(sample.secret);
      const statusIsDenied = missing.length === 0 || names;
      return hidden && statusIsDenied && html.includes("<h1>Password</h1>");
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(arbitrary, (sample) => {
      const missing = missingPortalSettings(sample);
      const oldHtml = renderPassword(sample.team, [sample.team], []);
      if (missing.length === 0) return true;
      return missing.every((name) => oldHtml.includes(`Set ${name}.`));
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});
