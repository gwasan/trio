import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
export function loadPasswordFile(filePath) {
    if (filePath === undefined || filePath === "")
        return undefined;
    if (!existsSync(filePath)) {
        throw new Error(`Fix: TRIO_TEAM_PASSWORDS_FILE ${filePath} does not exist.`);
    }
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(filePath, "utf8"));
    }
    catch {
        throw new Error("Fix: the team password file must be JSON.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Fix: the team password file must be a JSON object of team names to passwords.");
    }
    const out = {};
    for (const [team, password] of Object.entries(parsed)) {
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(team)) {
            throw new Error(`Fix: ${team} is not a team name.`);
        }
        if (typeof password !== "string" || password.length === 0) {
            throw new Error(`Fix: the password for ${team} must be a non-empty string.`);
        }
        out[team] = password;
    }
    return out;
}
export function presentedPassword(header) {
    const value = Array.isArray(header) ? header[0] : header;
    if (value === undefined || !value.startsWith("Basic "))
        return null;
    const decoded = Buffer.from(value.slice("Basic ".length), "base64").toString("utf8");
    const split = decoded.indexOf(":");
    if (split < 0)
        return null;
    return decoded.slice(split + 1);
}
export function passwordMatches(expected, presented) {
    if (presented === null)
        return false;
    const left = createHash("sha256").update(expected, "utf8").digest();
    const right = createHash("sha256").update(presented, "utf8").digest();
    return timingSafeEqual(left, right);
}
