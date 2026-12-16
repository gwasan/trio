import { test as base, expect } from "@playwright/test";
import { copyFileSync, mkdirSync } from "node:fs";

type EndedTest = { title: string };
type EndedResult = { attachments: readonly { name: string; path?: string }[] };

function checkId(title: string): string | undefined {
  return /^AC\d+$/.test(title) ? title : undefined;
}

function commitSha(outputDir: string): string {
  const slash = outputDir.lastIndexOf("/");
  const sha = slash === -1 ? outputDir : outputDir.slice(slash + 1);
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`Fix: browser evidence output dir must end with the commit SHA. Got ${outputDir}.`);
  }
  return sha;
}

function directoryOf(path: string, sha: string): string | undefined {
  const parts = path.split("/");
  const index = parts.lastIndexOf(sha);
  if (index < 0) return undefined;
  return parts.slice(0, index + 1).join("/");
}

/** Saves `<id>-<sha>.png` for a test named with its acceptance-check id. */
export const test = base.extend<{ evidence: void }>({
  evidence: [
    async ({ page }, use, testInfo) => {
      await use();
      const id = checkId(testInfo.title);
      if (id === undefined) return;
      const dir = testInfo.project.outputDir;
      const sha = commitSha(dir);
      await page.screenshot({ path: `${dir}/${id}-${sha}.png` });
    },
    { auto: true },
  ],
});

export { expect };

/**
 * Copies the Playwright trace to `<id>-<sha>.zip` after the runner closes it.
 * Registered from playwright.config.ts, so a test author does not call it.
 */
class EvidenceReporter {
  onTestEnd(testCase: EndedTest, result: EndedResult): void {
    const id = checkId(testCase.title);
    if (id === undefined) return;
    const trace = result.attachments.find((item) => item.name === "trace" && item.path !== undefined);
    if (trace?.path === undefined) return;
    const parts = trace.path.split("/");
    const sha = parts.find((part) => /^[0-9a-f]{40}$/.test(part));
    if (sha === undefined) return;
    const dir = directoryOf(trace.path, sha);
    if (dir === undefined) return;
    mkdirSync(dir, { recursive: true });
    copyFileSync(trace.path, `${dir}/${id}-${sha}.zip`);
  }
}

export default EvidenceReporter;
