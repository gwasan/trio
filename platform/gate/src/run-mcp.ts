import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createConnection } from "@playwright/mcp";
import { chromium, type Browser, type BrowserContext } from "playwright";

import { evidenceMagic, repoScreenChecks, type ScreenCheck, type SeeTarget } from "./check-browser.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const port = "8091";

type ToolResult = {
  readonly isError?: boolean;
  readonly content?: readonly { readonly text?: string }[];
};

export type McpCall = (name: string, args: Record<string, unknown>) => Promise<string>;

export class McpStepError extends Error {
  readonly checkId: string;
  readonly step: string;
  readonly exitCode = 1;

  constructor(checkId: string, step: string, cause: unknown) {
    super(`Fix: ${checkId} failed at step ${step}.`, { cause });
    this.name = "McpStepError";
    this.checkId = checkId;
    this.step = step;
  }
}

function gitHead(root: string): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Fix: git rev-parse HEAD failed. The browser evidence check fails closed.\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function evidencePath(root: string, sha: string, id: string, extension: string): string {
  return join(root, "test-results", sha, `${id}-${sha}.${extension}`);
}

function snapshotPath(root: string, sha: string, id: string): string {
  return join(root, "test-results", sha, "mcp", `${id}-${sha}.snapshot.md`);
}

function writeReport(root: string, ids: readonly string[], passed: boolean): void {
  const body = {
    config: { projects: [{ name: "playwright-mcp", retries: 0 }] },
    suites: [
      {
        title: "playwright-mcp",
        specs: ids.map((id) => ({
          title: id,
          ok: passed,
          tests: [{ results: [{ status: passed ? "passed" : "failed", retry: 0 }] }],
        })),
        suites: [],
      },
    ],
  };
  const dir = join(root, "test-results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "playwright.json"), JSON.stringify(body));
}

function startPortal(root: string): { readonly url: string; readonly ready: Promise<void>; readonly stop: () => void } {
  const url = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(root, "platform/portal/src/server.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        PORT: port,
        TRIO_APP_ROOT: join(root, "template/fixtures/demo"),
        TRIO_DEV_SECRETS: "1",
        TRIO_SECRETS_FILE: join(root, "test-results/portal.secret"),
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  const ready = (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Fix: the portal exited before it was ready.\n${stderr}`);
      try {
        const response = await fetch(`${url}/health`);
        if (response.ok) return;
      } catch {
        // The portal is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Fix: ${url}/health did not respond.\n${stderr}`);
  })();
  return {
    url,
    ready,
    stop() {
      if (child.exitCode === null) child.kill("SIGTERM");
    },
  };
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 })) as ToolResult;
  const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
  if (result.isError === true || text.includes("### Error")) {
    throw new Error(`Fix: ${name} failed.\n${text}`);
  }
  return text;
}

function assertFile(path: string, kind: "png" | "zip"): void {
  const header = readFileSync(path);
  if (header.length === 0 || evidenceMagic(header.subarray(0, 8)) !== kind) {
    throw new Error(`Fix: ${path} is not a ${kind} file.`);
  }
}

function teamOf(path: string): string | undefined {
  return /^\/team\/([a-z0-9-]+)/.exec(path)?.[1];
}

function passwordFor(root: string, team: string): string {
  const file = join(root, "test-results/portal.secret");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = text.split("\n").find((entry) => entry.startsWith(`team-${team}-password=`));
  const value = line?.slice(`team-${team}-password=`.length);
  if (value === undefined || value === "") {
    throw new Error(`Fix: test-results/portal.secret is missing team-${team}-password.`);
  }
  return value;
}

async function unlock(context: BrowserContext, root: string, path: string): Promise<void> {
  const page = context.pages().at(-1);
  const team = teamOf(path);
  if (page === undefined || team === undefined) return;
  const heading = page.getByRole("heading", { name: "Sign in" });
  if (!(await heading.isVisible().catch(() => false))) return;
  await page.getByLabel("Password").fill(passwordFor(root, team));
  await page.getByRole("button", { name: "Open" }).click();
  await heading.waitFor({ state: "hidden", timeout: 5_000 });
  await page.getByRole("heading", { name: `${team} workspace` }).waitFor({ timeout: 10_000 });
  const preview = page.locator("button.screen-open").filter({ visible: true });
  if ((await preview.count()) > 0) await preview.first().click();
}

