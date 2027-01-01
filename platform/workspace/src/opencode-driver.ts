import { classifyGateFailure, failureSignature, premiseReport, repeatedApproach, type GateFailureClass } from "./premise.ts";
import { COST_CAP_MESSAGE, costCapReached, setCostPhase } from "./cost-control.ts";
import { loopHealthTeamDir, recordLoopHealthAttempt } from "./loop-health.ts";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";

import { parse } from "yaml";

import type { BuilderDriver, BuilderRunInput, BuilderRunResult } from "./builder-driver.ts";
import { paidAttemptLaunchFromEnvironment } from "./model-policy.ts";
import { toolLoopDriver } from "./tool-loop-driver.ts";

export const OPENCODE_ATTEMPT_TIMEOUT_MS = 600_000;
export const OPENCODE_OUTPUT_CAP = 32_000;
const MAX_GATE_ATTEMPTS = 3;
export const OPENCODE_EXIT_GRACE_MS = 250;

export type BuilderDriverName = "tool-loop" | "opencode";

export function opencodeBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = (env.TRIO_OPENCODE_BIN ?? "").trim();
  if (named !== "") return existsSync(named) ? named : undefined;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "opencode");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function configDriver(roots: readonly (string | undefined)[]): string {
  for (const root of roots) {
    if (root === undefined || root === "") continue;
    const file = join(root, "trio.config.yaml");
    if (!existsSync(file)) continue;
    try {
      const document = parse(readFileSync(file, "utf8")) as { driver?: unknown } | null;
      if (document !== null && typeof document.driver === "string" && document.driver.trim() !== "") return document.driver.trim();
    } catch {
      continue;
    }
  }
  return "";
}

export function resolveBuilderDriver(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly roots?: readonly (string | undefined)[];
    readonly installed?: boolean;
  } = {},
): BuilderDriverName {
  const env = options.env ?? process.env;
  const named = (env.TRIO_BUILDER_DRIVER ?? "").trim() || configDriver(options.roots ?? []);
  if (named !== "" && named !== "tool-loop" && named !== "opencode") {
    throw new Error(`Fix: unknown builder driver ${named}. Use opencode or tool-loop.`);
  }
  const installed = options.installed ?? opencodeBinary(env) !== undefined;
  if (named === "tool-loop") return "tool-loop";
  if (named === "opencode") return "opencode";
  return installed ? "opencode" : "tool-loop";
}

