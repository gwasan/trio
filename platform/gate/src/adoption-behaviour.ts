import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bareTrioAddSucceeds, documentedAddCreatesTeam } from "../../../packages/cli/src/app-commands.ts";
import { createApp, NEUTRAL_OWNER, neutralGitUrl, writtenIdentity, type CreateAppIdentity } from "../../../packages/cli/src/new-app.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

/** The identity create-trio used to copy out of the template. */
const COPIED_URL = "https://github.com/example-owner/example-app.git";
const COPIED_LOGIN = "gwasan";
const COPIED_APP = "trio-app";

export type AppIdentitySample = {
  readonly name: string;
  readonly owner: string;
  readonly host: string;
  readonly supplied: boolean;
};

let fakeDir: string | undefined;

function fakePnpmEnv(): NodeJS.ProcessEnv {
  if (fakeDir === undefined) {
    fakeDir = createTempDir("trio-fake-pnpm-");
    writeFileSync(join(fakeDir, "pnpm"), "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo 10.33.4; exit 0; fi\nexit 0\n");
    chmodSync(join(fakeDir, "pnpm"), 0o755);
  }
  return { ...process.env, PATH: `${fakeDir}:${process.env.PATH ?? ""}` };
}

function expectedIdentity(sample: AppIdentitySample): { readonly app: string; readonly repo: string; readonly owner: string } {
  const repo = `https://${sample.host}.example/${sample.name}.git`;
  return {
    app: sample.name,
    repo: sample.supplied ? repo : neutralGitUrl(sample.name),
    owner: sample.supplied ? sample.owner : NEUTRAL_OWNER,
  };
}

/** The written app name, git url, and owner are the caller's, never the copied framework identity. */
export function newAppIdentityHolds(sample: AppIdentitySample): boolean {
  const parent = createTempDir("trio-id-");
  try {
    const dir = join(parent, sample.name);
    const expected = expectedIdentity(sample);
    const identity: CreateAppIdentity = sample.supplied ? { repo: expected.repo, owner: expected.owner } : {};
    if (createApp(dir, fakePnpmEnv(), parent, identity) !== 0) return false;
    const written = writtenIdentity(dir);
    if (written === undefined) return false;
    const callerAskedForCopiedLogin = sample.supplied && sample.owner === COPIED_LOGIN;
    return (
      written.app === expected.app &&
      written.url === expected.repo &&
      written.login === expected.owner &&
      written.url !== COPIED_URL &&
      written.app !== COPIED_APP &&
      (callerAskedForCopiedLogin || written.login !== COPIED_LOGIN)
    );
  } finally {
    deleteTempDir(parent);
  }
}

/** The old copy matched the caller only when the caller asked for the copied identity. */
export function oldNewAppIdentityHolds(sample: AppIdentitySample): boolean {
  const expected = expectedIdentity(sample);
  return expected.app === COPIED_APP && expected.repo === COPIED_URL && expected.owner === COPIED_LOGIN;
}

/** The README add-team line creates that team. */
export function documentedAddHolds(team: string): boolean {
  const parent = createTempDir("trio-cmd-");
  try {
    const dir = join(parent, "shop");
    if (createApp(dir, fakePnpmEnv(), parent) !== 0) return false;
    rmSync(join(dir, "pnpm-lock.yaml"), { force: true });
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    return documentedAddCreatesTeam(readme, dir, team);
  } finally {
    deleteTempDir(parent);
  }
}

/** A bare `trio` on PATH does not create the team. */
export function oldDocumentedAddHolds(team: string): boolean {
  const parent = createTempDir("trio-old-cmd-");
  try {
    const env = { ...process.env, PATH: "/usr/bin:/bin" };
    return bareTrioAddSucceeds(team, parent, env);
  } finally {
    deleteTempDir(parent);
  }
}
