export const FRONTEND_JOURNEY_DIRS = ["tests", "e2e"] as const;
export const JOURNEY_SPEC_DIRS = ["tests", "test", "e2e"] as const;

export function frontendContextTestPaths(app: string, context: string): readonly string[] {
  return FRONTEND_JOURNEY_DIRS.map((dir) => "apps/" + app + "/" + dir + "/" + context + "/**");
}

export function journeyTestMatchPatterns(): readonly string[] {
  return JOURNEY_SPEC_DIRS.map((dir) => dir + "/**/*.{spec,journey}.{ts,tsx,js,mjs}");
}

export function isAnyJourneySpecPath(rel: string): boolean {
  return /\.(?:spec|journey)\.(?:ts|tsx|js|mjs)$/.test(rel);
}

export function isRunJourneySpecPath(rel: string, monorepo: boolean): boolean {
  const dirs = JOURNEY_SPEC_DIRS.join("|");
  const prefix = monorepo ? "^apps/[^/]+/" : "^(?:apps/[^/]+/)?";
  return new RegExp(prefix + "(?:" + dirs + ")/.*\\.(?:spec|journey)\\.(?:ts|tsx|js|mjs)$").test(rel);
}

export function journeyLocationsSource(): string {
  return [
    "const TRIO_JOURNEY_SPEC_DIRS = " + JSON.stringify(JOURNEY_SPEC_DIRS) + ";",
    "function trioIsAnyJourneySpecPath(rel) {",
    "  return /\\.(?:spec|journey)\\.(?:ts|tsx|js|mjs)$/.test(rel);",
    "}",
    "function trioIsRunJourneySpecPath(rel, monorepo) {",
    '  const prefix = monorepo ? "^apps/[^/]+/" : "^(?:apps/[^/]+/)?";',
    '  return new RegExp(prefix + "(?:" + TRIO_JOURNEY_SPEC_DIRS.join("|") + ")/.*\\.(?:spec|journey)\\.(?:ts|tsx|js|mjs)$").test(rel);',
    "}",
    "function trioJourneyTestMatchPatterns() {",
    '  return TRIO_JOURNEY_SPEC_DIRS.map((dir) => dir + "/**/*.{spec,journey}.{ts,tsx,js,mjs}");',
    "}",
  ].join("\n");
}
