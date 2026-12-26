import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";

import { readScanRoots } from "./scan-roots.ts";
import { isDeclaredBuildOutput, readTeamStack } from "./stack-profile.ts";
import { locateTeam, teamFileClass } from "./team-source.ts";

function stackFor(root: string, fileRel: string): string {
  const located = locateTeam(fileRel);
  if (located === undefined || (located.area !== "api" && located.area !== "web")) return "plain";
  const base = located.prefix === "" ? root : join(root, located.prefix);
  return readTeamStack(base, located.team, located.area);
}

function commentAllowed(text: string, start: number, raw: string): boolean {
  const header = text.slice(0, start).trim() === "";
  if (header && (/SPDX-License-Identifier/.test(raw) || /\bLicense\b/.test(raw))) return true;
  if (/eslint-/.test(raw)) return true;
  if (/@(?:ts|tsx)-/.test(raw)) return true;
  if (/<reference\b/.test(raw)) return true;
  if (/biome-ignore/.test(raw)) return true;
  if (/v8 ignore|istanbul ignore/.test(raw)) return true;
  if (/^#!/.test(raw)) return true;
  if (/https:\/\//.test(raw)) return true;
  return false;
}

export function hasBannedComment(text: string): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.JSX, text);
  while (true) {
    const token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) return false;
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const start = scanner.getTokenPos();
    const raw = text.slice(start, scanner.getTextPos());
    if (commentAllowed(text, start, raw)) continue;
    return true;
  }
}

function walk(dir: string, root: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".turbo" || name === ".pnpm-shared-store") continue;
    if (name === ".gitkeep") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    const info = statSync(path);
    if (info.isDirectory()) {
      walk(path, root, files);
      continue;
    }
    const kind = teamFileClass(rel, stackFor(root, rel));
    if (kind !== "source" && kind !== "root") continue;
    files.push(rel);
  }
}

export function commentProblems(root: string): string[] {
  const files: string[] = [];
  for (const area of ["config/teams", ...readScanRoots(root)]) {
    walk(join(root, area), root, files);
  }
  const problems: string[] = [];
  for (const file of files) {
    if (!hasBannedComment(readFileSync(join(root, file), "utf8"))) continue;
    problems.push(
      `Fix: ${file} has a comment. Team code does not take comments. A license header at the top of the file, a tool directive such as eslint or @ts-, or a comment that cites an external https:// URL may stay.`,
    );
  }
  return problems;
}
