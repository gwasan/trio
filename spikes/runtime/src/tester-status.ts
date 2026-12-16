import { runtimeEnv } from "./scheduler.js";

/** The GitHub token already in the runtime environment. The gate workflow does not grant statuses: write. */
export function runtimeGithubToken(): string | undefined {
  return runtimeEnv("GH_TOKEN") ?? runtimeEnv("GITHUB_TOKEN");
}

function evidenceLink(repository: string, commit: string, evidence: string): string {
  if (/^https?:\/\//.test(evidence)) return evidence;
  const path = evidence.replace(/^\.\//, "").replace(/^\/+/, "");
  return `https://github.com/${repository}/blob/${commit}/${path}`;
}

/**
 * Posts the tester verdict to the GitHub commit statuses API.
 * The context is `tester`. state is success or failure. target_url is the evidence link.
 */
export async function postTesterStatus(input: {
  repository: string;
  commit: string;
  verdict: "pass" | "fail";
  evidenceUrl: string;
  token: string;
  apiBase?: string;
}): Promise<void> {
  const base = (input.apiBase ?? "https://api.github.com").replace(/\/$/, "");
  const url = `${base}/repos/${input.repository}/statuses/${input.commit}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "trio-tester",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({
      state: input.verdict === "pass" ? "success" : "failure",
      context: "tester",
      target_url: evidenceLink(input.repository, input.commit, input.evidenceUrl),
      description: input.verdict === "pass" ? "tester passed" : "tester failed",
    }),
  });
  if (!response.ok) {
    throw new Error(`Fix: GitHub statuses API returned ${response.status} for the tester status on ${input.commit}.`);
  }
}

export async function reportTesterVerdict(input: {
  repository: string;
  commit: string;
  verdict: "pass" | "fail";
  evidence: string;
  token?: string;
  apiBase?: string;
}): Promise<void> {
  const token = (input.token ?? runtimeGithubToken())?.trim() ?? "";
  if (token === "") {
    throw new Error("Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN.");
  }
  if (/\s/.test(token)) {
    throw new Error("Fix: the tester status token was rejected.");
  }
  await postTesterStatus({
    repository: input.repository,
    commit: input.commit,
    verdict: input.verdict,
    evidenceUrl: input.evidence,
    token,
    apiBase: input.apiBase ?? runtimeEnv("GITHUB_API_URL"),
  });
}
