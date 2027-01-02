import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { readGraphicalConfig } from "../../graphical-answers/src/config.ts";
import { portalLinks } from "../../portal/src/links.ts";
import { approvedTeams } from "./teams.ts";
import { externalRepoOnlyWorkspace } from "./external-workspace.ts";
import { scriptedForge, scriptedTurnProblems } from "./scripted-turn.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";
import { trioExecArgs, trioRootFrom } from "../../../packages/cli/src/version.ts";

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
  const scratch = createTempDir("trio-scripted-turn-");
  const secretsFile = join(scratch, "portal.secret");
  const forge = scriptedForge(scratch);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...forge.env,
    PORT: String(port),
    TRIO_APP_ROOT: appRoot,
    TRIO_DEV_SECRETS: "1",
    TRIO_SECRETS_FILE: secretsFile,
    TRIO_DATA_DIR: join(scratch, "data"),
  };
  delete env.TRIO_PROVIDER;
  delete env.TRIO_TARGET_ROOT;
  delete env.TRIO_QA_BASE_URL;
  delete env.AWS_PROFILE;
  delete env.AWS_ACCESS_KEY_ID;
  delete env.AWS_SECRET_ACCESS_KEY;
  delete env.AWS_SESSION_TOKEN;
  delete env.AWS_REGION;
  delete env.AWS_DEFAULT_REGION;
  const child = spawn(process.execPath, trioExecArgs(trioRoot, "dist/platform/portal/src/server.js", "platform/portal/src/server.ts"), {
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
    // Graphical answers replace the chat route and its option cards.
    if (readGraphicalConfig(join(trioRoot, "config/base.yaml"), join(appRoot, "trio.config.yaml")).enabled) {
      console.log("scripted chat turn: not run, graphical answers are on");
      return [];
    }
    if (teams.length < 2) {
      console.log("scripted chat turn: not run, the app has one team and no other team to hand off to");
      return [];
    }
    const team = teams[0] ?? "";
    const id = `team-${team}-password=`;
    const password = readFileSync(secretsFile, "utf8").split("\n").find((line) => line.startsWith(id))?.slice(id.length) ?? "";
    const problems = await scriptedTurnProblems({
      base: `http://127.0.0.1:${port}`,
      appRoot,
      team,
      peer: teams[1] ?? (team === "platform-team" ? "other-team" : "platform-team"),
      password,
      capture: forge.capture,
    });
    if (problems.length === 0) console.log("scripted chat turn: ok");
    return problems;
  } catch (error) {
    return [error instanceof Error ? error.message : "Fix: the local workspace boot check failed."];
  } finally {
    child.kill("SIGTERM");
    deleteTempDir(scratch);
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
