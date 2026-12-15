import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";

export function gateStatus(skipped: number, status: FullResult["status"]): FullResult["status"] {
  if (skipped > 0 && status === "passed") return "failed";
  return status;
}

class FailOnSkipReporter implements Reporter {
  private skipped = 0;
  private readonly counted = new Set<string>();

  onBegin(_config: FullConfig, suite: Suite): void {
    for (const test of suite.allTests()) {
      if (test.expectedStatus !== "skipped") continue;
      this.skipped += 1;
      this.counted.add(test.id);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (this.counted.has(test.id) || result.status !== "skipped") return;
    this.skipped += 1;
    this.counted.add(test.id);
  }

  onEnd(result: FullResult): Promise<{ status: FullResult["status"] } | undefined> {
    if (this.skipped === 0) return Promise.resolve(undefined);
    console.error(
      `Fix: ${this.skipped} Playwright test(s) were skipped. Remove test.skip and describe.skip. The gate does not allow a skipped test.`,
    );
    const status = gateStatus(this.skipped, result.status);
    if (status === result.status) return Promise.resolve(undefined);
    return Promise.resolve({ status });
  }
}

export default FailOnSkipReporter;
