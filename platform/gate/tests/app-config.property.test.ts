import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { appOverlayProblems } from "../../../packages/cli/src/check.ts";
import { graphicalSettings, readGraphicalConfig } from "../../graphical-answers/src/config.ts";
import { unknownSchemaKeys } from "../src/check-config.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const schema = join(root, "config/schema/app.schema.json");
const seed = 20261216;
const runs = 100;
const defaults = { enabled: false, tokenEnv: "GITHUB_TOKEN", repository: "gwasan/trio" };

function appYaml(ui: string): string {
  return readFileSync(join(root, "template/app/trio.config.yaml"), "utf8")
    .replace("__TRIO_VERSION__", "0.2.1")
    .replace("graphical_answers: false", ui);
}

test("property: the app flag drives graphical answers and a raw token is not adopted", () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.stringMatching(/^[a-z]{1,8}$/),
      fc.stringMatching(/^[a-z]{1,8}$/),
      fc.stringMatching(/^sk-[A-Za-z0-9]{8,16}$/),
      (present, enabled, owner, repo, token) => {
        const source = {
          gitUrl: `https://github.com/${owner}/${repo}.git`,
          ...(present ? { ui: { graphical_answers: enabled, github_token: token } } : {}),
        };
        const settings = graphicalSettings(defaults, source);
        assert.equal(settings.enabled, present && enabled);
        assert.equal(settings.tokenEnv, "GITHUB_TOKEN");
        assert.equal(settings.repository, `${owner}/${repo}`);
        assert.equal(JSON.stringify(settings).includes(token), false);
      },
    ),
    { seed, numRuns: runs },
  );
});

test("property: an unknown or misplaced config key is rejected without echoing it", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("ui", "aws", "git", "document"),
      fc.boolean(),
      fc.stringMatching(/^qq[a-z]{1,6}$/),
      fc.stringMatching(/^vv[a-z0-9]{1,8}$/),
      fc.boolean(),
      (parent, useFlagName, extraKey, planted, enabled) => {
        const key = useFlagName ? "graphical_answers" : extraKey;
        const value = useFlagName ? String(enabled) : planted;
        const yaml = parent === "document" ? `${key}: ${value}\n` : `${parent}:\n  ${key}: ${value}\n`;
        const problems = unknownSchemaKeys(schema, "trio.config.yaml", yaml);
        const text = problems.join("\n");
        if (parent === "ui" && key === "graphical_answers") {
          assert.deepEqual(problems, []);
          const settings = graphicalSettings(defaults, { ui: { graphical_answers: enabled } });
          assert.equal(settings.enabled, enabled);
          return;
        }
        assert.equal(problems.length > 0, true);
        assert.equal(text.includes(key), false);
        assert.equal(text.includes(planted), false);
        assert.match(text, /unknown key/);
      },
    ),
    { seed, numRuns: runs },
  );
});

test("a partial ui.graphical_answers true turns the flag on and the gate accepts it", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-app-config-"));
  const base = join(dir, "base.yaml");
  const app = join(dir, "trio.config.yaml");
  try {
    writeFileSync(base, "ui:\n  graphical_answers: false\n  github_token: env:GITHUB_TOKEN\n  github_repository: gwasan/trio\n");
    writeFileSync(app, "git:\n  url: https://github.com/gwasan/trio-demo.git\nui:\n  graphical_answers: true\n");
    const settings = readGraphicalConfig(base, app);
    assert.equal(settings.enabled, true);
    assert.equal(settings.tokenEnv, "GITHUB_TOKEN");
    assert.equal(settings.repository, "gwasan/trio-demo");
    writeFileSync(join(dir, "trio.config.yaml"), appYaml("graphical_answers: true"));
    assert.deepEqual(appOverlayProblems(root, dir), []);
    const omitted = mkdtempSync(join(tmpdir(), "trio-app-off-"));
    try {
      writeFileSync(join(omitted, "trio.config.yaml"), appYaml("graphical_answers: false").replace(/ui:\n  graphical_answers: false\n/, ""));
      const off = readGraphicalConfig(base, join(omitted, "trio.config.yaml"));
      assert.equal(off.enabled, false);
    } finally {
      rmSync(omitted, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-boolean graphical_answers value fails the schema and the value is not echoed", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-app-type-"));
  try {
    writeFileSync(join(dir, "trio.config.yaml"), appYaml('graphical_answers: "qqyesqq"'));
    const problems = appOverlayProblems(root, dir).join("\n");
    assert.equal(problems.includes("qqyesqq"), false);
    assert.match(problems, /ui\.graphical_answers|must match the schema type|unknown key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
