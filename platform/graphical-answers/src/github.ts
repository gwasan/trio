import { readFileSync } from "node:fs";

export type PullRequest = {
  readonly number: string;
  readonly title: string;
  readonly url: string;
  readonly merged: string;
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const tokenEnvName = /^[A-Z][A-Z0-9_]{0,63}$/;

export async function mergedPullRequests(input: {
  readonly repository: string;
  readonly token: string;
  readonly tokenEnv: string;
  readonly fixtures: boolean;
  readonly fixtureFile: string;
}): Promise<readonly PullRequest[]> {
  if (input.fixtures) return readFixture(input.fixtureFile);
  if (!repositoryPattern.test(input.repository)) throw new Error("Fix: the GitHub repository setting is not owner/name.");
  if (!tokenEnvName.test(input.tokenEnv)) throw new Error("Fix: the GitHub token setting is not an env:NAME reference.");
  if (input.token === "") throw new Error(`Fix: ${input.tokenEnv} is unset.`);
  const [owner, name] = input.repository.split("/");
  if (owner === undefined || name === undefined) throw new Error("Fix: the GitHub repository setting is not owner/name.");
  let response: Response;
  try {
    response = await fetch(`https://api.github.com/repos/${owner}/${name}/pulls?state=closed&per_page=30`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.token}`,
        "user-agent": "trio-graphical-answers",
      },
    });
  } catch {
    throw new Error("Fix: GitHub could not be reached.");
  }
  if (!response.ok) throw new Error(`Fix: GitHub returned ${response.status}.`);
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("Fix: GitHub returned an unexpected list.");
  return body.flatMap((item) => pullRequest(item, input.token)).sort((left, right) => right.merged.localeCompare(left.merged));
}

function readFixture(file: string): PullRequest[] {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => pullRequest(item, ""));
}

function pullRequest(item: unknown, token: string): PullRequest[] {
  if (typeof item !== "object" || item === null) return [];
  const record = item as Record<string, unknown>;
  const mergedAt = record.merged_at;
  if (typeof mergedAt !== "string" || mergedAt === "") return [];
  const number = record.number;
  const title = record.title;
  const url = record.html_url ?? record.url;
  if ((typeof number !== "number" && typeof number !== "string") || typeof title !== "string" || typeof url !== "string") return [];
  const row = { number: String(number), title, url, merged: mergedAt.slice(0, 10) };
  if (token !== "" && (row.title.includes(token) || row.url.includes(token) || row.number.includes(token))) return [];
  if (/[<>]/.test(`${row.number}${row.title}${row.url}${row.merged}`)) return [];
  return [row];
}
