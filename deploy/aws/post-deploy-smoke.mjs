import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./read-config.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

function say(fd, line) {
  writeSync(fd, line + "\n");
}

function quote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

const configPath = argument("--config");
const baseUrl = argument("--base-url").replace(/\/$/, "");
let backup = argument("--backup");
const env = { ...process.env };
const docker = process.env.TRIO_DOCKER ?? "docker";

function command(name, args, options = {}) {
  return spawnSync(name, args, { encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024, ...options });
}

function required(name, args, options = {}) {
  const result = command(name, args, options);
  if (result.status !== 0) throw new Error(name + " " + args.join(" ") + " failed." + (result.stderr ? " " + String(result.stderr).trim() : ""));
  return String(result.stdout ?? "").trim();
}

function restore(reason) {
  say(2, reason);
  if (backup === "" || !existsSync(join(backup, "restore.sh"))) {
    say(2, "Fix: no pre-deploy backup with restore.sh was given, so nothing was restored.");
    process.exit(1);
  }
  const result = command("sh", [join(backup, "restore.sh"), backup]);
  say(1, String(result.stdout ?? "").trimEnd());
  if (result.status === 0) {
    say(2, "Restored the pre-deploy backup (portal image and config) from " + backup + ".");
  } else {
    say(2, "Fix: restoring the pre-deploy backup failed. " + String(result.stderr ?? "").trimEnd());
  }
  process.exit(1);
}

