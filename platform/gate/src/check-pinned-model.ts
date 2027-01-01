import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const PINNED_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const ROLE_KEYS = ["chief_of_staff", "engineer", "tester", "builder", "planner", "chat", "reviewer"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readYaml(file: string): unknown {
  return parse(readFileSync(file, "utf8"));
}

export function isPinnedModelId(id: string): boolean {
  const trimmed = id.trim();
  if (trimmed === "" || !PINNED_ID.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "latest" || lower === "default" || lower.includes("*") || lower.endsWith(":latest") || lower.endsWith("/latest")) {
    return false;
  }
  return true;
}

function ladderNames(ladder: unknown): string[] | undefined {
  if (!Array.isArray(ladder)) return undefined;
  const names: string[] = [];
  for (const step of ladder) {
    if (!isRecord(step) || typeof step.name !== "string") return undefined;
    names.push(step.name.trim());
  }
  return names;
}

function roleProblem(role: string, ids: readonly string[], pinned: string | undefined): string[] {
  if (ids.length === 0) return ["Fix: role " + role + " does not resolve to a pinned model id."];
  if (ids.length !== 1) {
    return ["Fix: role " + role + " resolves to " + String(ids.length) + " model ids. Each role must resolve to one pinned model id."];
  }
  const id = ids[0] ?? "";
  if (!isPinnedModelId(id)) return ["Fix: role " + role + " resolves to unpinned model id " + id + "."];
  if (pinned !== undefined && id !== pinned) {
    return ["Fix: role " + role + " resolves to " + id + ", which is not the pinned model id " + pinned + "."];
  }
  return [];
}

function collectAgentRoles(document: unknown, prefix: string): Array<{ role: string; ids: string[] }> {
  if (!isRecord(document)) return [];
  const found: Array<{ role: string; ids: string[] }> = [];
  const agents = isRecord(document.agents) ? document.agents : undefined;
  if (agents !== undefined) {
    for (const [role, agent] of Object.entries(agents)) {
      if (!isRecord(agent)) continue;
      found.push({ role: prefix + role, ids: ladderNames(agent.model_ladder) ?? [] });
      const fallback = ladderNames(agent.fallback);
      if (fallback !== undefined && fallback.length > 0) found.push({ role: prefix + role + ".fallback", ids: fallback });
    }
  }
  const ladders = isRecord(document.model_ladders) ? document.model_ladders : undefined;
  if (ladders !== undefined) {
    for (const [role, ladder] of Object.entries(ladders)) {
      found.push({ role: prefix + "model_ladders." + role, ids: ladderNames(ladder) ?? [] });
    }
  }
  return found;
}

function pinnedFromModels(document: unknown): { pinned?: string; problems: string[] } {
  if (!isRecord(document) || !("models" in document)) return { problems: [] };
  const models = document.models;
  if (Array.isArray(models)) {
    const ids = models.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "");
    if (ids.length !== 1) {
      return { problems: ["Fix: models must list exactly one pinned model id."] };
    }
    const id = ids[0] ?? "";
    if (!isPinnedModelId(id)) return { problems: ["Fix: models lists unpinned model id " + id + "."] };
    return { pinned: id, problems: [] };
  }
  if (isRecord(models)) {
    const ids = ROLE_KEYS.map((role) => models[role]).filter((item): item is string => typeof item === "string").map((item) => item.trim());
    const unique = [...new Set(ids)];
    if (unique.length !== 1) return { problems: ["Fix: models must resolve every listed role to one pinned model id."] };
    const id = unique[0] ?? "";
    if (!isPinnedModelId(id)) return { problems: ["Fix: models lists unpinned model id " + id + "."] };
    return { pinned: id, problems: [] };
  }
  return { problems: ["Fix: models must be one pinned model id."] };
}

function roleModelProblems(document: unknown, pinned: string | undefined): string[] {
  if (!isRecord(document) || !isRecord(document.role_models)) return [];
  const problems: string[] = [];
  for (const [role, value] of Object.entries(document.role_models)) {
    if (typeof value !== "string") {
      problems.push("Fix: role_models." + role + " must be one pinned model id.");
      continue;
    }
    problems.push(...roleProblem("role_models." + role, [value.trim()], pinned));
  }
  return problems;
}

