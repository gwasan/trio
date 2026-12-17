import { openHandsLaunch, specFileReady, type OpenHandsLaunch } from "@trio/runtime";

import { ChiefRuntime } from "./chief/runtime.js";
import { loadConfig, type RuntimeConfig } from "./config.js";
import { SqliteTeamMemory } from "./memory.js";
import { createBedrockClient, isBedrockCredentialsError } from "./model/aws-client.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "./model/fake-client.js";
import type { BedrockConverseClient } from "./model/types.js";
import { createHash, envValue, fileURLToPath, path, rmSync, runProcess } from "./scheduler.js";

export function runtimeConfigDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const compiled = path.basename(here) === "src" && path.basename(path.dirname(here)) === "dist";
  return path.join(here, compiled ? "../../config" : "../config");
}

export type EngineerSpawn = (launch: OpenHandsLaunch) => { code: number } | Promise<{ code: number }>;

export type WorkRun = {
  ok: boolean;
  specPath?: string;
  state?: string;
  spentUsd: number;
  error?: string;
};

function defaultSpawn(launch: OpenHandsLaunch): Promise<{ code: number }> {
  return runProcess(launch.command, launch.args, launch.env);
}

/** Fake when mode is fake. The AWS client when mode is aws. An injected client is used as given. */
export function bedrockForRun(options: {
  mode: "fake" | "aws";
  region: string;
  profile?: string;
  injected?: BedrockConverseClient;
}): BedrockConverseClient {
  if (options.injected) return options.injected;
  return createBedrockClient(
    { mode: options.mode, region: options.region, profile: options.profile },
    new ScriptedBedrockClient(chiefDraftResponse),
  );
}

/**
 * One work item on the configured ladder. Model calls go through the adapter
 * registry and the spend meter. The engineer is OpenHands headless in Docker.
 */
export async function runLocalWorkItem(options: {
  team: string;
  request: string;
  workRoot: string;
  configDir?: string;
  dockerPresent: boolean;
  spendCapUsd?: number;
  bedrock?: BedrockConverseClient;
  spawnEngineer?: EngineerSpawn;
}): Promise<WorkRun> {
  const loaded = loadConfig(options.configDir ?? runtimeConfigDir(), options.team);
  const config: RuntimeConfig =
    options.spendCapUsd === undefined ? loaded : { ...loaded, spendCapUsd: options.spendCapUsd };
  const profile = envValue("AWS_PROFILE") ?? config.bedrockProfile;
  const bedrock = bedrockForRun({
    mode: config.bedrockMode,
    region: config.region,
    profile,
    injected: options.bedrock,
  });
  const memory = new SqliteTeamMemory(path.join(options.workRoot, "memory.sqlite"));
  const runtime = new ChiefRuntime({
    config,
    memory,
    bedrock,
    workRoot: options.workRoot,
    throughRegistry: true,
    engineerCardUrl: "http://127.0.0.1:9",
    testerCardUrl: "http://127.0.0.1:9",
    runGate: async () => ({ ok: true, log: "", defer: true }),
    sleep: async () => undefined,
    schedule: () => ({ cancel() {} }),
  });
  try {
    const digest = createHash("sha256").update(options.request).digest("hex").slice(0, 12);
    const result = await runtime.accept({
      id: `run:${options.team}:${digest}`,
      kind: "chat",
      team: options.team,
      text: options.request,
    });
    const item = runtime.currentItem();
    const ready = item !== undefined && specFileReady(options.workRoot, item.team, item.identifier);
    const specPath = item === undefined ? undefined : path.join(options.workRoot, "specs", item.team, `${item.identifier}.md`);
    if (!ready || result.accepted !== true || result.stalled === true || item === undefined || specPath === undefined) {
      if (specPath !== undefined && !ready) rmSync(specPath, { force: true });
      return {
        ok: false,
        ...(result.state === undefined ? {} : { state: result.state }),
        spentUsd: runtime.spentUsd(),
        error: result.error ?? "Fix: the model replied without writing the spec file.",
      };
    }
    if (item.state === "WaitingOwnerYes") {
      return { ok: true, specPath, state: item.state, spentUsd: runtime.spentUsd() };
    }
    const launch = openHandsLaunch({
      model: runtime.modelId("engineer"),
      profile: profile ?? "default",
      region: config.region,
      promptFile: path.join(options.workRoot, "specs", options.team, `${item.identifier}.prompt.txt`),
      taskFile: specPath,
      team: options.team,
      lastFailure: "",
      taskId: item.identifier,
      repositoryDir: options.workRoot,
      token: envValue("GH_TOKEN") ?? envValue("GITHUB_TOKEN") ?? "",
    });
    if (launch.command !== "docker" || !launch.args.includes("--headless")) {
      return {
        ok: false,
        specPath,
        state: item.state,
        spentUsd: runtime.spentUsd(),
        error: "Fix: the engineer must run OpenHands headless in Docker.",
      };
    }
    const ran = await (options.spawnEngineer ?? defaultSpawn)(launch);
    if (ran.code !== 0) {
      return {
        ok: false,
        specPath,
        state: item.state,
        spentUsd: runtime.spentUsd(),
        error: "Fix: the OpenHands engineer container failed. Start Docker and run the command again.",
      };
    }
    return { ok: true, specPath, state: item.state, spentUsd: runtime.spentUsd() };
  } catch (error) {
    if (isBedrockCredentialsError(error)) {
      const message = error instanceof Error ? error.message : "";
      return { ok: false, spentUsd: runtime.spentUsd(), error: message };
    }
    throw error;
  } finally {
    runtime.stop();
    memory.close();
  }
}