let teams = [];
if (process.argv.includes("--upgrade")) {
  try {
    const composeArg = argument("--compose");
    if (composeArg === "" || configPath === "" || baseUrl === "") {
      throw new Error("--upgrade needs --compose, --config and --base-url.");
    }
    const compose = resolve(composeArg);
    const config = resolve(configPath);
    const loaded = loadConfig(readFileSync(config, "utf8"));
    teams = loaded.teams;
    const project = argument("--project") || loaded.app_name;
    const composeArgs = ["compose", "-p", project, "-f", compose];
    const cwd = dirname(compose);
    const composeRuntime = join(cwd, "runtime.env");
    if (existsSync(composeRuntime)) composeArgs.splice(3, 0, "--env-file", composeRuntime);
    const container = required(docker, [...composeArgs, "ps", "-a", "-q", "portal"], { cwd }).split("\n")[0];
    if (!container) throw new Error("no existing portal container was found for project " + project + ".");
    const info = JSON.parse(required(docker, ["inspect", container]))[0];
    const image = info.Config.Image;
    const previous = info.Image;
    if (!image || !previous) throw new Error("the existing portal image could not be read.");

    const mounts = info.Mounts ?? [];
    const passwordMount = mounts.find((mount) => mount.Destination === "/run/trio/passwords.json");
    if (!env.TRIO_TEAM_PASSWORDS_FILE && passwordMount) env.TRIO_TEAM_PASSWORDS_FILE = passwordMount.Source;
    if (!env.TRIO_TEAM_PASSWORDS_FILE) throw new Error("set TRIO_TEAM_PASSWORDS_FILE so every team login can be checked.");
    const passwords = JSON.parse(readFileSync(env.TRIO_TEAM_PASSWORDS_FILE, "utf8"));
    const missing = teams.filter((team) => typeof passwords[team] !== "string" || passwords[team] === "");
    if (missing.length > 0) throw new Error("passwords are missing for teams: " + missing.join(", ") + ".");

    const previousEnv = Object.fromEntries((info.Config.Env ?? []).filter((entry) => entry.includes("=")).map((entry) => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at), entry.slice(at + 1)];
    }));
    for (const key of ["GITHUB_TOKEN", "TRIO_DELIVERY_MODE", "TRIO_TARGET_ROOT"]) {
      if (env[key] === undefined && previousEnv[key] !== undefined) env[key] = previousEnv[key];
    }

    const parent = resolve(argument("--backup-dir") || resolve(cwd, "..", "..", ".trio-deploy-backups"));
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    backup = mkdtempSync(join(parent, "backup-"));
    const savedImage = "trio-portal-backup:" + backup.slice(backup.lastIndexOf("/backup-") + 8).toLowerCase();
    required(docker, ["tag", previous, savedImage]);

    const files = [compose, config, join(cwd, "Caddyfile"), join(cwd, ".env"), composeRuntime, env.TRIO_TEAM_PASSWORDS_FILE];
    const teamDir = join(dirname(config), "config", "teams");
    if (existsSync(teamDir)) {
      for (const team of teams) files.push(join(teamDir, team, "team.yaml"));
    }
    const lines = ["#!/bin/sh", "set -eu"];
    [...new Set(files)].forEach((file, index) => {
      if (existsSync(file) && statSync(file).isFile()) {
        const saved = join(backup, "config-" + String(index));
        copyFileSync(file, saved);
        lines.push("cat " + quote(saved) + " > " + quote(resolve(file)));
      }
    });
    lines.push(
      [docker, "tag", savedImage, image].map(quote).join(" "),
      "cd " + quote(cwd),
      [docker, ...composeArgs, "up", "-d", "--no-deps", "--no-build", "--force-recreate", "portal"].map(quote).join(" "),
      "",
    );
    writeFileSync(join(backup, "restore.sh"), lines.join("\n"), { mode: 0o700 });
    say(1, "pre-deploy backup: " + backup);

    const built = command(docker, [...composeArgs, "build", "portal"], { cwd, stdio: ["ignore", "inherit", "inherit"] });
    if (built.status !== 0) {
      say(2, "Fix: building the portal failed. The previous portal is still running.");
      process.exit(1);
    }
    const started = command(docker, [...composeArgs, "up", "-d", "--no-deps", "--no-build", "--force-recreate", "portal"], { cwd, stdio: ["ignore", "inherit", "inherit"] });
    if (started.status !== 0) restore("Fix: starting the new portal failed.");

    const waitSeconds = Number(process.env.TRIO_SMOKE_START_TIMEOUT ?? "180");
    const deadline = Date.now() + waitSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(baseUrl + "/health", { signal: AbortSignal.timeout(5000) });
        await response.arrayBuffer();
        if (response.ok) break;
      } catch {
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  } catch (error) {
    say(2, "Fix: the portal upgrade stopped: " + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

const smoke = command(process.execPath, [fileURLToPath(new URL("./smoke-run.mjs", import.meta.url)), "--config", configPath, "--base-url", baseUrl]);
say(1, String(smoke.stdout ?? "").trimEnd());
const extra = [];
try {
  const response = await fetch(baseUrl + "/health", { signal: AbortSignal.timeout(Number(process.env.TRIO_SMOKE_REQUEST_TIMEOUT ?? "15") * 1000) });
  await response.arrayBuffer();
  if (!response.ok) extra.push("Fix: portal /health failed with HTTP " + String(response.status) + ".");
} catch (error) {
  extra.push("Fix: portal /health could not be read: " + (error instanceof Error ? error.message : String(error)));
}
try {
  const loaded = loadConfig(readFileSync(configPath, "utf8"));
  const passwords = env.TRIO_TEAM_PASSWORDS_FILE ? JSON.parse(readFileSync(env.TRIO_TEAM_PASSWORDS_FILE, "utf8")) : {};
  const output = String(smoke.stdout ?? "").split("\n");
  for (const team of loaded.teams) {
    if (typeof passwords[team] !== "string" || passwords[team] === "") {
      extra.push("Fix: no password was given for team " + team + ", so its login and dry-run chat could not be checked.");
    } else if (!output.some((line) => line.startsWith("pass: " + team + " dry-run chat plan ")) || !output.some((line) => line.startsWith("pass: " + team + " workspace "))) {
      extra.push("Fix: the login or dry-run chat did not pass for team " + team + ".");
    }
  }
} catch (error) {
  extra.push("Fix: the team logins could not be checked: " + (error instanceof Error ? error.message : String(error)));
}
if (smoke.status === 0 && extra.length === 0) {
  say(1, "post-deploy smoke passed");
  process.exit(0);
}
say(2, String(smoke.stderr ?? "").trimEnd());
for (const line of extra) say(2, line);
restore("Fix: post-deploy smoke failed.");
