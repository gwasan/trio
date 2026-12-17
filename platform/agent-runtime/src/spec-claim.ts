import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SpecAttempt = "written" | "retry" | "escalate" | "stall";

const plainName = /^[A-Za-z0-9-]+$/;

/**
 * A model that says it wrote a spec is not done until the file is on disk.
 * A missing file retries on the next ladder rung, then escalates. It is never success.
 */
export function specAttemptOutcome(input: {
  claimedWritten: boolean;
  fileExists: boolean;
  rung: number;
  ladderLength: number;
}): SpecAttempt {
  if (input.claimedWritten && input.fileExists) return "written";
  if (!input.claimedWritten) return "stall";
  if (input.rung + 1 < input.ladderLength) return "retry";
  return "escalate";
}

export function claimsWrittenSpec(text: string): boolean {
  return /\bwritten\b/i.test(text) && /\bspec\b/i.test(text);
}

export function specFileReady(root: string, team: string, identifier: string): boolean {
  if (!plainName.test(team) || !plainName.test(identifier)) return false;
  const file = join(root, "specs", team, `${identifier}.md`);
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  return text.includes(`identifier: ${identifier}`) && /number:\s*1\b/.test(text);
}
