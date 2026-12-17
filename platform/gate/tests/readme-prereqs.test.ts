import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { deployPrerequisiteProblems } from "../src/readme-prereqs.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);
const readme = readFileSync(join(root, "README.md"), "utf8");

function prerequisitesLine(markdown: string): string {
  const line = markdown.split("\n").find((item) => item.startsWith("- **AWS deploy prerequisites."));
  if (line === undefined) throw new Error("prerequisites bullet missing");
  return line;
}

function withoutToken(markdown: string, token: string): string {
  const line = prerequisitesLine(markdown);
  const removed = line.replace(token, "");
  assert.notEqual(removed, line);
  return markdown.replace(line, removed);
}

test("the requirements section names what deploy needs beforehand", () => {
  assert.deepEqual(deployPrerequisiteProblems(readme), []);
  const decoy = [
    "## What trio requires today",
    "",
    "- **Models.** The ladder uses Bedrock in ap-southeast-2.",
    "- **Deploy.** `trio deploy aws` deploys the app.",
    "",
    "## Install",
    "",
  ].join("\n");
  assert.deepEqual(deployPrerequisiteProblems(decoy), ["Fix: name the AWS deploy prerequisites before trio deploy aws."]);
});

test("dropping one prerequisite from that bullet is a failed docs check", () => {
  const gaps: ReadonlyArray<readonly [string, RegExp]> = [
    ["AWS_PROFILE", /AWS_PROFILE/],
    ["ap-southeast-2", /ap-southeast-2/],
    ["install", /install/],
    ["git.url", /git\.url/],
    ["git.ref", /git\.ref/],
  ];
  for (const [token, problem] of gaps) {
    const problems = deployPrerequisiteProblems(withoutToken(readme, token));
    assert.equal(problems.length, 1, token);
    assert.match(problems[0] ?? "", problem);
  }
  const line = prerequisitesLine(readme);
  const late = readme.replace(line, line.replace("Before", "After"));
  assert.match(deployPrerequisiteProblems(late)[0] ?? "", /before trio deploy aws/);
});
