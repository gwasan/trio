import { PLATFORM_FILES, PLATFORM_PREFIXES, REQUIRED_TEAMS } from "./teams.js";
export function areaForPath(file, approved = REQUIRED_TEAMS) {
    const normalised = file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalised === "" || normalised.endsWith("/"))
        return null;
    if (normalised.split("/").includes(".."))
        return { kind: "unknown", file: normalised };
    if (PLATFORM_PREFIXES.some((prefix) => normalised.startsWith(prefix)) ||
        PLATFORM_FILES.includes(normalised)) {
        return { kind: "platform" };
    }
    const teamPattern = approved.length === 0
        ? undefined
        : new RegExp(`^(?:apis|screens|specs|config/teams)/(${approved.join("|")})(?:/|$)`);
    const team = teamPattern?.exec(normalised);
    if (team?.[1] !== undefined)
        return { kind: "team", team: team[1] };
    if (normalised.startsWith("config/teams/") || /^(?:apis|screens|specs)\//.test(normalised)) {
        return { kind: "unknown", file: normalised };
    }
    return { kind: "platform" };
}
export function teamsTouched(files, approved = REQUIRED_TEAMS) {
    const teams = new Set();
    const unknown = [];
    for (const file of files) {
        const area = areaForPath(file, approved);
        if (area === null)
            continue;
        if (area.kind === "team")
            teams.add(area.team);
        if (area.kind === "unknown")
            unknown.push(area.file);
    }
    return { teams: [...teams].sort(), unknown };
}
