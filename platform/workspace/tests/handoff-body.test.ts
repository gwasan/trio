import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { optionCardSchema } from "../src/schema.ts";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

test("a 500-character handoff request is preserved in full in the GitHub issue body", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-handoff-body-"));
  const saved = { ...process.env };
  const dataDir = join(scratch, "data");
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const remotes = join(scratch, "remotes");
    mkdirSync(join(scratch, "seed"), { recursive: true });
    git(join(scratch, "seed"), "init", "-b", "main");
    writeFileSync(join(scratch, "seed", "README.md"), "shop\n");
    git(join(scratch, "seed"), "add", ".");
    git(join(scratch, "seed"), "commit", "-m", "seed");
    mkdirSync(join(remotes, "example"), { recursive: true });
    git(scratch, "clone", "--bare", join(scratch, "seed"), join(remotes, "example/shop.git"));

    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then
  printf '%s\\n' "$@" > "$0.args"
  echo https://github.com/example/shop/issues/7
  exit 0
fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
echo https://github.com/example/shop/pull/2
`,
    );
    chmodSync(gh, 0o755);
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });

    const request =
      "Need a cross-team handoff to verification for the lookup contract covering websites and SMS sender IDs, plus any remaining identity checks, document uploads, retry windows, operator notes, and the exact fields verification must return before lookup can mark a contact as confirmed for outbound alerts.";
    const body = request.padEnd(500, ".");
    assert.equal(body.length, 500);

    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup", "verification"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", body);
    const card = optionCardSchema.parse(
      store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-handoff"] });
    const args = readFileSync(`${gh}.args`, "utf8");
    assert.equal(args.includes(body), true);
    assert.equal(store.listHandoffs()[0]?.summary?.includes(body) ?? false, true);
  } finally {
    store.close();
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});
