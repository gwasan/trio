import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { loadTargetRepos } from "../src/config.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { optionCardSchema } from "../src/schema.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

test("after two attempts fail the same gate, the chief of staff reports the premise in chat", { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-294-premise-chat-"));
  const saved = { ...process.env };
  const dataDir = join(root, "data");
  const store = openTeamStore({ team: "team-a", dataDir });
  try {
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    process.env.TRIO_DELIVERY_MODE = "github";
    process.env.GH_TOKEN = "premise-test";
    write(root, "trio.config.yaml", "defaultOwner: team-a\nteams:\n  - team-a\n  - team-b\n");
    write(
      root,
      "config/teams/team-a/team.yaml",
      ["team: team-a", "targetRepos:", "  - name: platform-app", "    repo: example/platform-app", "    defaultBranch: main", "    path: products/platform-app", "    ownedPaths:", '      - "apps/web/app/billing/**"', ""].join("\n"),
    );
    write(
      root,
      "config/teams/team-b/team.yaml",
      ["team: team-b", "targetRepos:", "  - name: platform-app", "    repo: example/platform-app", "    defaultBranch: main", "    path: products/platform-app", "    ownedPaths:", '      - "apps/web/app/support/**"', ""].join("\n"),
    );
    const repo = join(root, "products/platform-app");
    write(repo, "package.json", JSON.stringify({ name: "platform-app", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(repo, "server.js", "module.exports = {};\n");
    write(repo, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"ok\", () => {});\n");
    write(repo, "apps/web/app/billing/page.tsx", "export const billing = 1;\n");
    write(repo, "apps/web/app/support/page.tsx", "export const supportMarker = 2;\n");
    attachProductGate(repo, "node");
    linkBrowserCheckers(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");
    const bare = join(root, "remotes", "example", "platform-app.git");
    mkdirSync(dirname(bare), { recursive: true });
    git(root, "clone", "-q", "--bare", repo, bare);
    const gitconfig = join(root, "gitconfig");
    writeFileSync(gitconfig, "[url \"" + join(root, "remotes") + "/\"]\n\tinsteadOf = https://github.com/\n");
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho https://github.com/example/platform-app/pull/1\n");
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = bin + ":" + (process.env.PATH ?? "");

    let writes = 0;
    const provider: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        writes += 1;
        if (writes % 2 === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [{ id: "w" + String(writes), name: "write_file", input: { path: "apps/web/app/billing/page.tsx", content: "export const billing = ;\n" } }],
          };
        }
        const checkout = join(dataDir, "teams/team-a/checkout/example__platform-app");
        const tree = worktreeTreeHash(checkout);
        writeGateStamp(checkout, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(checkout), tree);
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      configRoot: root,
      targetRepos: loadTargetRepos(root, "team-a"),
      provider,
      engineerProvider: provider,
    };
    await handleChat(ctx, "chief-of-staff", "Update the billing page");
    const planBlock = store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card" && optionCardSchema.safeParse(block.payload).success && optionCardSchema.parse(block.payload).purpose === "plan");
    assert.ok(planBlock !== undefined, JSON.stringify(store.listMessages("chief-of-staff").map((message) => message.text)));
    const plan = optionCardSchema.parse(planBlock.payload);
    await handleSelect(ctx, "chief-of-staff", { cardId: plan.id, optionIds: ["approve-build"] });
    const replies = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").map((message) => message.text);
    const premise = replies.find((text) => text.includes("Premise:"));
    assert.ok(premise !== undefined, replies.join("\n---\n"));
    assert.match(premise, /Stopped after two attempts/);
    assert.match(premise, /Alternatives:/);
  } finally {
    store.close();
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
