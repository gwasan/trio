import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

function temp(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR || "/tmp", prefix));
}

function executable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

test("cleanup removes throwaway containers and the replaced rehearsal image when a script fails partway", () => {
  const dir = temp("trio-cleanup-fail-");
  const log = join(dir, "docker.log");
  const docker = join(dir, "docker");
  executable(docker, "#!/bin/sh\necho \"$@\" >> \"" + log + "\"\nexit 0\n");
  const driver = join(dir, "fail-partway.ts");
  writeFileSync(driver, [
    "import { installRehearsalExitCleanup, rememberReplacedImages, trackThrowawayContainer } from " + JSON.stringify(join(process.cwd(), "scripts/rehearsal-cleanup.ts")) + ";",
    "installRehearsalExitCleanup(process.env.TRIO_DOCKER);",
    "trackThrowawayContainer(\"trio-release-rehearsal-throwaway\");",
    "rememberReplacedImages([\"trio-release-rehearsal:replaced\"], \"trio-release-rehearsal:current\");",
    "throw new Error(\"failed partway\");",
    "",
  ].join("\n"));
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", driver], {
    encoding: "utf8",
    env: { ...process.env, TRIO_DOCKER: docker },
  });
  assert.notEqual(ran.status, 0, ran.stdout + ran.stderr);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /rm -f trio-release-rehearsal-throwaway/);
  assert.match(calls, /rmi -f trio-release-rehearsal:replaced/);
});

test("the rehearsal build refuses to start when root inode or disk use is above 85%", () => {
  const dir = temp("trio-capacity-");
  const df = join(dir, "df");
  executable(df, "#!/bin/sh\nif [ \"$1\" = \"-i\" ]; then\n  printf 'Filesystem Inodes IUsed IFree IUse%% Mounted on\\n/dev/root 100 90 10 90%% /\\n'\nelse\n  printf 'Filesystem Size Used Avail Use%% Mounted on\\n/dev/root 100 40 60 40%% /\\n'\nfi\n");
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/rehearse-release.ts", dir], {
    encoding: "utf8",
    env: { ...process.env, TRIO_DF: df, TRIO_DOCKER: join(dir, "missing-docker") },
  });
  const out = String(ran.stdout) + String(ran.stderr);
  assert.notEqual(ran.status, 0, out);
  assert.match(out, /root inode use is 90%, above 85%/);
  assert.match(out, /Refusing to start the build/);

  const proof = spawnSync("bash", ["scripts/container-proof.sh", dir], {
    encoding: "utf8",
    env: { ...process.env, TRIO_DF: df },
  });
  const proofOut = String(proof.stdout) + String(proof.stderr);
  assert.notEqual(proof.status, 0, proofOut);
  assert.match(proofOut, /above 85%/);

  const dfDisk = join(dir, "df-disk");
  executable(dfDisk, "#!/bin/sh\nif [ \"$1\" = \"-i\" ]; then\n  printf 'Filesystem Inodes IUsed IFree IUse%% Mounted on\\n/dev/root 100 40 60 40%% /\\n'\nelse\n  printf 'Filesystem Size Used Avail Use%% Mounted on\\n/dev/root 100 90 10 90%% /\\n'\nfi\n");
  const ranDisk = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/rehearse-release.ts", dir], {
    encoding: "utf8",
    env: { ...process.env, TRIO_DF: dfDisk, TRIO_DOCKER: join(dir, "missing-docker") },
  });
  const outDisk = String(ranDisk.stdout) + String(ranDisk.stderr);
  assert.notEqual(ranDisk.status, 0, outDisk);
  assert.match(outDisk, /root disk use is 90%, above 85%/);
  assert.match(outDisk, /Refusing to start the build/);

  const proofDisk = spawnSync("bash", ["scripts/container-proof.sh", dir], {
    encoding: "utf8",
    env: { ...process.env, TRIO_DF: dfDisk },
  });
  const proofDiskOut = String(proofDisk.stdout) + String(proofDisk.stderr);
  assert.notEqual(proofDisk.status, 0, proofDiskOut);
  assert.match(proofDiskOut, /above 85%/);
});
