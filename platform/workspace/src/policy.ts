import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

export type PolicyBaseline = {
  readonly comments: "strict" | "off";
  readonly secret_scan: boolean;
  readonly dockerfile: boolean;
  readonly health_boot: boolean;
  readonly extra_checks: readonly string[];
};

export type QualityTools = {
  readonly coverage: boolean;
  readonly dependency_audit: boolean;
  readonly container_scan: boolean;
  readonly load_smoke: boolean;
  readonly otel: boolean;
};

export type ProductPolicy = {
  readonly policy: PolicyBaseline;
  readonly qualityTools: QualityTools;
  readonly complianceSre: boolean;
};

export const DEFAULT_POLICY: PolicyBaseline = {
  comments: "strict",
  secret_scan: true,
  dockerfile: true,
  health_boot: true,
  extra_checks: [],
};

export const DEFAULT_QUALITY_TOOLS: QualityTools = {
  coverage: false,
  dependency_audit: false,
  container_scan: false,
  load_smoke: false,
  otel: false,
};

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asComments(value: unknown, fallback: "strict" | "off"): "strict" | "off" {
  if (value === "strict" || value === "off") return value;
  return fallback;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

export function loadProductPolicy(text: string): ProductPolicy {
  let document: unknown = {};
  try {
    document = text.trim() === "" ? {} : parse(text);
  } catch {
    document = {};
  }
  const root = asRecord(document);
  const policy = asRecord(root.policy);
  const quality = asRecord(root.quality_tools);
  const bots = asRecord(root.bots);
  const compliance =
    typeof root.compliance_sre === "boolean"
      ? root.compliance_sre
      : typeof root.complianceSre === "boolean"
        ? root.complianceSre
        : typeof bots.compliance_sre === "boolean"
          ? bots.compliance_sre
          : typeof bots.complianceSre === "boolean"
            ? bots.complianceSre
            : true;
  return {
    policy: {
      comments: asComments(policy.comments, DEFAULT_POLICY.comments),
      secret_scan: asBoolean(policy.secret_scan, DEFAULT_POLICY.secret_scan),
      dockerfile: asBoolean(policy.dockerfile, DEFAULT_POLICY.dockerfile),
      health_boot: asBoolean(policy.health_boot, DEFAULT_POLICY.health_boot),
      extra_checks: asStringList(policy.extra_checks),
    },
    qualityTools: {
      coverage: asBoolean(quality.coverage, DEFAULT_QUALITY_TOOLS.coverage),
      dependency_audit: asBoolean(quality.dependency_audit, DEFAULT_QUALITY_TOOLS.dependency_audit),
      container_scan: asBoolean(quality.container_scan, DEFAULT_QUALITY_TOOLS.container_scan),
      load_smoke: asBoolean(quality.load_smoke, DEFAULT_QUALITY_TOOLS.load_smoke),
      otel: asBoolean(quality.otel, DEFAULT_QUALITY_TOOLS.otel),
    },
    complianceSre: compliance,
  };
}

export function loadProductPolicyFile(root: string): ProductPolicy {
  const file = join(root, "trio.config.yaml");
  if (!existsSync(file)) return loadProductPolicy("");
  return loadProductPolicy(readFileSync(file, "utf8"));
}

export function policyWeakeningProblems(baseline: ProductPolicy, overlay: ProductPolicy): string[] {
  const problems: string[] = [];
  if (baseline.policy.comments === "strict" && overlay.policy.comments !== "strict") {
    problems.push("Fix: a squad cannot weaken the org policy baseline for comments.");
  }
  if (baseline.policy.secret_scan && !overlay.policy.secret_scan) {
    problems.push("Fix: a squad cannot weaken the org policy baseline for secret_scan.");
  }
  if (baseline.policy.dockerfile && !overlay.policy.dockerfile) {
    problems.push("Fix: a squad cannot weaken the org policy baseline for dockerfile.");
  }
  if (baseline.policy.health_boot && !overlay.policy.health_boot) {
    problems.push("Fix: a squad cannot weaken the org policy baseline for health_boot.");
  }
  return problems;
}
