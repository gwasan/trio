import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SpecAttempt = "written" | "retry" | "escalate" | "stall";

const plainName = /^[A-Za-z0-9-]+$/;

/**
 * A valid spec file is success only when the model also claimed it.
 * A missing file, claimed or not, retries the next ladder rung. The last rung
 * escalates when the model claimed a file, and stalls when it did not.
 */
export function specAttemptOutcome(input: {
  claimedWritten: boolean;
  fileExists: boolean;
  rung: number;
  ladderLength: number;
}): SpecAttempt {
  if (input.claimedWritten && input.fileExists) return "written";
  if (!input.fileExists && input.rung + 1 < input.ladderLength) return "retry";
  if (!input.fileExists && input.claimedWritten) return "escalate";
  return "stall";
}

export function claimsWrittenSpec(text: string): boolean {
  return /\bwritten\b/i.test(text) && /\bspec\b/i.test(text);
}

export function specFileReady(root: string, team: string, identifier: string): boolean {
  if (!plainName.test(team) || !plainName.test(identifier)) return false;
  const file = join(root, "specs", team, `${identifier}.md`);
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  const named =
    text.includes(`identifier: ${identifier}`) ||
    text.includes(`identifier: "${identifier}"`) ||
    text.includes(`identifier: '${identifier}'`);
  return named && /number:\s*1\b/.test(text);
}
