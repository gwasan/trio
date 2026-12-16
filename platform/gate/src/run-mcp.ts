import { spawn, type ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createConnection } from "@playwright/mcp";
import { chromium, type Browser, type BrowserContext } from "playwright";

import { evidenceMagic, screenChecksIn, type ScreenCheck } from "./check-browser.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { REQUIRED_TEAMS } from "./teams.ts";

const port = "8091";

type ToolResult = {
  readonly isError?: boolean;
  readonly content?: readonly { readonly text?: string }[];
};

function gitHead(root: string): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Fix: git rev-parse HEAD failed. The browser evidence check fails closed.\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function screenChecks(root: string): ScreenCheck[] {
  const checks: ScreenCheck[] = [];
  for (const team of REQUIRED_TEAMS) {
    const dir = join(root, "specs", team);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const spec = `specs/${team}/${name}`;
      checks.push(...screenChecksIn(readFileSync(join(dir, name), "utf8"), spec).checks);
    }
  }
  return checks;
}

function evidencePath(root: string, sha: string, id: string, extension: "png" | "zip"): string {
  return join(root, "test-results", sha, `${id}-${sha}.${extension}`);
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
    { cwd: root, env: { ...process.env, PORT: port }, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  const ready = (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Fix: the portal exited before it was ready.\n${stderr}`);
      }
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

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<void> {
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 })) as ToolResult;
  const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
  if (result.isError === true || text.includes("### Error")) {
    throw new Error(`Fix: ${name} failed.\n${text}`);
  }
}

function assertFile(path: string, kind: "png" | "zip"): void {
  const header = readFileSync(path);
  if (header.length === 0 || evidenceMagic(header.subarray(0, 8)) !== kind) {
    throw new Error(`Fix: ${path} is not a ${kind} file.`);
  }
}

export async function runMcpAcceptance(root: string): Promise<void> {
  const checks = screenChecks(root);
  const ids = checks.map((check) => check.id);
  if (checks.length === 0) {
    throw new Error("Fix: playwright-mcp found no screen-facing acceptance check.");
  }
  const sha = gitHead(root);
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
    await callTool(client, "browser_start_tracing", {});
    await callTool(client, "browser_navigate", { url: `${portal.url}/team/payments` });
    await callTool(client, "browser_verify_element_visible", { role: "heading", accessibleName: "Payments" });
    await callTool(client, "browser_verify_element_visible", { role: "cell", accessibleName: "pay_test_1001" });
    await callTool(client, "browser_verify_text_visible", { text: "Test fare, harbour ferry" });
    await callTool(client, "browser_verify_text_visible", { text: "AUD 25.00" });
    await callTool(client, "browser_verify_element_visible", {
      role: "complementary",
      accessibleName: "Chat with the chief of staff",
    });
    await callTool(client, "browser_verify_text_visible", { text: "No agent is connected in this step." });
    const first = checks[0];
    if (first === undefined) throw new Error("Fix: playwright-mcp found no screen-facing acceptance check.");
    const png = evidencePath(root, sha, first.id, "png");
    const zip = evidencePath(root, sha, first.id, "zip");
    mkdirSync(dirname(png), { recursive: true });
    await callTool(client, "browser_take_screenshot", { filename: png, type: "png" });
    // browser_stop_tracing calls tracing.stop() with no path, which discards the recording.
    await session.tracing.stop({ path: zip });
    for (const check of checks.slice(1)) {
      copyFileSync(png, evidencePath(root, sha, check.id, "png"));
      copyFileSync(zip, evidencePath(root, sha, check.id, "zip"));
    }
    assertFile(png, "png");
    assertFile(zip, "zip");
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
      process.exit(1);
    },
  );
}
