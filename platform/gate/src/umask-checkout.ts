import fc from "fast-check";

import {
  bootCheckout,
  oldUserDataSections,
  secretsStayPrivate,
  worldCanRead,
  type CheckoutFile,
} from "../../../deploy/aws/checkout-modes.mjs";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

export type UmaskSample = {
  readonly files: readonly CheckoutFile[];
  readonly renderUmask: number;
};

const name = fc
  .string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdefgh") })
  .filter((text) => text !== "git");

export const umaskSample: fc.Arbitrary<UmaskSample> = fc.record({
  files: fc
    .uniqueArray(
      fc.record({
        dir: fc.constantFrom("", "deploy", "apps/a/web", "bin", "deploy/aws"),
        name,
        executable: fc.boolean(),
      }),
      { minLength: 1, maxLength: 5, selector: (file) => file.dir + "/" + file.name },
    )
    .map((list) => [
      ...list.map((file) => ({ path: (file.dir === "" ? "" : file.dir + "/") + file.name, executable: file.executable })),
      { path: "deploy/aws/keep.txt" },
    ]),
  renderUmask: fc.constantFrom(0o022, 0o077),
});

let work: string | undefined;
const oldSections = () => oldUserDataSections();

function workDir(): string {
  work ??= createTempDir("trio-umask-property-");
  return work;
}

export function checkoutReadableHolds(sample: UmaskSample): boolean {
  return secretsAndReadable(bootCheckout({ workDir: workDir(), files: [...sample.files], renderUmask: sample.renderUmask }));
}

export function oldCheckoutReadableHolds(sample: UmaskSample): boolean {
  return secretsAndReadable(
    bootCheckout({
      workDir: workDir(),
      files: [...sample.files],
      renderUmask: sample.renderUmask,
      sections: oldSections(),
    }),
  );
}

function secretsAndReadable(result: ReturnType<typeof bootCheckout>): boolean {
  return worldCanRead(result) && secretsStayPrivate(result);
}

export function deleteUmaskScratch(): string | undefined {
  const dir = work;
  work = undefined;
  if (dir !== undefined) deleteTempDir(dir);
  return dir;
}