function bareOpencodeModel(id: string): string {
  return id.replace(/^amazon-bedrock\//, "").replace(/^trio-openai\//, "");
}

export function opencodeModel(env: NodeJS.ProcessEnv = process.env): string {
  const launch = paidAttemptLaunchFromEnvironment(env);
  const selected = launch !== undefined && launch.allowed ? launch.model : "";
  const override = (env.TRIO_OPENCODE_MODEL ?? "").trim();
  if (override !== "") {
    if (selected !== "" && bareOpencodeModel(override) !== selected) {
      throw new Error("Fix: TRIO_OPENCODE_MODEL must be the policy-selected model " + selected + ".");
    }
    return override;
  }
  const model = selected !== "" ? selected : ((env.TRIO_MODEL ?? "").split(",")[0]?.trim() ?? "");
  const provider = (env.TRIO_PROVIDER ?? "").trim();
  if (provider === "openai-compatible" || provider === "litellm" || provider === "portkey") {
    return model.includes("/") ? model : `trio-openai/${model}`;
  }
  return model.includes("/") && model.startsWith("amazon-bedrock/") ? model : `amazon-bedrock/${model}`;
}

export function opencodeConfig(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const provider = (env.TRIO_PROVIDER ?? "").trim();
  const model = opencodeModel(env);
  const config: Record<string, unknown> = {
    model,
    autoupdate: false,
    share: "disabled",
    permission: {
      edit: "allow",
      bash: "allow",
      webfetch: "deny",
      external_directory: "deny",
    },
  };
  if (provider === "openai-compatible" || provider === "litellm" || provider === "portkey") {
    const base = (env.TRIO_BASE_URL ?? "").replace(/\/+$/, "");
    config.provider = {
      "trio-openai": {
        npm: "@ai-sdk/openai-compatible",
        name: "Trio OpenAI-compatible gateway",
        options: {
          baseURL: base.endsWith("/v1") || base.endsWith("/chat/completions") ? base.replace(/\/chat\/completions$/, "") : `${base}/v1`,
          apiKey: "{env:TRIO_API_KEY}",
        },
        models: { [model.split("/").slice(1).join("/") || model]: { name: model } },
      },
    };
    return config;
  }
  const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "";
  const profile = env.AWS_PROFILE ?? "";
  const bedrockModel = model.replace(/^amazon-bedrock\//, "");
  config.provider = {
    "amazon-bedrock": {
      models: {
        [bedrockModel]: { name: bedrockModel, status: "active" },
      },
      options: {
        ...(region === "" ? {} : { region }),
        ...(profile === "" ? {} : { profile }),
      },
    },
  };
  return config;
}

function protectedProcessIds(): Set<number> {
  const ids = new Set<number>([process.pid, process.ppid]);
  let current = process.pid;
  for (let depth = 0; depth < 64; depth += 1) {
    let parent = 0;
    try {
      const stat = readFileSync(`/proc/${current}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      parent = Number(fields[1]);
    } catch {
      break;
    }
    if (!Number.isInteger(parent) || parent <= 0 || ids.has(parent)) break;
    ids.add(parent);
    current = parent;
  }
  return ids;
}

export function terminateWorktreeProcesses(worktree: string): number[] {
  if (process.platform !== "linux") return [];
  let root: string;
  try {
    root = realpathSync(worktree);
  } catch {
    return [];
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const protectedIds = protectedProcessIds();
  const killed: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (protectedIds.has(pid)) continue;
    let cwd: string;
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      continue;
    }
    if (cwd.endsWith(" (deleted)")) cwd = cwd.slice(0, -" (deleted)".length);
    if (cwd !== root && !cwd.startsWith(`${root}/`)) continue;
    try {
      process.kill(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      continue;
    }
  }
  return killed;
}

const AWS_METADATA_TIMEOUT_MS = 2000;

type AwsRoleCredentials = {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
};

function filled(value: string | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

export function opencodeUsesBedrock(env: NodeJS.ProcessEnv): boolean {
  const provider = (env.TRIO_PROVIDER ?? "").trim();
  return provider !== "openai-compatible" && provider !== "litellm" && provider !== "portkey";
}

export function opencodeNeedsRoleCredentials(env: NodeJS.ProcessEnv): boolean {
  if (!opencodeUsesBedrock(env)) return false;
  if (filled(env.AWS_BEARER_TOKEN_BEDROCK)) return false;
  if (filled(env.AWS_ACCESS_KEY_ID) && filled(env.AWS_SECRET_ACCESS_KEY)) return false;
  if (filled(env.AWS_PROFILE)) return false;
  return true;
}

function roleCredentialsFromBody(body: unknown): AwsRoleCredentials | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as { Code?: unknown; AccessKeyId?: unknown; SecretAccessKey?: unknown; Token?: unknown };
  if (record.Code !== undefined && record.Code !== "Success") return undefined;
  if (typeof record.AccessKeyId !== "string" || record.AccessKeyId === "") return undefined;
  if (typeof record.SecretAccessKey !== "string" || record.SecretAccessKey === "") return undefined;
  const sessionToken = typeof record.Token === "string" ? record.Token : "";
  return { accessKeyId: record.AccessKeyId, secretAccessKey: record.SecretAccessKey, sessionToken };
}

async function credentialsFromContainerEndpoint(env: NodeJS.ProcessEnv): Promise<AwsRoleCredentials | undefined> {
  const full = (env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? "").trim();
  const relative = (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ?? "").trim();
  if (full === "" && relative === "") return undefined;
  const base = (env.TRIO_AWS_CONTAINER_CREDENTIALS_BASE_URL ?? "http://169.254.170.2").replace(/\/+$/, "");
  const url = full !== "" ? full : `${base}${relative.startsWith("/") ? relative : `/${relative}`}`;
  const headers: Record<string, string> = {};
  const authorization = (env.AWS_CONTAINER_AUTHORIZATION_TOKEN ?? "").trim();
  const authorizationFile = (env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ?? "").trim();
  if (authorization !== "") headers.authorization = authorization;
  else if (authorizationFile !== "" && existsSync(authorizationFile)) headers.authorization = readFileSync(authorizationFile, "utf8").trim();
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(AWS_METADATA_TIMEOUT_MS) });
    if (!response.ok) return undefined;
    return roleCredentialsFromBody(await response.json());
  } catch {
    return undefined;
  }
}

async function credentialsFromInstanceMetadata(env: NodeJS.ProcessEnv): Promise<AwsRoleCredentials | undefined> {
  const base = (env.TRIO_AWS_IMDS_BASE_URL ?? "http://169.254.169.254").replace(/\/+$/, "");
  try {
    const tokenResponse = await fetch(`${base}/latest/api/token`, {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(AWS_METADATA_TIMEOUT_MS),
    });
    if (!tokenResponse.ok) return undefined;
    const token = (await tokenResponse.text()).trim();
    if (token === "") return undefined;
    const roleResponse = await fetch(`${base}/latest/meta-data/iam/security-credentials/`, {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(AWS_METADATA_TIMEOUT_MS),
    });
    if (!roleResponse.ok) return undefined;
    const roleName = (await roleResponse.text()).split("\n")[0]?.trim() ?? "";
    if (!/^[A-Za-z0-9+=,.@_-]{1,128}$/.test(roleName)) return undefined;
    const credentialsResponse = await fetch(`${base}/latest/meta-data/iam/security-credentials/${roleName}`, {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(AWS_METADATA_TIMEOUT_MS),
    });
    if (!credentialsResponse.ok) return undefined;
    return roleCredentialsFromBody(await credentialsResponse.json());
  } catch {
    return undefined;
  }
}

export async function opencodeChildEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.PORT;
  childEnv.TURBO_CONCURRENCY = childEnv.TURBO_CONCURRENCY || "2";
  childEnv.VITEST_MAX_WORKERS = childEnv.VITEST_MAX_WORKERS || "2";
  childEnv.VITEST_MIN_WORKERS = childEnv.VITEST_MIN_WORKERS || "1";
  const nodeOptions = childEnv.NODE_OPTIONS ?? "";
  if (!nodeOptions.includes("max-old-space-size")) {
    childEnv.NODE_OPTIONS = (nodeOptions + " --max-old-space-size=1536").trim();
  }
  if (!opencodeNeedsRoleCredentials(childEnv)) return childEnv;
  const credentials = (await credentialsFromContainerEndpoint(childEnv)) ?? (await credentialsFromInstanceMetadata(childEnv));
  if (credentials === undefined) return childEnv;
  return {
    ...childEnv,
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    ...(credentials.sessionToken === "" ? {} : { AWS_SESSION_TOKEN: credentials.sessionToken }),
  };
}

export type OpencodeRunResult = {
  readonly ok: boolean;
  readonly output: string;
  readonly timedOut: boolean;
  readonly capReached?: boolean;
};


export function trioInLoopGatePlugin(): string {
  return [
    "import { spawnSync } from 'node:child_process';",
    "import { appendFileSync, existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "export const TrioInLoopGate = async ({ directory }) => {",
    "  let idleRuns = 0;",
    "  let busySinceIdle = true;",
    "  const compact = (text, ok) => {",
    "    const lines = String(text || '').split(/\\r?\\n/);",
    "    const start = lines.findIndex((line) => line.trim() === 'trio-product-gate: summary');",
    "    if (start >= 0) return lines.slice(start, start + 16).join('\\n');",
    "    return ok ? 'trio-product-gate: summary\\npass' : 'trio-product-gate: summary\\nfail';",
    "  };",
    "  const runOnce = () => {",
    "    const script = join(directory, 'scripts', 'trio-product-gate.mjs');",
    "    if (!existsSync(script)) return;",
    "    const env = { ...process.env };",
    "    delete env.TRIO_EVALUATOR;",
    "    delete env.NODE_TEST_CONTEXT;",
    "    const ran = spawnSync(process.execPath, [script], { cwd: directory, encoding: 'utf8', timeout: 180000, env, maxBuffer: 8 * 1024 * 1024 });",
    "    const text = String(ran.stdout || '') + String(ran.stderr || '');",
    "    const summary = compact(text, ran.status === 0);",
    "    const gitDir = spawnSync('git', ['-C', directory, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' });",
    "    if (gitDir.status === 0) {",
    "      try { appendFileSync(join(gitDir.stdout.trim(), 'trio-in-loop-gate.jsonl'), JSON.stringify({ ok: ran.status === 0, summary }) + '\\n'); } catch {}",
    "    }",
    "  };",
    "  return {",
    "    event: async ({ event }) => {",
    "      const idle = event?.type === 'session.idle' || (event?.type === 'session.status' && event?.properties?.status?.type === 'idle');",
    "      const busy = event?.type === 'session.status' && event?.properties?.status?.type === 'busy';",
    "      if (busy) { busySinceIdle = true; return; }",
    "      if (!idle || !busySinceIdle) return;",
    "      busySinceIdle = false;",
    "      idleRuns += 1;",
    "      runOnce();",
    "    },",
    "  };",
    "};",
    "",
  ].join("\n");
}

export async function runOpencode(input: {
  readonly binary: string;
  readonly worktree: string;
  readonly prompt: string;
  readonly continuation: boolean;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<OpencodeRunResult> {
  const env = await opencodeChildEnv(input.env ?? process.env);
  const timeoutMs = input.timeoutMs ?? OPENCODE_ATTEMPT_TIMEOUT_MS;
  const configDir = mkdtempSync(join(tmpdir(), "trio-opencode-"));
  const configPath = join(configDir, "opencode.json");
  const config = opencodeConfig(input.env ?? process.env);
  const pluginPath = join(configDir, "trio-in-loop-gate.mjs");
  writeFileSync(pluginPath, trioInLoopGatePlugin());
  config.plugin = [pluginPath];
  writeFileSync(configPath, JSON.stringify(config));
  const args = ["run", "--auto", "--dir", input.worktree, "--model", opencodeModel(env)];
  if (input.continuation) args.push("--continue");
  args.push(input.prompt);
  return new Promise((resolvePromise) => {
    const child = spawn(input.binary, args, {
      cwd: input.worktree,
      env: {
        ...env,
        OPENCODE_CONFIG: configPath,
        OPENCODE_CONFIG_DIR: configDir,
        XDG_CONFIG_HOME: join(configDir, "xdg"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer | string): void => {
      if (output.length >= OPENCODE_OUTPUT_CAP) return;
      output = (output + String(chunk)).slice(0, OPENCODE_OUTPUT_CAP);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let timedOut = false;
    const stop = (): void => {
      if (child.pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
    };
    let capReached = false;
    const capTimer = setInterval(() => {
      if (!capReached && costCapReached()) {
        capReached = true;
        setCostPhase("evaluating", input.worktree);
        stop();
      }
    }, 200);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    let settled = false;
    const finish = (ok: boolean, extra: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(capTimer);
      stop();
      terminateWorktreeProcesses(input.worktree);
      rmSync(configDir, { recursive: true, force: true });
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({ ...(capReached ? { capReached: true } : {}), ok, output: `${output}${extra}`.trim(), timedOut });
    };
    const settleAfterExit = (code: number | null): void => {
      setTimeout(() => finish(code === 0 && !timedOut, timedOut ? `\nFix: OpenCode was killed after ${Math.round(timeoutMs / 1000)} seconds.` : ""), OPENCODE_EXIT_GRACE_MS);
    };
    child.on("error", (error) => finish(false, `\nFix: OpenCode could not start. ${error.message}`));
    child.on("exit", (code) => settleAfterExit(code));
    child.on("close", (code) => settleAfterExit(code));
  });
}

export function createOpencodeDriver(
  runner: typeof runOpencode = runOpencode,
  binary: () => string | undefined = () => opencodeBinary(),
): BuilderDriver {
  return {
    id: "opencode",
    async run(input: BuilderRunInput): Promise<BuilderRunResult> {
      const executable = binary();
      if (executable === undefined) {
        return {
          ok: false,
          attempts: 0,
          notes: ["Builder driver: opencode"],
          lastFailure: "Fix: the opencode builder driver is selected, but the opencode command is not installed.",
          toolTurns: 0,
        };
      }
      const maxGateAttempts = input.maxGateAttempts ?? MAX_GATE_ATTEMPTS;
      const notes: string[] = ["Builder driver: opencode"];
      let lastFailure = "Fix: the builder did not run.";
      let started = false;
      let previousClass: { failureClass: GateFailureClass; signature: string } | undefined;
      let lastFeedback = false;
      let feedbackCount = 0;
      for (let attempt = 1; attempt <= maxGateAttempts; attempt += 1) {
        if (costCapReached()) {
          if (started) return { ok: false, attempts: attempt - 1, notes, lastFailure: COST_CAP_MESSAGE + "\n" + lastFailure, toolTurns: attempt - 1 };
          const gate = await input.evaluateGates(attempt);
          const healthDir = loopHealthTeamDir(input.worktree, process.env.TRIO_TEAM_DIR);
          if (healthDir !== undefined) {
            recordLoopHealthAttempt({
              teamDir: healthDir,
              attempt,
              gateOk: false,
              aborted: true,
              output: gate.ok ? COST_CAP_MESSAGE : COST_CAP_MESSAGE + "\n" + gate.output,
            });
          }
          return { ok: gate.ok, attempts: 0, notes, lastFailure: gate.ok ? "" : COST_CAP_MESSAGE + "\n" + gate.output, toolTurns: 0 };
        }
        setCostPhase("builder", input.worktree);
        const prompt =
          !started
            ? `${input.system}\n\n${input.brief}`
            : lastFeedback
              ? lastFailure
              : `The deterministic gates failed. Read the raw failure output below, inspect the relevant files, and fix the cause.\n\n${lastFailure}`;
        const result = await runner({
          binary: executable,
          worktree: input.worktree,
          prompt,
          continuation: started,
        });
        setCostPhase("evaluating", input.worktree);
        started = true;
        if (result.capReached) notes.push(COST_CAP_MESSAGE);
        else if (!result.ok) notes.push(`OpenCode attempt ${attempt}/${maxGateAttempts} exited with an error: ${result.output.slice(-1500)}`);
        const gate = await input.evaluateGates(attempt);
        const healthDir = loopHealthTeamDir(input.worktree, process.env.TRIO_TEAM_DIR);
        if (healthDir !== undefined) recordLoopHealthAttempt({ teamDir: healthDir, attempt, gateOk: gate.ok, aborted: result.capReached === true || result.timedOut === true, output: result.output });
        if (gate.ok) {
          notes.push(`Attempt ${attempt}/${maxGateAttempts} succeeded.`);
          return { ok: true, attempts: attempt, notes, lastFailure: "", toolTurns: attempt };
        }
        lastFailure = gate.output;
        lastFeedback = gate.feedback === true;
        notes.push(lastFeedback ? `Attempt ${attempt}/${maxGateAttempts} was refused before delivery: ${gate.output.slice(0, 2500)}` : `Attempt ${attempt}/${maxGateAttempts} failed: ${gate.output.slice(0, 2500)}`);
        if (gate.stop === true) {
          return { ok: false, attempts: attempt, notes, lastFailure, toolTurns: attempt };
        }
        if (lastFeedback) {
          feedbackCount += 1;
          if (feedbackCount > 3) return { ok: false, attempts: attempt, notes, lastFailure, toolTurns: attempt };
          attempt -= 1;
          continue;
        }
        const failureClass = classifyGateFailure(gate.output);
        const current = { failureClass, signature: failureSignature(gate.output) };
        if (repeatedApproach(previousClass, current)) {
          const report = premiseReport(failureClass, gate.output);
          notes.push(report);
          return { ok: false, attempts: attempt, notes, lastFailure: report + "\n" + lastFailure, toolTurns: attempt };
        }
        previousClass = current;
      }
      return { ok: false, attempts: maxGateAttempts, notes, lastFailure, toolTurns: maxGateAttempts };
    },
  };
}

export const opencodeDriver: BuilderDriver = createOpencodeDriver();

export function selectBuilderDriver(name: string): BuilderDriver {
  if (name === "tool-loop") return toolLoopDriver;
  if (name === "opencode") return opencodeDriver;
  throw new Error(`Fix: unknown builder driver ${name}. Use opencode or tool-loop.`);
}

export function opencodeVersion(binary: string): string {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 20_000 });
  return `${result.stdout ?? ""}`.trim();
}
