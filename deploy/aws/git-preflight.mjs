import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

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

export function gitPreflightHolds(url, reachable) {
  const decision = gitDeployDecision(url, reachable);
  if (typeof url !== "string" || reservedGitUrl(url)) {
    return decision.callTofu === false && decision.message === reservedMessage;
  }
  if (reachable !== true) return decision.callTofu === false && decision.message === unreachableMessage;
  return decision.callTofu === true && decision.message === "";
}

/** The deploy before this fix called tofu for every https git.url. */
export function oldGitPreflightHolds(url, reachable) {
  return typeof url === "string" && !reservedGitUrl(url) && reachable === true;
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
