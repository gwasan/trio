import { readFileSync } from "node:fs";

const tag = process.env.GITHUB_REF_NAME ?? "";
const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version?: string }).version;
if (tag !== `v${version}`) {
  console.error(`Fix: tag ${tag} must be v${version} to match package.json.`);
  process.exit(1);
}
console.log(`tag ${tag} matches package ${version}`);
