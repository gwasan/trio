import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readLadder } from "../runtime/providers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");

function fail(message) {
  console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
  process.exit(1);
}

/** An image digest is name@sha256:<64 hex>. Any other @ is an email address. */
export function containsEmail(text) {
  return text.replace(/@sha256:[a-f0-9]{64}/g, "").includes("@");
}

function listUnder(text, key) {
  const items = [];
  let on = false;
  for (const line of text.split(/\n/)) {
    if (line === `${key}:`) {
      on = true;
      continue;
    }
    if (!on) continue;
    if (line.startsWith("  - ")) {
      items.push(line.slice(4).trim());
      continue;
    }
    if (line.trim() === "") continue;
    break;
  }
  return items;
}

function field(text, key) {
  const match = new RegExp(`^  ${key}: (.*)$`, "m").exec(text);
  return match?.[1]?.trim() ?? "";
}

function top(text, key) {
  const match = new RegExp(`^${key}: (.*)$`, "m").exec(text);
  return match?.[1]?.trim() ?? "";
}

function envValues(text, name) {
  const re = new RegExp(`- name: ${name}\\n\\s+value: "([^"]*)"`, "g");
  return [...text.matchAll(re)].map((match) => match[1] ?? "");
}

function countKind(text, kind) {
  return [...text.matchAll(new RegExp(`^kind: ${kind}$`, "gm"))].length;
}

function staticCheck() {
  const values = readFileSync(join(here, "trio/values.yaml"), "utf8");
  const configTeams = listUnder(readFileSync(join(root, "trio.config.yaml"), "utf8"), "teams");
  const chartTeams = listUnder(values, "teams");
  if (configTeams.length === 0 || chartTeams.join("|") !== configTeams.join("|")) {
    fail("deploy/helm/trio/values.yaml teams must match trio.config.yaml, in the same order.");
  }
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  const model = readLadder(base, "chief-of-staff").model;
  if (field(values, "model") !== model) {
    fail(`Helm provider.model must be the first ladder rung ${model}.`);
  }
  const region = top(base, "region");
  if (field(values, "region") !== region) {
    fail(`Helm provider.region must match config/base.yaml region ${region}.`);
  }
  if (top(values, "environment") !== "kubernetes") {
    fail("Helm environment must be kubernetes.");
  }
  const schema = JSON.parse(readFileSync(join(root, "config/schema/base.schema.json"), "utf8"));
  const allowed = schema.properties?.environment?.enum;
  if (!Array.isArray(allowed) || !allowed.includes("kubernetes")) {
    fail("config/schema/base.schema.json must allow environment kubernetes.");
  }
  const banned = [
    join(root, "trio.config.yaml"),
    join(root, "deploy/compose.yaml"),
    join(here, "trio/values.yaml"),
  ];
  for (const file of banned) {
    if (containsEmail(readFileSync(file, "utf8"))) {
      fail(`${file} must not contain an email address.`);
    }
  }
  console.log("helm static ok");
}

function renderCheck(file, teamsFile, region) {
  const text = readFileSync(file, "utf8");
  const expected = JSON.parse(readFileSync(teamsFile, "utf8"));
  if (!Array.isArray(expected) || expected.length === 0) fail("the team list is empty.");
  if (containsEmail(text)) fail("the rendered chart contains an email address.");
  const workloads = 2 + expected.length * 3;
  if (countKind(text, "Deployment") !== workloads || countKind(text, "Service") !== workloads) {
    fail(`expected ${workloads} deployments and services for ${expected.length} teams.`);
  }
  const environments = envValues(text, "TRIO_ENVIRONMENT");
  if (environments.length !== workloads || environments.some((value) => value !== "kubernetes")) {
    fail("every workload must set TRIO_ENVIRONMENT to kubernetes.");
  }
  const providers = envValues(text, "TRIO_PROVIDER");
  if (providers.length !== expected.length * 3 || providers.some((value) => value !== "fake")) {
    fail("every agent must use the fake provider unless values say otherwise.");
  }
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  const model = readLadder(base, "chief-of-staff").model;
  const models = envValues(text, "TRIO_MODEL");
  if (models.length !== expected.length * 3 || models.some((value) => value !== model)) {
    fail(`every agent model must be the first ladder rung ${model}.`);
  }
  const regions = envValues(text, "AWS_REGION");
  if (regions.length !== expected.length * 3 || regions.some((value) => value !== region)) {
    fail(`every agent region must be ${region}.`);
  }
  const roles = envValues(text, "TRIO_ROLE");
  for (const role of ["chief-of-staff", "engineer", "tester"]) {
    if (roles.filter((value) => value === role).length !== expected.length) {
      fail(`${role} must be rendered once per team.`);
    }
  }
  const teams = envValues(text, "TRIO_TEAM");
  const counts = new Map();
  for (const team of teams) counts.set(team, (counts.get(team) ?? 0) + 1);
  for (const team of expected) {
    if (counts.get(team) !== 3) fail(`${team} must have one chief of staff, engineer, and tester.`);
  }
  if (counts.size !== expected.length) fail("the chart rendered a team that was not requested.");
  const values = readFileSync(join(here, "trio/values.yaml"), "utf8");
  const images = {
    portal: field(values, "portal"),
    runtime: field(values, "runtime"),
    memory: field(values, "memory"),
  };
  const rendered = [...text.matchAll(/^ {10}image: "([^"]+)"$/gm)].map((match) => match[1]);
  const runtimeCount = rendered.filter((image) => image === images.runtime).length;
  const portalCount = rendered.filter((image) => image === images.portal).length;
  const memoryCount = rendered.filter((image) => image === images.memory).length;
  if (runtimeCount !== expected.length * 3 || portalCount !== 1 || memoryCount !== 1) {
    fail("portal, memory, and runtime images must come from values.");
  }
  console.log(`helm render ok teams=${expected.length} region=${region}`);
}

function directRun() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (directRun()) {
  const mode = process.argv[2];
  if (mode === "static") {
    staticCheck();
  } else if (mode === "render") {
    const file = process.argv[3];
    const teamsFile = process.argv[4];
    const region = process.argv[5];
    if (file === undefined || teamsFile === undefined || region === undefined) {
      fail("render needs a manifest, a team list, and a region.");
    }
    renderCheck(file, teamsFile, region);
  } else {
    fail("use static or render.");
  }
}
