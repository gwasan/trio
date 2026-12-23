import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import fc from "fast-check";
import ts from "typescript";

import { trioConfigProblems } from "../../../packages/cli/src/check.ts";
import { checkJsonschemaBin, overlayProblems, transitionDrift, validateSchema } from "../src/check-config.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const bin = checkJsonschemaBin(root);

const spikeBase = `version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
`;

type LoadConfig = (directory: string, team: string) => unknown;

function thrown(run: () => unknown): string {
  try {
    const result = run();
    return typeof result === "string" ? result : "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? (error.stack ?? "") : "";
    return `${message}\n${stack}`;
  }
}

function hidden(token: string, output: string): void {
  assert.equal(output.includes(token), false, output);
}

function stageSpike(dir: string, base: string, team: string, routines = "routines: []\n"): void {
  mkdirSync(join(dir, "teams", "payments"), { recursive: true });
  writeFileSync(join(dir, "base.yaml"), base);
  writeFileSync(join(dir, "teams", "payments", "team.yaml"), team);
  writeFileSync(join(dir, "teams", "payments", "routines.yaml"), routines);
}

function transpileSpike(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const runtime = pathToFileURL(join(root, "platform/agent-runtime/src")).href;
  writeFileSync(
    join(dir, "runtime-link.js"),
    `export { routineSettingsError } from ${JSON.stringify(`${runtime}/routines.ts`)};\nexport { BUILT_IN_ADAPTERS, isBuiltInAdapter, isModulePath, isRegisteredProvider } from ${JSON.stringify(`${runtime}/providers.ts`)};\nexport { ConfigBoundaryError, asConfigMap, formatConfigError, keyPosition, mapChild, parseConfigText, renderConfigFailure, unknownKeyErrors } from ${JSON.stringify(`${runtime}/config-error.ts`)};\n`,
  );
  for (const name of ["scheduler.ts", "state-machine.ts", "config-error.ts", "config.ts"]) {
    const file = join(root, "spikes/runtime/src", name);
    const result = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    });
    writeFileSync(join(dir, name.replace(/\.ts$/, ".js")), result.outputText.replaceAll("@trio/runtime", "./runtime-link.js"));
  }
}

test("config errors never print a planted key, value, or parser line", async () => {
  const compiled = join(root, "spikes/runtime/.boundary");
  transpileSpike(compiled);
  try {
  const imported = (await import(pathToFileURL(join(compiled, "config.js")).href)) as { loadConfig: LoadConfig };
  const loadConfig = imported.loadConfig;

  fc.assert(
    fc.property(fc.stringMatching(/^[0-9]{8}$/), (suffix) => {
      const token = `sk-PLANTED-${suffix}`;
      const dir = createTempDir("trio-boundary-");
      try {
        const teamFile = join(dir, "team.yaml");
        writeFileSync(teamFile, `team: payments\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n${token}: 1\n`);
        const schema = validateSchema(bin, join(root, "config/schema/team.schema.json"), teamFile);
        hidden(token, schema.message);
        assert.match(schema.message, /unknown key #\d+ under the document/);
        const overlay = overlayProblems(teamFile).join("\n");
        hidden(token, overlay);
        assert.match(overlay, /unknown key #\d+ under the document/);

        const broken = join(dir, "broken.yaml");
        writeFileSync(broken, `${token}: [\n`);
        const brokenText = thrown(() => overlayProblems(broken).join("\n"));
        hidden(token, brokenText);
        assert.match(brokenText, /YAML is not valid/);

        const duplicate = join(dir, "duplicate.yaml");
        writeFileSync(duplicate, `region: ${token}\nregion: 1\n`);
        const duplicateText = thrown(() => overlayProblems(duplicate).join("\n"));
        hidden(token, duplicateText);
        assert.match(duplicateText, /map keys must be unique/);

        const drift = join(dir, "drift");
        mkdirSync(join(drift, "config"), { recursive: true });
        mkdirSync(join(drift, "specs/platform"), { recursive: true });
        cpSync(join(root, "config/base.yaml"), join(drift, "config/base.yaml"));
        cpSync(
          join(root, "specs/platform/2026-12-16-prototype-design.md"),
          join(drift, "specs/platform/2026-12-16-prototype-design.md"),
        );
        const transitions = readFileSync(join(root, "config/transitions.yaml"), "utf8").replace(
          "retry_limit: 2",
          `retry_limit: ${token}`,
        );
        writeFileSync(join(drift, "config/transitions.yaml"), transitions);
        const driftText = thrown(() => transitionDrift(drift).join("\n"));
        hidden(token, driftText);
        assert.match(driftText, /retry_limit: must match the state machine default/);

        const app = join(dir, "trio.config.yaml");
        writeFileSync(app, `extends: trio/defaults\ntrio: 0.1.0\n${token}: 1\n`);
        const appUnknown = trioConfigProblems(app).join("\n");
        hidden(token, appUnknown);
        assert.match(appUnknown, /unknown key #\d+ under the document/);
        writeFileSync(app, `${token}: [\n`);
        const appBroken = trioConfigProblems(app).join("\n");
        hidden(token, appBroken);
        assert.match(appBroken, /YAML is not valid/);
        writeFileSync(app, `region: ${token}\nregion: 1\n`);
        const appDuplicate = trioConfigProblems(app).join("\n");
        hidden(token, appDuplicate);
        assert.match(appDuplicate, /map keys must be unique/);

        const spike = join(dir, "spike");
        stageSpike(spike, `${token}: 1\n${spikeBase}`, "team: payments\n");
        const spikeBaseKey = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeBaseKey);
        assert.match(spikeBaseKey, /unknown key #\d+ under the document/);
        stageSpike(spike, spikeBase, `team: payments\n${token}: 1\n`);
        const spikeOverlay = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeOverlay);
        assert.match(spikeOverlay, /unknown key #\d+ under the document/);
        stageSpike(spike, spikeBase, `team: payments\nagents:\n  engineer:\n    ${token}: 1\n`);
        const spikeAgent = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeAgent);
        assert.match(spikeAgent, /unknown key #\d+ under agents\.engineer/);
        stageSpike(spike, spikeBase, "team: payments\n", `${token}: 1\nroutines: []\n`);
        const spikeRoutines = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeRoutines);
        assert.match(spikeRoutines, /unknown key #\d+ under the document/);
        stageSpike(spike, spikeBase.replace("region: ap-southeast-2", `region: ${token}`), "team: payments\n");
        hidden(token, thrown(() => loadConfig(spike, "payments")));
        stageSpike(spike, `${token}: [\n`, "team: payments\n");
        const spikeBroken = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeBroken);
        assert.match(spikeBroken, /YAML is not valid/);
        stageSpike(spike, `region: ${token}\nregion: 1\n${spikeBase}`, "team: payments\n");
        const spikeDuplicate = thrown(() => loadConfig(spike, "payments"));
        hidden(token, spikeDuplicate);
        assert.match(spikeDuplicate, /map keys must be unique/);
      } finally {
        deleteTempDir(dir);
      }
    }),
    { seed: 20261216, numRuns: 100 },
  );
  } finally {
    rmSync(compiled, { recursive: true, force: true });
  }
});
