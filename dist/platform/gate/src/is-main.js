import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
export function isDirectRun(importMetaUrl) {
    const entry = process.argv[1];
    if (entry === undefined)
        return false;
    try {
        return realpathSync(entry) === realpathSync(fileURLToPath(importMetaUrl));
    }
    catch {
        return false;
    }
}
