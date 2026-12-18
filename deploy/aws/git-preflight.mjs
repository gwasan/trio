import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parse } from "yaml";

const reservedRegistrable = new Set(["example.com", "example.org", "example.net"]);
const reservedTld = new Set(["invalid", "example", "test"]);

const reservedMessage =
  "Fix: set git.url in trio.config.yaml to the https URL of the repository this deploy checks out. A reserved test domain is not a repository.";

const unreachableMessage =
  "Fix: set git.url in trio.config.yaml to the https URL of a repository this machine can read. git ls-remote could not reach it.";

const remoteTimeoutMs = 10_000;

export function reservedGitUrl(url) {
  if (typeof url !== "string" || !url.startsWith("https://")) return false;
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (host === "") return false;
  if (reservedRegistrable.has(host)) return true;
  const labels = host.split(".").filter((label) => label.length > 0);
  const tld = labels[labels.length - 1];
  if (tld !== undefined && reservedTld.has(tld)) return true;
  if (labels.length >= 2 && reservedRegistrable.has(`${labels[labels.length - 2]}.${tld}`)) return true;
  return false;
}

export function gitUrlFrom(text) {
  try {
    const document = parse(text);
    if (typeof document !== "object" || document === null || Array.isArray(document)) return undefined;
    const git = document.git;
    if (typeof git !== "object" || git === null || Array.isArray(git)) return undefined;
    return typeof git.url === "string" ? git.url : undefined;
  } catch {
    return undefined;
  }
}

/** callTofu is false until git.url is a real repository this machine can read. */
export function gitDeployDecision(url, reachable) {
  if (typeof url !== "string" || reservedGitUrl(url)) return { callTofu: false, message: reservedMessage };
  if (reachable !== true) return { callTofu: false, message: unreachableMessage };
  return { callTofu: true, message: "" };
}

/** The deploy before this fix called tofu for every https git.url. */
export function oldGitPreflightHolds(url, reachable) {
  return typeof url === "string" && !reservedGitUrl(url) && reachable === true;
}

const here = dirname(fileURLToPath(import.meta.url));

function commandStub(dir, name, body) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

/**
 * Runs `trio-deploy.sh deploy` with a stub tofu and a stub git.
 * A reserved url is refused before git ls-remote. Any other url is refused when
 * the stub git cannot read it. Tofu runs only when the url is reachable.
 */
export function deployGitUrlHonored(url, reachable) {
  const dir = mkdtempSync(join(tmpdir(), "trio-git-url-"));
  try {
    const base = readFileSync(join(here, "../../trio.config.yaml"), "utf8");
    const file = join(dir, "trio.config.yaml");
    writeFileSync(file, base.replace(/^  url:.*$/m, `  url: ${JSON.stringify(url)}`));
    const gitLog = join(dir, "git.log");
    const tofuLog = join(dir, "tofu.log");
    const reserved = reservedGitUrl(url);
    const gitExit = reserved || reachable === true ? 0 : 1;
    const tofu = commandStub(
      dir,
      "tofu",
      `#!/bin/sh
printf '%s\\n' "$*" >> "$TOFU_LOG"
exit 0
`,
    );
    commandStub(
      dir,
      "git",
      `#!/bin/sh
printf '%s\\n' "$*" >> "$GIT_LOG"
exit ${gitExit}
`,
    );
    const result = spawnSync("bash", [join(here, "trio-deploy.sh"), "deploy", "--config", file], {
      cwd: here,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        AWS_PROFILE: "",
        AWS_ACCESS_KEY_ID: "TESTACCESSKEY00000001",
        AWS_SECRET_ACCESS_KEY: "credential-planted-value",
        AWS_SESSION_TOKEN: "",
        AWS_WEB_IDENTITY_TOKEN_FILE: "",
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
        AWS_CONFIG_FILE: join(dir, "no-aws-config"),
        AWS_SHARED_CREDENTIALS_FILE: join(dir, "no-aws-credentials"),
        GIT_TERMINAL_PROMPT: "0",
        GIT_LOG: gitLog,
        TOFU_LOG: tofuLog,
        TRIO_TOFU: tofu,
        TRIO_GENERATED_DIR: dir,
        TRIO_STATE_FILE: join(dir, "terraform.tfstate"),
        PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
      },
    });
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    const output = `${stdout}${stderr}`;
    if (output.includes("credential-planted-value")) return false;
    const tofuCalled = existsSync(tofuLog);
    if (reserved || reachable !== true) {
      if (result.status !== 1 || tofuCalled) return false;
      if (output.includes("Applying") || output.includes("Outputs:")) return false;
      const line = stderr.trim();
      if (line.includes("\n") || !line.startsWith("Fix: set git.url in trio.config.yaml ")) return false;
      if (reserved) return !existsSync(gitLog);
      return existsSync(gitLog) && readFileSync(gitLog, "utf8").includes("ls-remote");
    }
    if (result.status !== 0 || !tofuCalled) return false;
    return readFileSync(tofuLog, "utf8")
      .split("\n")
      .some((entry) => entry.startsWith("apply "));
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gitRemoteReachable(url) {
  const result = spawnSync("git", ["ls-remote", url], {
    timeout: remoteTimeoutMs,
    stdio: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return result.status === 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const file = process.argv[2];
  if (file === undefined) {
    console.error(reservedMessage);
    process.exit(1);
  }
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.error(reservedMessage);
    process.exit(1);
  }
  const url = gitUrlFrom(text);
  const reachable = typeof url === "string" && !reservedGitUrl(url) && gitRemoteReachable(url);
  const decision = gitDeployDecision(url, reachable);
  if (!decision.callTofu) {
    console.error(decision.message);
    process.exit(1);
  }
}
