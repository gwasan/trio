import { PLATFORM_FILES, PLATFORM_PREFIXES, REQUIRED_TEAMS } from "./teams.ts";

export type Area =
  | { readonly kind: "team"; readonly team: string }
  | { readonly kind: "platform" };

const teamPattern = new RegExp(
  `^(?:apis|screens|specs|config/teams)/(${REQUIRED_TEAMS.join("|")})(?:/|$)`,
);

function canonicalPath(file: string): string | null {
  const slash = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (slash === "" || slash.endsWith("/")) return null;
  const parts: string[] = [];
  for (const part of slash.split("/")) {
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join("/");
  return joined === "" ? null : joined;
}

export function areaForPath(file: string): Area | { readonly kind: "unknown"; readonly file: string } | null {
<<<<<<< HEAD
  const normalised = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalised === "" || normalised.endsWith("/")) return null;
  if (normalised.split("/").includes("..")) return { kind: "unknown", file: normalised };
  const team = teamPattern.exec(normalised);
  if (team?.[1] !== undefined) return { kind: "team", team: team[1] };
=======
  const normalised = canonicalPath(file);
  if (normalised === null) return null;
>>>>>>> 3e600ee (Fail fast on timers and platform-prefix escapes.)
  if (
    PLATFORM_PREFIXES.some((prefix) => normalised.startsWith(prefix)) ||
    (PLATFORM_FILES as readonly string[]).includes(normalised)
  ) {
    return { kind: "platform" };
  }
  if (normalised.startsWith("config/teams/") || /^(?:apis|screens|specs)\//.test(normalised)) {
    return { kind: "unknown", file: normalised };
  }
  return { kind: "platform" };
}

export function teamsTouched(files: readonly string[]): { teams: string[]; unknown: string[] } {
  const teams = new Set<string>();
  const unknown: string[] = [];
  for (const file of files) {
    const area = areaForPath(file);
    if (area === null) continue;
    if (area.kind === "team") teams.add(area.team);
    if (area.kind === "unknown") unknown.push(area.file);
  }
  return { teams: [...teams].sort(), unknown };
}
