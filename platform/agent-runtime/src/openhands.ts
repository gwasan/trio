import { ENGINEER_BRIEF } from "./brief.ts";

export interface OpenHandsLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  prompt: string;
  container: string;
}

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * One throwaway container per task. The container is removed when the
 * task ends. The model rung, the AWS profile, and a scoped token come
 * from configuration. Docker is not started by tests.
 */
export function openHandsLaunch(options: {
  model: string;
  profile: string;
  region: string;
  promptFile: string;
  taskFile: string;
  team: string;
  lastFailure: string;
  taskId: string;
  repositoryDir: string;
  token: string;
}): OpenHandsLaunch {
  if (!TEAM_NAME.test(options.team)) throw new Error("Fix: the team name is not allowed.");
  if (!TASK_ID.test(options.taskId)) {
    throw new Error("Fix: the task id must be a plain name so each task gets its own container.");
  }
  const container = `trio-${options.team}-task-${options.taskId}`;
  const failure = options.lastFailure.trim();
  const prompt = [
    ENGINEER_BRIEF,
    `Team: ${options.team}.`,
    `Work item file: ${options.taskFile}.`,
    failure === "" ? "" : `The previous gate failed. The log tail is:\n${failure}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
  return {
    command: "docker",
    args: [
      "run",
      "--rm",
      "--name",
      container,
      "-v",
      `${options.repositoryDir}:/workspace`,
      "-e",
      "LLM_MODEL",
      "-e",
      "AWS_PROFILE",
      "-e",
      "AWS_REGION",
      "-e",
      "AWS_REGION_NAME",
      "-e",
      "LLM_API_KEY",
      "-e",
      "GH_TOKEN",
      "-w",
      "/workspace",
      "ghcr.io/all-hands-ai/openhands:0.39",
      "--headless",
      "--json",
      "--override-with-envs",
      "-f",
      options.promptFile,
    ],
    env: {
      LLM_MODEL: `bedrock/converse/${options.model}`,
      AWS_PROFILE: options.profile,
      AWS_REGION: options.region,
      AWS_REGION_NAME: options.region,
      LLM_API_KEY: "unused",
      GH_TOKEN: options.token,
    },
    prompt,
    container,
  };
}
