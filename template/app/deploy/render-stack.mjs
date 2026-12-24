import { readFileSync, writeFileSync } from "node:fs";

import { localAppTeams, readStackInputs, renderStack } from "./app-stack.mjs";

const host = process.env.TRIO_HOST ?? "";
const region = process.env.AWS_REGION || process.env.TRIO_REGION || "";
const model = process.env.TRIO_MODEL ?? "";
const acme = process.env.TRIO_ACME_EMAIL ?? "";
const inputs = readStackInputs(readFileSync("trio.config.yaml", "utf8"));
const rendered = renderStack({
  appName: inputs.appName,
  teams: inputs.teams,
  appTeams: localAppTeams(".", inputs.teams),
  host,
  region: region || inputs.region,
  modelId: model || inputs.models[0] || "",
  modelIds: inputs.models,
  acme: acme || inputs.acme,
});
writeFileSync("deploy/stack.compose.yaml", rendered.compose);
writeFileSync("deploy/Caddyfile", rendered.caddyfile);
console.log(`rendered ${inputs.teams.length} teams for https://${host}`);
