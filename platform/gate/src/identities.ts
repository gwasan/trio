import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import type { OwnedIdentity } from "./check-scope.ts";

const secretReference = /^secret:\/\/[a-z0-9][a-z0-9._/-]{0,127}$/;
const envReference = /^env:[A-Z_][A-Z0-9_]*$/;

export function loadIdentities(root: string): readonly OwnedIdentity[] {
  const base = join(root, "config/base.yaml");
  const app = join(root, "trio.config.yaml");
  const file = existsSync(base) ? base : app;
  if (!existsSync(file)) {
    throw new Error("Fix: config/base.yaml needs an identities list.");
  }
  const document = parse(readFileSync(file, "utf8")) as unknown;
  if (typeof document !== "object" || document === null || !("identities" in document)) {
    throw new Error("Fix: config/base.yaml needs an identities list.");
  }
  const identities = document.identities;
  if (!Array.isArray(identities)) {
    throw new Error("Fix: config/base.yaml identities must be a list.");
  }
  return identities.map((entry, index) => parseIdentity(entry, index));
}

function parseIdentity(entry: unknown, index: number): OwnedIdentity {
  if (typeof entry !== "object" || entry === null) {
    throw new Error(`Fix: identities[${index}] must be an object.`);
  }
  const owns = "owns" in entry ? entry.owns : undefined;
  const parsedOwns = parseOwns(owns, index);
  if ("kind" in entry && entry.kind === "user" && "login" in entry && typeof entry.login === "string") {
    return { kind: "user", login: entry.login, owns: parsedOwns };
  }
  if ("kind" in entry && entry.kind === "github_app" && "slug" in entry && typeof entry.slug === "string") {
    return { kind: "github_app", slug: entry.slug, owns: parsedOwns };
  }
  throw new Error(
    `Fix: identities[${index}] must be kind user with login, or kind github_app with slug. The app is not created in this step.`,
  );
}

function parseOwns(owns: unknown, index: number): "all" | readonly string[] {
  if (owns === "all") return "all";
  if (Array.isArray(owns) && owns.every((item) => typeof item === "string")) return owns;
  throw new Error(`Fix: identities[${index}].owns must be all or a list of team names.`);
}

const secretKey = /^(?:password|passwd|secret|token|api_key|apikey|access_key|credential|private_key)$/i;
const secretValue =
  /(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export function secretKeyMessage(path: string): string {
  return `Fix: ${path} must be an env:NAME reference or a secret:// reference. Do not commit the value.`;
}

export function rejectedSecretPaths(value: unknown, path = ""): string[] {
  const paths: string[] = [];
  collectRejectedSecrets(value, path, paths);
  return paths;
}

function collectRejectedSecrets(value: unknown, path: string, paths: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectRejectedSecrets(item, `${path}[${index}]`, paths));
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (secretKey.test(key)) {
      const allowed = typeof child === "string" && (secretReference.test(child) || envReference.test(child));
      if (!allowed) paths.push(childPath);
    }
    collectRejectedSecrets(child, childPath, paths);
  }
}

export function findSecretValues(value: unknown, path: string, problems: string[]): void {
  for (const secretPath of rejectedSecretPaths(value, path)) {
    problems.push(secretKeyMessage(secretPath));
  }
  findShapedSecrets(value, path, problems);
}

function findShapedSecrets(value: unknown, path: string, problems: string[]): void {
  if (typeof value === "string") {
    if (secretValue.test(value)) {
      problems.push(
        `Fix: ${path} looks like a key or token. Replace it with a secret:// reference. Do not commit passwords or keys.`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findShapedSecrets(item, `${path}[${index}]`, problems));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      findShapedSecrets(child, childPath, problems);
    }
  }
}

export { secretReference };
