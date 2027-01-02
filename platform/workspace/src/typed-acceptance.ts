export type TypedAcceptanceCriterion = {
  readonly id: string;
  readonly outcome: string;
  readonly given: string;
  readonly when: string;
  readonly then: string;
  readonly route: string;
  readonly viewports: readonly number[];
  readonly expected: string;
};

const AMBIGUOUS = /\b(?:tbd|todo|fixme|placeholder)\b/i;

export function typedCriterionProblems(value: unknown): string[] {
  if (value === null || typeof value !== "object") return ["Fix: the acceptance criteria file is not an object."];
  const record = value as { criteria?: unknown };
  if (!Array.isArray(record.criteria) || record.criteria.length === 0) {
    return ["Fix: the acceptance criteria file has no typed criteria."];
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of record.criteria.entries()) {
    const label = "criterion " + String(index + 1);
    if (item === null || typeof item !== "object") {
      problems.push("Fix: " + label + " is not an object.");
      continue;
    }
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!/^AC[1-9][0-9]*$/.test(id)) problems.push("Fix: " + label + " has a missing or invalid id.");
    else if (seen.has(id)) problems.push("Fix: acceptance criterion id is duplicated: " + id);
    else seen.add(id);
    for (const field of ["outcome", "given", "when", "then", "route", "expected"] as const) {
      const text = typeof row[field] === "string" ? row[field].trim() : "";
      if (text === "") problems.push("Fix: " + (id || label) + " is missing " + field + ".");
      else if (AMBIGUOUS.test(text)) problems.push("Fix: " + (id || label) + " has an ambiguous " + field + ".");
    }
    const route = typeof row.route === "string" ? row.route.trim() : "";
    if (route !== "" && !route.startsWith("/")) problems.push("Fix: " + (id || label) + " route must start with /.");
    if (!Array.isArray(row.viewports) || row.viewports.length === 0 || row.viewports.some((item) => typeof item !== "number" || item <= 0)) {
      problems.push("Fix: " + (id || label) + " is missing viewports.");
    }
  }
  return problems;
}

function sentences(goal: string): string[] {
  return goal
    .split(/(?<=\.)\s+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function routeFor(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes("health")) return "/health";
  if (lower.includes("check a contact") && !lower.includes("navigation")) return "/check";
  if (lower.includes("scam alert") && !lower.includes("navigation")) return "/alerts";
  if (lower.includes("verify a message") && !lower.includes("navigation")) return "/verify";
  return "/";
}

function viewportsFor(text: string): number[] {
  const found = [...text.matchAll(/(\d{3,4})\s*px/g)].map((match) => Number(match[1]));
  const widths = found.filter((width) => width >= 320);
  if (widths.length === 0) return [390, 1280];
  if (!widths.includes(1280) && /desktop/i.test(text)) widths.push(1280);
  return [...new Set(widths)];
}

export function typedCriteriaFromGoal(goal: string): TypedAcceptanceCriterion[] {
  const parts = sentences(goal).filter((part) => !/dockerfile|root start script|no mocks/i.test(part));
  const source = parts.length > 0 ? parts : [goal.trim()];
  return source.map((part, index) => {
    const outcome = part.replace(/\s+/g, " ").trim();
    return {
      id: "AC" + String(index + 1),
      outcome,
      given: "The product is running.",
      when: "A person opens route " + routeFor(outcome),
      then: outcome,
      route: routeFor(outcome),
      viewports: viewportsFor(outcome),
      expected: outcome,
    };
  });
}

export function formatTypedCriteriaForBuilder(criteria: readonly TypedAcceptanceCriterion[]): string {
  const lines = ["User-facing acceptance criteria:"];
  for (const item of criteria) {
    lines.push("- " + item.id + ": " + item.outcome);
    lines.push("  Given: " + item.given);
    lines.push("  When: " + item.when);
    lines.push("  Then: " + item.then);
    lines.push("  Route: " + item.route);
    lines.push("  Viewports: " + item.viewports.join(", "));
    lines.push("  Expected visible result: " + item.expected);
  }
  const example = criteria[0]?.id ?? "AC1";
  lines.push("Every journey for ACn carries @ACn on its test or its describe. Put each id on the Playwright journey that acts and asserts that criterion as { tag: \"@" + example + "\" }. A title prefix such as \"AC1 ...\" is not accepted.");
  lines.push("Proof pairs a journey to a criterion only by that tag.");
  return lines.join("\n");
}
