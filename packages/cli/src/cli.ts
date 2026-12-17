import { existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { addTeam } from "./add-team.ts";
import { check } from "./check.ts";
import { createApp } from "./new-app.ts";
import { upgrade } from "./upgrade.ts";
import { trioRootFrom } from "./version.ts";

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

function nameAndStack(args: readonly string[]): { readonly name: string | undefined; readonly stack: string } {
  const cleaned = withoutDir(args);
  let stack = "plain";
  const names: string[] = [];
  for (let index = 0; index < cleaned.length; index += 1) {
    const token = cleaned[index];
    if (token === "--stack") {
      const value = cleaned[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("Fix: --stack needs a profile id.");
      stack = value;
      index += 1;
      continue;
    }
    if (token !== undefined && !token.startsWith("--")) names.push(token);
  }
  return { name: names[0], stack };
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "new") return createApp(rest[0]);
  const teamArgs = teamRequest(command, rest);
  if (teamArgs !== undefined) {
    const parsed = nameAndStack(teamArgs);
    return addTeam(parsed.name, directory(teamArgs), parsed.stack);
  }
  if (command === "check") return check(directory(rest));
  if (command === "upgrade") return upgrade(withoutDir(rest)[0], directory(rest));
  if (command === "dev") {
    const dir = directory(rest);
    const trio = trioRootFrom(import.meta.url);
    const serverJs = join(trio, "dist/platform/portal/src/server.js");
    const serverTs = join(trio, "platform/portal/src/server.ts");
    const args = existsSync(serverJs) ? [serverJs] : ["--experimental-strip-types", serverTs];
    const result = spawnSync(process.execPath, args, {
      cwd: dir,
      stdio: "inherit",
      env: { ...process.env, TRIO_APP_ROOT: dir },
    });
    return result.status ?? 1;
  }
  if (command === "version" || command === "--version") {
    const { printVersion } = await import("./check.ts");
    printVersion();
    return 0;
  }
  console.error("Fix: use trio new <dir>, trio add team <name> [--stack <id>], trio add-team <name> [--stack <id>], trio check, trio upgrade [version], or trio dev.");
  return 1;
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
