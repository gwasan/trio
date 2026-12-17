import { existsSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const profileKeys = [
  "credential_process",
  "role_arn",
  "web_identity_token_file",
  "sso_start_url",
  "sso_session",
  "credential_source",
  "source_profile",
];

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

function parseIni(text) {
  const sections = new Map();
  let name = "";
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const header = /^\[(?:profile\s+)?([^\]]+)\]$/.exec(trimmed);
    if (header?.[1] !== undefined) {
      name = header[1].trim();
      if (!sections.has(name)) sections.set(name, {});
      continue;
    }
    const field = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(trimmed);
    if (field?.[1] === undefined || name === "") continue;
    const bag = sections.get(name);
    bag[field[1]] = field[2].trim();
  }
  return sections;
}

function profileUsable(bag) {
  if (bag === undefined) return false;
  if (nonEmpty(bag.aws_access_key_id) && nonEmpty(bag.aws_secret_access_key)) return true;
  return profileKeys.some((key) => nonEmpty(bag[key]));
}

function secretValues(env, credentials, config) {
  const values = [];
  if (nonEmpty(env.AWS_SECRET_ACCESS_KEY)) values.push(env.AWS_SECRET_ACCESS_KEY.trim());
  if (nonEmpty(env.AWS_SESSION_TOKEN)) values.push(env.AWS_SESSION_TOKEN.trim());
  for (const sections of [credentials, config]) {
    for (const bag of sections.values()) {
      for (const value of Object.values(bag)) {
        if (typeof value === "string" && value.length >= 6) values.push(value);
      }
    }
  }
  return values;
}

function missingProfile(name, secrets) {
  if (!/^[A-Za-z0-9+=,.@_-]{1,128}$/.test(name)) return "Fix: set AWS_PROFILE to a profile with credentials.";
  if (secrets.some((secret) => name.includes(secret))) return "Fix: set AWS_PROFILE to a profile with credentials.";
  return `Error: failed to get shared config profile, ${name}`;
}

export function credentialProblem({ env, credentialsText, configText, webIdentityFileExists }) {
  if (nonEmpty(env.AWS_ACCESS_KEY_ID) && nonEmpty(env.AWS_SECRET_ACCESS_KEY)) return undefined;
  if (nonEmpty(env.AWS_WEB_IDENTITY_TOKEN_FILE) && webIdentityFileExists) return undefined;
  if (nonEmpty(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) || nonEmpty(env.AWS_CONTAINER_CREDENTIALS_FULL_URI)) {
    return undefined;
  }
  const credentials = parseIni(credentialsText);
  const config = parseIni(configText);
  const named = nonEmpty(env.AWS_PROFILE) ? env.AWS_PROFILE.trim() : "";
  const profile = named === "" ? "default" : named;
  if (profileUsable(credentials.get(profile)) || profileUsable(config.get(profile))) return undefined;
  if (named === "") return "Fix: set AWS_PROFILE to a profile with credentials.";
  return missingProfile(named, secretValues(env, credentials, config));
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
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
  const home = process.env.HOME ?? "";
  const credentialsPath = process.env.AWS_SHARED_CREDENTIALS_FILE || `${home}/.aws/credentials`;
  const configPath = process.env.AWS_CONFIG_FILE || `${home}/.aws/config`;
  const tokenFile = process.env.AWS_WEB_IDENTITY_TOKEN_FILE ?? "";
  const problem = credentialProblem({
    env: process.env,
    credentialsText: readText(credentialsPath),
    configText: readText(configPath),
    webIdentityFileExists: tokenFile !== "" && existsSync(tokenFile),
  });
  if (problem !== undefined) {
    console.error(problem);
    process.exit(1);
  }
}
