import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { portalLinks } from "../../portal/src/links.ts";
import { approvedTeams } from "./teams.ts";
import { externalRepoOnlyWorkspace } from "./external-workspace.ts";
import { trioRootFrom } from "../../../packages/cli/src/version.ts";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve(port);
      });
    });
    server.on("error", reject);
  });
}

async function waitForHealth(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Fix: the local workspace portal exited ${child.exitCode}.`);
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      if (health.status === 200) {
        const body = (await health.json()) as { status?: unknown };
        if (body.status === "ok") return;
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Fix: the local workspace portal did not answer /health.");
}

export async function workspaceBootProblems(appRoot: string, trioRoot: string): Promise<string[]> {
  if (!externalRepoOnlyWorkspace(appRoot)) return [];
  const teams = approvedTeams(appRoot);
  const linked = new Set(portalLinks(appRoot).map((link) => link.team));
  for (const team of teams) {
    if (!linked.has(team)) return [`Fix: config/portal.yaml is missing /team/${team}.`];
  }
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    TRIO_APP_ROOT: appRoot,
    TRIO_DEV_SECRETS: "1",
  };
  delete env.AWS_PROFILE;
  delete env.AWS_ACCESS_KEY_ID;
  delete env.AWS_SECRET_ACCESS_KEY;
  delete env.AWS_SESSION_TOKEN;
  delete env.AWS_REGION;
  delete env.AWS_DEFAULT_REGION;
  const child = spawn(process.execPath, ["--experimental-strip-types", join(trioRoot, "platform/portal/src/server.ts")], {
    cwd: appRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForHealth(port, child);
    for (const team of teams) {
      const page = await fetch(`http://127.0.0.1:${port}/team/${team}`);
      const html = await page.text();
      if (page.status !== 200 || !html.includes(team)) {
        return [`Fix: GET /team/${team} did not serve the local workspace page.`];
      }
    }
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : "Fix: the local workspace boot check failed."];
  } finally {
    child.kill("SIGTERM");
  }
}

if (isDirectRun(import.meta.url)) {
  const appRoot = process.argv[2];
  if (appRoot === undefined || appRoot === "") {
    console.error("Fix: workspace boot needs the app directory.");
    process.exit(1);
  }
  const problems = await workspaceBootProblems(appRoot, trioRootFrom(import.meta.url));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}
