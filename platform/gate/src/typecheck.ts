import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { approvedTeams } from "./teams.ts";

function packageConfigs(root: string): string[] {
  const apps = join(root, "apps");
  if (!existsSync(apps)) return [];
  const projects: string[] = [];
  for (const team of readdirSync(apps)) {
    for (const area of ["api", "web"]) {
      const file = join(apps, team, area, "tsconfig.json");
      if (existsSync(file)) projects.push(file);
    }
  }
  return projects;
}

type ProjectCheck = { readonly status: number; readonly stdout: string; readonly stderr: string };

export async function typecheckProjects(root: string): Promise<number> {
  const projects = [
    join(root, "tsconfig.json"),
    join(root, "platform/agent-runtime/tsconfig.json"),
    join(root, "platform/gate/tsconfig.json"),
    join(root, "platform/portal/tsconfig.json"),
    join(root, "platform/graphical-answers/tsconfig.json"),
    join(root, "platform/model-provider/tsconfig.json"),
    join(root, "platform/team-store/tsconfig.json"),
    join(root, "platform/workspace/tsconfig.json"),
    join(root, "packages/cli/tsconfig.json"),
    ...approvedTeams(root).flatMap((team) => [
      join(root, "apps", team, "api", "tsconfig.json"),
      join(root, "apps", team, "web", "tsconfig.json"),
    ]),
    ...packageConfigs(join(root, "template/fixtures/demo")),
  ];
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  const running = new Set<ChildProcess>();
  const check = (project: string): Promise<ProjectCheck> =>
    new Promise((done) => {
      const args = [tsc, "--noEmit", ...(process.stdout.isTTY ? ["--pretty"] : []), "-p", project];
      const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      running.add(child);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("close", (status) => {
        running.delete(child);
        done({ status: status ?? 1, stdout, stderr });
      });
    });

  const checks: Promise<ProjectCheck>[] = [];
  const startNext = (): void => {
    const project = projects[checks.length];
    if (project === undefined) return;
    const started = check(project);
    checks.push(started);
    void started.then((result) => {
      if (result.status === 0) startNext();
    });
  };
  for (let slot = 0; slot < availableParallelism(); slot += 1) startNext();

  for (const [index, project] of projects.entries()) {
    console.log(`typecheck ${project.slice(root.length + 1)}`);
    const result = await checks[index];
    if (result === undefined) return 1;
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.status !== 0) {
      for (const child of running) child.kill();
      return result.status;
    }
  }
  return 0;
}

if (isDirectRun(import.meta.url)) {
  process.exitCode = await typecheckProjects(repoRoot(import.meta.url));
}