function stepCall(checkId: string, call: McpCall): McpCall {
  return async (name, args) => {
    try {
      return await call(name, args);
    } catch (error) {
      if (error instanceof McpStepError) throw error;
      throw new McpStepError(checkId, name, error);
    }
  };
}

async function verify(call: McpCall, target: SeeTarget): Promise<void> {
  if (target.kind === "text") {
    await call("browser_verify_text_visible", { text: target.text });
    return;
  }
  await call("browser_verify_element_visible", { role: target.role, accessibleName: target.name });
}

async function runCheck(
  root: string,
  sha: string,
  origin: string,
  check: ScreenCheck,
  call: McpCall,
  beginTrace?: () => Promise<void>,
  afterNavigate?: () => Promise<void>,
  saveTrace?: (zip: string) => Promise<void>,
): Promise<void> {
  if (check.path === undefined) {
    throw new Error(`Fix: ${check.id} in ${check.spec} has no path. Set path to the screen URL.`);
  }
  const stepped = stepCall(check.id, call);
  if (beginTrace !== undefined) await beginTrace();
  await stepped("browser_navigate", { url: `${origin}${check.path}` });
  if (afterNavigate !== undefined) await afterNavigate();
  for (const target of check.see ?? []) await verify(stepped, target);
  const snap = snapshotPath(root, sha, check.id);
  mkdirSync(dirname(snap), { recursive: true });
  await stepped("browser_snapshot", { filename: snap });
  const png = evidencePath(root, sha, check.id, "png");
  mkdirSync(dirname(png), { recursive: true });
  await stepped("browser_take_screenshot", { filename: png, type: "png" });
  const zip = evidencePath(root, sha, check.id, "zip");
  if (saveTrace !== undefined) await saveTrace(zip);
}

export async function runMcpAcceptance(root: string, call?: McpCall): Promise<void> {
  const { checks, problems } = repoScreenChecks(root);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const ids = checks.map((check) => check.id);
  if (checks.length === 0) throw new Error("Fix: playwright-mcp found no screen-facing acceptance check.");
  const sha = gitHead(root);
  if (call !== undefined) {
    try {
      for (const check of checks) await runCheck(root, sha, "http://127.0.0.1", check, call);
      writeReport(root, ids, true);
    } catch (error) {
      writeReport(root, ids, false);
      throw error;
    }
    return;
  }
  const portal = startPortal(root);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let client: Client | undefined;
  try {
    await portal.ready;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
    const session = context;
    const server = await createConnection(
      {
        capabilities: ["testing", "devtools"],
        imageResponses: "omit",
        ignoreRoots: true,
        outputDir: join(root, "test-results", sha, "mcp"),
      },
      // @playwright/mcp types a second Playwright copy. The session is the one we launched.
      async () => session as never,
    );
    client = new Client({ name: "trio-gate", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const realCall: McpCall = (name, args) => callTool(client as Client, name, args);
    for (const check of checks) {
      await runCheck(
        root,
        sha,
        portal.url,
        check,
        realCall,
        async () => {
          await session.tracing.start({ screenshots: true, snapshots: true });
        },
        () => unlock(session, root, check.path ?? ""),
        async (zip) => {
          // browser_stop_tracing calls tracing.stop() with no path, which discards the recording.
          await session.tracing.stop({ path: zip });
        },
      );
      assertFile(evidencePath(root, sha, check.id, "png"), "png");
      assertFile(evidencePath(root, sha, check.id, "zip"), "zip");
    }
    writeReport(root, ids, true);
  } catch (error) {
    writeReport(root, ids, false);
    throw error;
  } finally {
    await client?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    portal.stop();
  }
}

if (isDirectRun(import.meta.url)) {
  const root = process.argv[2] ?? repoRoot(import.meta.url);
  runMcpAcceptance(root).then(
    () => process.exit(0),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(message.startsWith("Fix:") ? `${message}\n` : `Fix: ${message}\n`);
      process.exit(error instanceof McpStepError ? error.exitCode : 1);
    },
  );
}
