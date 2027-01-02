import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const declaration = JSON.parse(readFileSync(join(process.cwd(), "config/runner-toolchain.json"), "utf8"));
const cacheKey = `ms-playwright-${declaration.playwrightBrowser}-${declaration.playwrightVersion}`;
const lines = [
  `node=${declaration.node}`,
  `pnpm=${declaration.pnpm}`,
  `awsRegion=${declaration.awsRegion}`,
  `playwrightBrowser=${declaration.playwrightBrowser}`,
  `playwrightVersion=${declaration.playwrightVersion}`,
  `playwrightCacheKey=${cacheKey}`,
  `lintModules=${declaration.lintModules}`,
];
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
if (process.env.GITHUB_ENV) {
  appendFileSync(process.env.GITHUB_ENV, `AWS_REGION=${declaration.awsRegion}\n`);
}
for (const line of lines) console.log(line);
