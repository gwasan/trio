import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadIdentities } from "./identities.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { layoutProblems } from "./layout.ts";
import { REQUIRED_TEAMS } from "./teams.ts";

export type CodeownerLine = { readonly pattern: string; readonly owners: readonly string[] };

export function parseCodeowners(text: string): readonly CodeownerLine[] {
  const lines: CodeownerLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const pattern = parts[0];
    if (pattern === undefined) continue;
    lines.push({ pattern, owners: parts.slice(1).filter((part) => part.startsWith("@")) });
  }
  return lines;
}

const platformPatterns = [
  "/platform/",
  "/deploy/",
  "/config/base.yaml",
  "/config/schema/",
  "/config/transitions.yaml",
  "/specs/platform/",
  "/.github/",
  "/CODEOWNERS",
  "/Makefile",
] as const;

export function checkOwnership(root: string): readonly string[] {
  const text = readFileSync(join(root, "CODEOWNERS"), "utf8");
  const problems: string[] = [...layoutProblems(root)];
  if (!text.includes("Placeholder owner: @gwasan")) {
    problems.push(
      "Fix: note in a CODEOWNERS comment that @gwasan is the placeholder owner, and that a GitHub App identity can be added later in config/base.yaml.",
    );
  }
  const lines = parseCodeowners(text);
  const identities = loadIdentities(root);
  const userLogins = identities
    .filter((identity) => identity.kind === "user")
    .map((identity) => identity.login);

  const required = [
    ...platformPatterns,
    ...REQUIRED_TEAMS.flatMap((team) => [
      `/apis/${team}/`,
      `/screens/${team}/`,
      `/specs/${team}/`,
      `/config/teams/${team}/`,
    ]),
  ];

  for (const pattern of required) {
    const line = lines.find((candidate) => candidate.pattern === pattern);
    if (line === undefined) {
      const owner = userLogins[0] ?? "gwasan";
      problems.push(`Fix: add this line to CODEOWNERS: ${pattern} @${owner}`);
      continue;
    }
    if (line.owners.length === 0) {
      problems.push(`Fix: ${pattern} in CODEOWNERS needs an owner, for example @gwasan.`);
      continue;
    }
    for (const owner of line.owners) {
      const login = owner.slice(1);
      const known = identities.find(
        (identity) => identity.kind === "user" && identity.login.toLowerCase() === login.toLowerCase(),
      );
      if (known === undefined) {
        problems.push(
          `Fix: ${owner} on ${pattern} is not a kind: user identity in config/base.yaml. Add the identity or change the line. A GitHub App is configured as kind: github_app and is not written into CODEOWNERS.`,
        );
      }
    }
  }

  return problems;
}

if (isDirectRun(import.meta.url)) {
  const problems = checkOwnership(repoRoot(import.meta.url));
  if (problems.length === 0) {
    console.log("ownership: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}
