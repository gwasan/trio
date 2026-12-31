export type UserFacingCriterion = {
  readonly id: string;
  readonly text: string;
  readonly userFacing: true;
};

export type ExcludedCheck = {
  readonly text: string;
  readonly reason: string;
};

export type AcceptancePlan = {
  readonly userFacing: readonly UserFacingCriterion[];
  readonly excluded: readonly ExcludedCheck[];
};

export const PLAN_CHECK_REASON =
  "Generated as a plan check by the engineering brief, not marked as the user-facing goal. Proof does not require a journey for it.";

export function acceptancePlanFromGoal(humanGoal: string, planChecks: readonly string[]): AcceptancePlan {
  const goal = humanGoal.trim();
  return {
    userFacing: goal === "" ? [] : [{ id: "AC1", text: goal, userFacing: true }],
    excluded: planChecks.map((text) => ({ text, reason: PLAN_CHECK_REASON })),
  };
}

export function readAcceptancePlan(value: unknown): AcceptancePlan | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as { userFacing?: unknown; excluded?: unknown };
  if (!Array.isArray(record.userFacing) || !Array.isArray(record.excluded)) return undefined;
  const userFacing: UserFacingCriterion[] = [];
  for (const item of record.userFacing) {
    if (item === null || typeof item !== "object") return undefined;
    const row = item as { id?: unknown; text?: unknown; userFacing?: unknown };
    if (typeof row.id !== "string" || typeof row.text !== "string" || row.userFacing !== true) return undefined;
    userFacing.push({ id: row.id, text: row.text, userFacing: true });
  }
  const excluded: ExcludedCheck[] = [];
  for (const item of record.excluded) {
    if (item === null || typeof item !== "object") return undefined;
    const row = item as { text?: unknown; reason?: unknown };
    if (typeof row.text !== "string" || typeof row.reason !== "string") return undefined;
    excluded.push({ text: row.text, reason: row.reason });
  }
  return { userFacing, excluded };
}

export function acceptancePlanFromStoredPlan(context: Record<string, unknown> | undefined): AcceptancePlan {
  const stored = readAcceptancePlan(context?.acceptance);
  if (stored !== undefined) return stored;
  const goal =
    typeof context?.humanGoal === "string" && context.humanGoal.trim() !== ""
      ? context.humanGoal
      : typeof context?.request === "string"
        ? context.request
        : "";
  const checks = Array.isArray(context?.criteria)
    ? context.criteria.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  return acceptancePlanFromGoal(goal, checks);
}

export function formatAcceptanceForBuilder(plan: AcceptancePlan): string {
  const lines = [
    "User-facing acceptance criteria:",
    ...plan.userFacing.map((item) => "- " + item.id + ": " + item.text),
    "Every journey for ACn carries @ACn on its test or its describe. Put each id on the Playwright journey that acts and asserts that criterion, as { tag: \"@ACn\" }. A title prefix such as \"AC1 ...\" is not accepted.",
    "Proof pairs a journey to a criterion only by that id.",
  ];
  if (plan.excluded.length > 0) {
    lines.push("Plan checks that are not journey criteria:");
    for (const item of plan.excluded) lines.push("- " + item.text + " (" + item.reason + ")");
  }
  return lines.join("\n");
}

export function excludedReport(plan: AcceptancePlan): string {
  if (plan.excluded.length === 0) return "";
  return plan.excluded.map((item) => "Excluded from journey proof: " + item.text + " Reason: " + item.reason).join("\n");
}
