import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function destroyDecision({ yes, tty, answer }) {
  if (yes === true) return { callTofu: true, message: "" };
  if (tty === true && answer === "yes") return { callTofu: true, message: "" };
  if (tty === true) return { callTofu: false, message: "Fix: type yes to destroy." };
  return { callTofu: false, message: "Fix: destroy needs --yes." };
}

function flag(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let answer = "";
  try {
    answer = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  } catch {
    answer = "";
  }
  const decision = destroyDecision({ yes: flag("--yes") === "1", tty: flag("--tty") === "1", answer });
  if (!decision.callTofu) {
    console.error(decision.message);
    process.exit(1);
  }
}