export function pinnedModelProblems(root: string): string[] {
  const problems: string[] = [];
  const roles: Array<{ role: string; ids: string[] }> = [];
  let pinned: string | undefined;

  const appFile = join(root, "trio.config.yaml");
  if (existsSync(appFile)) {
    try {
      const app = readYaml(appFile);
      const fromModels = pinnedFromModels(app);
      problems.push(...fromModels.problems);
      pinned = fromModels.pinned;
      if (isRecord(app) && isRecord(app.models)) {
        for (const [role, value] of Object.entries(app.models)) {
          if (typeof value === "string") roles.push({ role: "models." + role, ids: [value.trim()] });
        }
      }
      problems.push(...roleModelProblems(app, pinned));
    } catch {
      problems.push("Fix: trio.config.yaml could not be read for the pinned model check.");
    }
  }

  const baseFile = join(root, "config", "base.yaml");
  if (existsSync(baseFile)) {
    try {
      roles.push(...collectAgentRoles(readYaml(baseFile), "agents."));
    } catch {
      problems.push("Fix: config/base.yaml could not be read for the pinned model check.");
    }
  }

  const spikeFile = join(root, "spikes", "runtime", "config", "base.yaml");
  if (existsSync(spikeFile)) {
    try {
      roles.push(...collectAgentRoles(readYaml(spikeFile), "spikes.runtime.agents."));
    } catch {
      problems.push("Fix: spikes/runtime/config/base.yaml could not be read for the pinned model check.");
    }
  }

  const templateFile = join(root, "template", "app", "trio.config.yaml");
  if (existsSync(templateFile)) {
    try {
      const fromModels = pinnedFromModels(readYaml(templateFile));
      for (const problem of fromModels.problems) problems.push(problem.replace("models", "template/app/trio.config.yaml models"));
      if (pinned !== undefined && fromModels.pinned !== undefined && fromModels.pinned !== pinned) {
        problems.push("Fix: template/app/trio.config.yaml lists " + fromModels.pinned + ", which is not the pinned model id " + pinned + ".");
      }
    } catch {
      problems.push("Fix: template/app/trio.config.yaml could not be read for the pinned model check.");
    }
  }

  const helmFile = join(root, "deploy", "helm", "trio", "values.yaml");
  if (existsSync(helmFile)) {
    try {
      const helm = readYaml(helmFile);
      const model = isRecord(helm) && isRecord(helm.provider) && typeof helm.provider.model === "string" ? helm.provider.model.trim() : "";
      if (model === "") problems.push("Fix: deploy/helm/trio/values.yaml does not name a pinned model id.");
      else roles.push({ role: "deploy/helm/trio/values.yaml provider.model", ids: [model] });
    } catch {
      problems.push("Fix: deploy/helm/trio/values.yaml could not be read for the pinned model check.");
    }
  }

  const teamsDir = join(root, "config", "teams");
  if (existsSync(teamsDir)) {
    for (const team of readdirSync(teamsDir).sort()) {
      const file = join(teamsDir, team, "team.yaml");
      if (!existsSync(file)) continue;
      try {
        roles.push(...collectAgentRoles(readYaml(file), "teams." + team + "."));
      } catch {
        problems.push("Fix: config/teams/" + team + "/team.yaml could not be read for the pinned model check.");
      }
    }
  }

  if (pinned === undefined) {
    const singles = roles.filter((entry) => entry.ids.length === 1).map((entry) => entry.ids[0] ?? "");
    const unique = [...new Set(singles.filter((id) => id !== ""))];
    if (unique.length === 1 && isPinnedModelId(unique[0] ?? "")) pinned = unique[0];
  }

  if (pinned === undefined && problems.length === 0 && roles.length === 0) {
    problems.push("Fix: no pinned model id is configured.");
  }

  for (const entry of roles) {
    for (const problem of roleProblem(entry.role, entry.ids, pinned)) {
      problems.push(problem.includes("pinned model id") || pinned === undefined ? problem : problem.replace(/\.$/, " " + pinned + "."));
    }
  }

  if (pinned !== undefined && !isPinnedModelId(pinned)) {
    problems.push("Fix: the configured model id " + pinned + " is unpinned.");
  }

  return problems;
}

if (isDirectRun(import.meta.url)) {
  const requested = process.argv.slice(2).find((arg) => arg !== "--");
  const root = requested !== undefined && requested !== "" ? requested : repoRoot(import.meta.url);
  const problems = pinnedModelProblems(root);
  if (problems.length === 0) {
    console.log("pinned-model: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}
