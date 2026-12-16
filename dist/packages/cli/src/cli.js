import { existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addTeam } from "./add-team.js";
import { check } from "./check.js";
import { createApp } from "./new-app.js";
import { upgrade } from "./upgrade.js";
import { trioRootFrom } from "./version.js";
function directory(args) {
    const index = args.indexOf("--dir");
    if (index === -1)
        return process.cwd();
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error("Fix: --dir needs a path.");
    }
    return resolve(value);
}
function withoutDir(args) {
    const index = args.indexOf("--dir");
    if (index === -1)
        return [...args];
    return [...args.slice(0, index), ...args.slice(index + 2)];
}
export async function main(argv) {
    const [command, ...rest] = argv;
    if (command === "new")
        return createApp(rest[0]);
    if (command === "add" && rest[0] === "team")
        return addTeam(withoutDir(rest.slice(1))[0], directory(rest));
    if (command === "check")
        return check(directory(rest));
    if (command === "upgrade")
        return upgrade(withoutDir(rest)[0], directory(rest));
    if (command === "dev") {
        const dir = directory(rest);
        const trio = trioRootFrom(import.meta.url);
        const serverJs = join(trio, "dist/platform/portal/src/server.js");
        const serverTs = join(trio, "platform/portal/src/server.ts");
        const args = existsSync(serverJs) ? [serverJs] : ["--experimental-strip-types", serverTs];
        const result = spawnSync(process.execPath, args, {
            cwd: dir,
            stdio: "inherit",
            env: { ...process.env, TRIO_APP_ROOT: dir },
        });
        return result.status ?? 1;
    }
    if (command === "version" || command === "--version") {
        const { printVersion } = await import("./check.js");
        printVersion();
        return 0;
    }
    console.error("Fix: use trio new <dir>, trio add team <name>, trio check, trio upgrade [version], or trio dev.");
    return 1;
}
const invoked = process.argv[1];
if (invoked !== undefined) {
    let direct = false;
    try {
        direct = realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        direct = false;
    }
    if (direct) {
        main(process.argv.slice(2))
            .then((status) => {
            process.exitCode = status;
        })
            .catch((error) => {
            console.error(error instanceof Error ? error.message : "trio failed");
            process.exitCode = 1;
        });
    }
}
