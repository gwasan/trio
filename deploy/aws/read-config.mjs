import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function fail(message) {
  throw new Error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
}

function nextContent(lines, start) {
  for (let index = start; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) return index;
  }
  return null;
}

function parseScalar(raw, lineNumber) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?[0-9]+$/.test(raw)) return Number(raw);
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    return raw.slice(1, -1);
  }
  if (raw.includes("#")) fail(`line ${lineNumber + 1} has an inline comment. Move it to its own line.`);
  return raw;
}

export function parseSimpleYaml(text) {
  if (text.includes("\t")) fail("trio.config.yaml must use spaces, not tabs.");
  const root = {};
  const stack = [{ indent: -1, value: root }];
  const lines = text.split(/\r?\n/);
  for (let number = 0; number < lines.length; number += 1) {
    const raw = lines[number];
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    if (indent % 2 !== 0) fail(`line ${number + 1} must use two-space indents.`);
    const line = raw.slice(indent);
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].value;
    if (Array.isArray(parent)) {
      if (!line.startsWith("- ")) fail(`line ${number + 1} must be a list item.`);
      parent.push(parseScalar(line.slice(2).trim(), number));
      continue;
    }
    if (line.startsWith("- ")) fail(`line ${number + 1} is a list item outside a list.`);
    const split = line.indexOf(":");
    if (split <= 0) fail(`line ${number + 1} must be a key.`);
    const key = line.slice(0, split).trim();
    const rest = line.slice(split + 1).trim();
    if (rest === "") {
      const next = nextContent(lines, number + 1);
      const child = next !== null && lines[next].trim().startsWith("- ") ? [] : {};
      parent[key] = child;
      stack.push({ indent, value: child });
    } else {
      parent[key] = parseScalar(rest, number);
    }
  }
  return root;
}

function asObject(value, label) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${label} must be a mapping.`);
  }
  return value;
}

function asString(value, label) {
  if (typeof value !== "string") fail(`${label} must be a string.`);
  return value;
}

function nameList(value, label) {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} must be a non-empty list.`);
  const names = [];
  for (const item of value) {
    if (typeof item !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(item)) {
      fail(`${label} entries must be lowercase names.`);
    }
    if (names.includes(item)) fail(`${label} lists ${item} more than once.`);
    names.push(item);
  }
  return names;
}

export function loadConfig(text) {
  if (/AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_|sk-[A-Za-z0-9]{10,}|BEGIN [A-Z ]*PRIVATE KEY/.test(text)) {
    fail("trio.config.yaml looks like it contains a key or token. Remove it.");
  }
  const document = asObject(parseSimpleYaml(text), "trio.config.yaml");
  const git = asObject(document.git, "git");
  const aws = asObject(document.aws, "aws");
  const appName = asString(document.app, "app");
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appName)) fail("app must be a lowercase name of at most 32 characters.");
  const region = asString(document.region, "region");
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/.test(region)) fail("region must look like ap-southeast-2.");
  const gitUrl = asString(git.url, "git.url");
  if (!/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~!$&'()*+,;=%-]*)+$/.test(gitUrl) || gitUrl.includes("@")) {
    fail("git.url must be an https URL without credentials.");
  }
  const gitRef = asString(git.ref, "git.ref");
  if (!/^[A-Za-z0-9._/-]+$/.test(gitRef) || gitRef.includes("..")) {
    fail("git.ref must be a branch, tag, or commit.");
  }
  const teams = nameList(document.teams, "teams");
  const modelIds = document.models;
  if (!Array.isArray(modelIds) || modelIds.length === 0) fail("models must be a non-empty list.");
  for (const id of modelIds) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(id)) {
      fail("each models entry must be a Bedrock model id.");
    }
  }
  const instanceType = asString(aws.instance_type, "aws.instance_type");
  if (!/^[a-z][a-z0-9]*\.[a-z0-9]+$/.test(instanceType)) fail("aws.instance_type must look like t4g.medium.");
  const architecture = asString(aws.architecture, "aws.architecture");
  if (architecture !== "arm64" && architecture !== "x86_64") fail("aws.architecture must be arm64 or x86_64.");
  const rootVolume = aws.root_volume_gb;
  if (typeof rootVolume !== "number" || rootVolume < 30 || rootVolume > 100) {
    fail("aws.root_volume_gb must be a whole number from 30 to 100.");
  }
  const subnetId = asString(aws.subnet_id, "aws.subnet_id");
  if (subnetId !== "" && !/^subnet-[a-z0-9]+$/.test(subnetId)) fail("aws.subnet_id must be empty or a subnet id.");
  const hostnameService = asString(aws.hostname_service, "aws.hostname_service");
  if (!["sslip.io", "nip.io", "dns"].includes(hostnameService)) {
    fail("aws.hostname_service must be sslip.io, nip.io, or dns.");
  }
  const hostname = asString(aws.hostname, "aws.hostname");
  const hostnameOk = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/.test(hostname);
  if (hostname === "" && hostnameService === "dns") fail("aws.hostname is required when aws.hostname_service is dns.");
  if (hostname !== "" && !hostnameOk) fail("aws.hostname must be a DNS name.");
  if (typeof aws.budget_enabled !== "boolean") fail("aws.budget_enabled must be true or false.");
  const budgetUsd = aws.budget_usd;
  if (typeof budgetUsd !== "number" || budgetUsd < 1 || budgetUsd > 1000) {
    fail("aws.budget_usd must be a whole number from 1 to 1000.");
  }
  const autoStop = asString(aws.auto_stop, "aws.auto_stop");
  if (autoStop !== "" && !/^(cron|rate)\([^)]+\)$/.test(autoStop)) {
    fail("aws.auto_stop must be empty or a cron(...) or rate(...) expression.");
  }
  const budgetEmail = asString(aws.budget_email, "aws.budget_email");
  if (budgetEmail !== "" && !/^[^\s@]+@[^\s@]+$/.test(budgetEmail)) {
    fail("aws.budget_email must be empty or an email address. Do not commit an address.");
  }
  const acme = asString(aws.acme_email, "aws.acme_email");
  if (acme !== "" && !/^[^\s@]+@[^\s@]+$/.test(acme)) fail("aws.acme_email must be empty or an email address.");
  return {
    app_name: appName,
    region,
    git_url: gitUrl,
    git_ref: gitRef,
    teams,
    model_ids: modelIds,
    instance_type: instanceType,
    architecture,
    root_volume_gb: rootVolume,
    subnet_id: subnetId,
    hostname_service: hostnameService,
    hostname,
    budget_enabled: aws.budget_enabled,
    budget_usd: budgetUsd,
    auto_stop: autoStop,
    budget_email: budgetEmail,
    acme_email: acme,
  };
}

export function modelNames(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*name:\s*(\S+)\s*$/.exec(line);
    if (match?.[1] !== undefined) names.push(match[1]);
  }
  const unique = [];
  for (const name of names) {
    if (!unique.includes(name)) unique.push(name);
  }
  return unique;
}

export function passwordTeams(text) {
  const teams = [];
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^  team_passwords:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (!line.startsWith("    ")) break;
    const match = /^    ([a-z0-9-]+):/.exec(line);
    if (match?.[1] !== undefined) teams.push(match[1]);
  }
  return teams;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  const file = process.argv[2];
  if (file === undefined) {
    console.error("Fix: pass the path to trio.config.yaml.");
    process.exit(2);
  }
  try {
    const config = loadConfig(readFileSync(file, "utf8"));
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: trio.config.yaml could not be read.");
    process.exit(1);
  }
}
