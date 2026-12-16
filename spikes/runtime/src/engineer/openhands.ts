import { ENGINEER_BRIEF } from "./brief.js";

export interface OpenHandsLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  prompt: string;
}

/**
 * Headless OpenHands on Bedrock. No Docker. The model rung and the AWS
 * profile come from configuration. The binary is not required to describe
 * the launch.
 */
export function openHandsLaunch(options: {
  model: string;
  profile: string;
  region: string;
  promptFile: string;
  bin?: string;
  taskFile: string;
  team: string;
  lastFailure: string;
}): OpenHandsLaunch {
  const bin = options.bin ?? "openhands";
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
    command: bin,
    args: ["--headless", "--json", "--override-with-envs", "-f", options.promptFile],
    env: {
      LLM_MODEL: `bedrock/converse/${options.model}`,
      AWS_PROFILE: options.profile,
      AWS_REGION: options.region,
      AWS_REGION_NAME: options.region,
      LLM_API_KEY: "unused",
    },
    prompt,
  };
}
