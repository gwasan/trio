import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { devPortsFile, packagesFromApp, planDev, portalPort, readDevPorts, spendCapFrom, startDev } from "./dev-ports.ts";

import { addTeam, type AreaStacks } from "./add-team.ts";
import { check } from "./check.ts";
import { summarizeLoopHealth } from "../../../platform/workspace/src/loop-health.ts";
import { generateWorkspaceProducts } from "../../../platform/workspace/src/generate-products.ts";
import { resetProductRepo } from "../../../platform/workspace/src/reset-product.ts";
import { initWorkspace } from "./init.ts";
import { createApp, type CreateAppIdentity } from "./new-app.ts";
import { parseTargetRepoList, type TargetRepo } from "./target-repo.ts";
import { upgrade } from "./upgrade.ts";
import { trioRootFrom } from "./version.ts";

function runAws(kind: "deploy" | "destroy", rest: readonly string[]): number {
  const sub = rest[0];
  let scriptCommand = "";
  if (kind === "destroy" && sub === "aws") scriptCommand = "destroy";
  if (kind === "deploy" && sub === "aws") scriptCommand = "deploy";
  if (kind === "deploy" && sub === "smoke") scriptCommand = "smoke";
  if (scriptCommand === "") {
    console.error("Fix: use trio deploy aws, trio deploy smoke, or trio destroy aws.");
    return 2;
  }
  const dir = directory(rest);
  const trio = trioRootFrom(import.meta.url);
  const script = join(trio, "deploy/aws/trio-deploy.sh");
  const config = join(dir, "trio.config.yaml");
  const state = join(dir, "deploy/aws-state/terraform.tfstate");
  const extra = withoutDir(rest).slice(1);
  const result = spawnSync("bash", [script, scriptCommand, "--config", config, ...extra], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, TRIO_CONFIG: config, TRIO_STATE_FILE: state },
  });
  return result.status ?? 1;
}

function directory(args: readonly string[]): string {
  const index = args.indexOf("--dir");
  if (index === -1) return process.cwd();
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error("Fix: --dir needs a path.");
  }
  return resolve(value);
}

function withoutDir(args: readonly string[]): string[] {
  const index = args.indexOf("--dir");
  if (index === -1) return [...args];
  return [...args.slice(0, index), ...args.slice(index + 2)];
}

function teamRequest(command: string | undefined, rest: readonly string[]): readonly string[] | undefined {
  if (command === "add-team") return rest;
  if (command === "add" && rest[0] === "team") return rest.slice(1);
  return undefined;
}

function flagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Fix: ${flag} needs a profile id.`);
  return value;
}

function nameAndStack(args: readonly string[]): {
  readonly name: string | undefined;
  readonly stack: string | AreaStacks;
  readonly targetRepos: readonly TargetRepo[] | undefined;
} {
  const cleaned = withoutDir(args);
  let stack: string | undefined;
  let web: string | undefined;
  let api: string | undefined;
  const names: string[] = [];
  const targetRepoSpecs: string[] = [];
  for (let index = 0; index < cleaned.length; index += 1) {
    const token = cleaned[index];
    if (token === "--target-repo") {
      const value = cleaned[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("Fix: --target-repo needs owner/repo or name=owner/repo:branch.");
      targetRepoSpecs.push(value);
      index += 1;
      continue;
    }
    if (token === "--stack") {
      if (stack !== undefined) {
        throw new Error("Fix: --stack was given more than once. Set one profile with --stack, or one profile per area with --web-stack and --api-stack.");
      }
      stack = flagValue(cleaned, index, "--stack");
      index += 1;
      continue;
    }
    if (token === "--web-stack" || token === "--api-stack") {
      const value = flagValue(cleaned, index, token);
      if (token === "--web-stack") {
        if (web !== undefined) throw new Error("Fix: --web-stack was given more than once.");
        web = value;
      } else {
        if (api !== undefined) throw new Error("Fix: --api-stack was given more than once.");
        api = value;
      }
      index += 1;
      continue;
    }
    if (token !== undefined && !token.startsWith("--")) names.push(token);
  }
  if (stack !== undefined && (web !== undefined || api !== undefined)) {
    throw new Error("Fix: pass --stack, or --web-stack and --api-stack.");
  }
  if (web !== undefined || api !== undefined) {
    const areas: AreaStacks = {
      ...(web !== undefined ? { web } : {}),
      ...(api !== undefined ? { api } : {}),
    };
    return {
      name: names[0],
      stack: areas,
      targetRepos: targetRepoSpecs.length === 0 ? undefined : parseTargetRepoList(targetRepoSpecs),
    };
  }
  return {
    name: names[0],
    stack: stack ?? "plain",
    targetRepos: targetRepoSpecs.length === 0 ? undefined : parseTargetRepoList(targetRepoSpecs),
  };
}

function newAppRequest(args: readonly string[]): { readonly dir: string | undefined; readonly identity: CreateAppIdentity } {
  let dir: string | undefined;
  let repo: string | undefined;
  let owner: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--repo" || token === "--owner") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`Fix: ${token} needs a value.`);
      if (token === "--repo") {
        if (repo !== undefined) throw new Error("Fix: --repo was given more than once.");
        repo = value;
      } else {
        if (owner !== undefined) throw new Error("Fix: --owner was given more than once.");
        owner = value;
      }
      index += 1;
      continue;
    }
    if (token !== undefined && token.startsWith("--")) {
      throw new Error(`Fix: ${token} is not a create-trio option. Pass the directory, --repo, and --owner.`);
    }
    if (dir !== undefined) throw new Error("Fix: create-trio takes one directory.");
    dir = token;
  }
  return { dir, identity: { ...(repo !== undefined ? { repo } : {}), ...(owner !== undefined ? { owner } : {}) } };
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "new") {
    try {
      const request = newAppRequest(rest);
      return createApp(request.dir, process.env, process.cwd(), request.identity);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "trio failed");
      return 1;
    }
  }
  if (command === "init") return initWorkspace(rest);
  if (command === "generate" && rest.includes("--reset")) {
    const resetIndex = rest.indexOf("--reset");
    const product = rest[resetIndex + 1];
    if (product === undefined || product.startsWith("--")) {
      console.error("Fix: trio generate --reset needs a product name.");
      return 1;
    }
    const others = rest.filter((arg, index) => index !== resetIndex && index !== resetIndex + 1 && arg !== "--yes");
    const positionalDir = others[0] !== undefined && !others[0].startsWith("--") ? others[0] : undefined;
    const dir = positionalDir === undefined ? directory(others) : resolve(positionalDir);
    try {
      const result = await resetProductRepo({ root: dir, product, yes: rest.includes("--yes") });
      if (result.status !== 0) {
        console.error(result.message);
        return result.status;
      }
      console.log(result.message);
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : "trio generate --reset failed");
      return 1;
    }
  }
  if (command === "generate") {
    const positional = rest[0] !== undefined && !rest[0].startsWith("--") ? rest[0] : undefined;
    const dir = positional === undefined ? directory(rest) : resolve(positional);
    const generated = generateWorkspaceProducts(dir);
    if (generated.products.length === 0) {
      console.error("Fix: trio generate needs products or repos in trio.config.yaml.");
      return 1;
    }
    console.log(`generated ${generated.products.join(", ")}`);
    return 0;
  }
  const teamArgs = teamRequest(command, rest);
  if (teamArgs !== undefined) {
    const parsed = nameAndStack(teamArgs);
    return addTeam(parsed.name, directory(teamArgs), parsed.stack, {
      ...(parsed.targetRepos === undefined ? {} : { targetRepos: parsed.targetRepos }),
    });
  }
  if (command === "check" || command === "gate") return check(directory(rest));
  if (command === "loop-health") {
    const dir = directory(rest);
    const cleaned = withoutDir(rest);
    const teamFlag = cleaned.indexOf("--team");
    const team = teamFlag >= 0 && cleaned[teamFlag + 1] ? cleaned[teamFlag + 1] : undefined;
    const windowFlag = cleaned.indexOf("--window");
    const windowSize = windowFlag >= 0 && cleaned[windowFlag + 1] ? Number(cleaned[windowFlag + 1]) : 20;
    const teamDir = team === undefined ? dir : join(dir, "teams", team);
    const summary = summarizeLoopHealth(teamDir, Number.isFinite(windowSize) && windowSize > 0 ? windowSize : 20);
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }
  if (command === "upgrade") return upgrade(withoutDir(rest)[0], directory(rest));
  if (command === "deploy" || command === "destroy") return runAws(command, rest);
  if (command === "dev") {
    const dir = directory(rest);
    const trio = trioRootFrom(import.meta.url);
    const ports = readDevPorts(devPortsFile(dir));
    const portal = portalPort(ports.portal, process.env.PORT);
    const serverJs = join(trio, "dist/platform/portal/src/server.js");
    const serverTs = join(trio, "platform/portal/src/server.ts");
    const portalArgs = existsSync(serverJs) ? [serverJs] : ["--experimental-strip-types", serverTs];
    const processes = planDev({ ...ports, portal }, packagesFromApp(dir), {
      cwd: dir,
      command: process.execPath,
      args: portalArgs,
    });
    for (const proc of processes) {
      const label = proc.team === undefined ? proc.role : `${proc.team} ${proc.role}`;
      console.log(`${label} listening on ${proc.port}`);
    }
    return startDev(processes, dir);
  }
  if (command === "run") {
    try {
      const dir = directory(rest);
      const cleaned = withoutDir(rest);
      const team = cleaned[0];
      const request = cleaned.slice(1).join(" ").trim();
      if (team === undefined || !/^[a-z][a-z0-9-]{0,31}$/.test(team)) {
        console.error("Fix: trio run needs a team name and a request.");
        return 1;
      }
      if (request === "") {
        console.error("Fix: trio run needs the request text after the team name.");
        return 1;
      }
      const configFile = join(dir, "trio.config.yaml");
      const spendCapUsd = existsSync(configFile) ? spendCapFrom(readFileSync(configFile, "utf8")) : undefined;
      const trio = trioRootFrom(import.meta.url);
      const runner = await loadWorkRunner(trio);
      const result = await runner.runLocalWorkItem({
        team,
        request,
        workRoot: dir,
        dockerPresent: true,
        ...(spendCapUsd === undefined ? {} : { spendCapUsd }),
      });
      if (typeof result.spentUsd === "number") console.log(`spent $${result.spentUsd.toFixed(4)}`);
      if (!result.ok) {
        console.error(result.error ?? "Fix: the work item did not finish.");
        return 1;
      }
      if (result.specPath !== undefined) console.log(result.specPath);
      if (result.state !== undefined) console.log(result.state);
      return 0;
    } catch (error) {
      console.error(runFailureLine(error));
      return 1;
    }
  }
  if (command === "version" || command === "--version") {
    const { printVersion } = await import("./check.ts");
    printVersion();
    return 0;
  }
  console.error("Fix: use trio init <dir> [--teams <list>] [--target-repo <repo>] [--frontend-repo <repo> --backend-repo <repo>] [--tgz-dir <dir>] [--region <region>] [--models <list>] [--git-url <url>] [--app <name>], trio generate [dir], trio generate --reset <product> [--yes] [--dir <dir>], trio new <dir> [--repo <url>] [--owner <login>], trio add team <name> [--stack <id> | --web-stack <id> --api-stack <id>] [--target-repo <repo>], trio add-team <name> [--stack <id> | --web-stack <id> --api-stack <id>] [--target-repo <repo>], trio check, trio gate, trio upgrade [version], trio dev, trio run <team> \"<request>\", trio deploy aws, trio deploy smoke, or trio destroy aws.");
  return 1;
}

/** The one line a failed `trio run` prints. A stack stays off the terminal. */
export function runFailureLine(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const line = message.split("\n")[0] ?? "";
  if (line.startsWith("Fix:")) return line;
  return "Fix: the work item did not finish.";
}

async function loadWorkRunner(trioRoot: string): Promise<{
  runLocalWorkItem: (options: {
    team: string;
    request: string;
    workRoot: string;
    dockerPresent: boolean;
    spendCapUsd?: number;
  }) => Promise<{ ok: boolean; specPath?: string; state?: string; spentUsd?: number; error?: string }>;
}> {
  const compiled = join(trioRoot, "spikes/runtime/dist/src/run-work.js");
  const packed = "@trio/runtime/agent";
  if (existsSync(compiled)) return import(pathToFileURL(compiled).href);
  return import(packed);
}

const invoked = process.argv[1];
if (invoked !== undefined) {
  let direct = false;
  try {
    direct = realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    direct = false;
  }
  if (direct) {
  main(process.argv.slice(2))
    .then((status) => {
      process.exitCode = status;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : "trio failed");
      process.exitCode = 1;
    });
  }
}
