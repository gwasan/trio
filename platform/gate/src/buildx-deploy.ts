import fc from "fast-check";
import { join } from "node:path";

import {
  bootPlugins,
  buildxCheckHolds,
  deployBuildxHolds,
  oldDeployBuildxHolds,
  oldUserDataFrom,
  readCompute,
  readTemplate,
  renderUserData,
  versionAtLeast,
} from "../../../deploy/aws/buildx-pin.mjs";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

export type BuildxSample = {
  readonly machine: "aarch64" | "x86_64";
  readonly reported: string;
  readonly stock: string;
};

let work: string | undefined;
let rendered: { current: string; old: string } | undefined;
const installCache = new Map<string, boolean>();

function workDir(): string {
  work ??= createTempDir("trio-buildx-property-");
  return work;
}

function templates(): { current: string; old: string } {
  if (rendered === undefined) {
    const template = readTemplate();
    const compute = readCompute();
    const before = oldUserDataFrom(template, compute);
    rendered = {
      current: renderUserData(template, compute),
      old: renderUserData(before.template, before.compute),
    };
  }
  return rendered;
}

function cached(key: string, compute: () => boolean): boolean {
  const seen = installCache.get(key);
  if (seen !== undefined) return seen;
  const value = compute();
  installCache.set(key, value);
  return value;
}

export function buildxDeployHolds(sample: BuildxSample): boolean {
  const { current } = templates();
  const installed = cached("current " + sample.machine + " " + sample.stock, () =>
    deployBuildxHolds(current, sample.machine, join(workDir(), "current"), sample.stock),
  );
  if (!installed) return false;
  return buildxCheckHolds(current, sample.machine, join(workDir(), "check"), sample.reported);
}

export function oldBuildxDeployHolds(sample: BuildxSample): boolean {
  const { old } = templates();
  return cached("old " + sample.machine + " " + sample.stock, () => {
    const boot = bootPlugins({ rendered: old, machine: sample.machine, workDir: join(workDir(), "old"), stockVersion: sample.stock });
    if (boot.installError !== null) return false;
    if (!versionAtLeast(boot.effective)) return false;
    return oldDeployBuildxHolds(old, sample.machine, join(workDir(), "old2"));
  });
}

export function deleteBuildxScratch(): string | undefined {
  const dir = work;
  work = undefined;
  rendered = undefined;
  installCache.clear();
  if (dir !== undefined) deleteTempDir(dir);
  return dir;
}

export const buildxSample: fc.Arbitrary<BuildxSample> = fc.record({
  machine: fc.constantFrom("aarch64" as const, "x86_64" as const),
  reported: fc.oneof(
    fc.constantFrom(
      "github.com/docker/buildx v0.12.2 48d9a6f",
      "github.com/docker/buildx v0.16.2 abc",
      "github.com/docker/buildx v0.17.0 abc",
      "github.com/docker/buildx v0.39.1 abc",
      "",
    ),
    fc
      .tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 9 }))
      .map(([major, minor, patch]) => "github.com/docker/buildx v" + major + "." + minor + "." + patch + " abc"),
  ),
  stock: fc.constantFrom("0.12.2", "0.11.2"),
});
