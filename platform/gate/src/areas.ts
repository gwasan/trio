import { repoRoot } from "./repo-root.ts";
import { configuredTeams, PLATFORM_FILES, PLATFORM_PREFIXES } from "./teams.ts";

export type Area =
  | { readonly kind: "team"; readonly team: string }
  | { readonly kind: "platform" };

export function areaForPath(
  file: string,
  approved: readonly string[] = configuredTeams(repoRoot(import.meta.url)),
): Area | { readonly kind: "unknown"; readonly file: string } | null {
  const normalised = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalised === "" || normalised.endsWith("/")) return null;
  if (normalised.split("/").includes("..")) return { kind: "unknown", file: normalised };
  if (
    PLATFORM_PREFIXES.some((prefix) => normalised.startsWith(prefix)) ||
    (PLATFORM_FILES as readonly string[]).includes(normalised)
  ) {
    return { kind: "platform" };
  }
  const teamPattern =
    approved.length === 0
      ? undefined
      : new RegExp(`^(?:apis|screens|specs|config/teams)/(${approved.join("|")})(?:/|$)`);
  const team = teamPattern?.exec(normalised);
  if (team?.[1] !== undefined) return { kind: "team", team: team[1] };
  if (normalised.startsWith("config/teams/") || /^(?:apis|screens|specs)\//.test(normalised)) {
    return { kind: "unknown", file: normalised };
  }
  return { kind: "platform" };
}

export function teamsTouched(
  files: readonly string[],
  approved: readonly string[] = configuredTeams(repoRoot(import.meta.url)),
): { teams: string[]; unknown: string[] } {
  const teams = new Set<string>();
  const unknown: string[] = [];
  for (const file of files) {
    const area = areaForPath(file, approved);
    if (area === null) continue;
    if (area.kind === "team") teams.add(area.team);
    if (area.kind === "unknown") unknown.push(area.file);
  }
  return { teams: [...teams].sort(), unknown };
}
