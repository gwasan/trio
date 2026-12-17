import { spawnSync } from "node:child_process";

export const DOCKER_FIX =
  "Fix: Docker is required for the OpenHands engineer (headless). Install Docker and start the daemon.";

export function requireDocker(present: boolean): void {
  if (!present) throw new Error(DOCKER_FIX);
}

export function dockerDaemonRunning(): boolean {
  const result = spawnSync("docker", ["info"], { stdio: "ignore" });
  return result.status === 0;
}
