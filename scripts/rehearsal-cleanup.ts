import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LIMIT = 85;

export function parseUsePercent(output: string): number {
  const lines = output.trim().split("\n");
  const row = lines.at(-1) ?? "";
  const match = /(\d+)%/.exec(row);
  if (match === null) throw new Error("Fix: could not read disk use from df output.");
  return Number(match[1]);
}

function dfOutput(args: readonly string[]): string {
  const bin = process.env.TRIO_DF ?? "df";
  const ran = spawnSync(bin, [...args], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error("Fix: " + bin + " " + args.join(" ") + " failed.\n" + String(ran.stdout ?? "") + String(ran.stderr ?? ""));
  return String(ran.stdout ?? "");
}

export function rootCapacityProblems(): string[] {
  const inodes = parseUsePercent(dfOutput(["-i", "/"]));
  const disk = parseUsePercent(dfOutput(["/"]));
  const problems: string[] = [];
  if (inodes > LIMIT) problems.push("Fix: root inode use is " + String(inodes) + "%, above 85%. Refusing to start the build.");
  if (disk > LIMIT) problems.push("Fix: root disk use is " + String(disk) + "%, above 85%. Refusing to start the build.");
  return problems;
}

export function refuseIfRootFull(): void {
  const problems = rootCapacityProblems();
  if (problems.length === 0) return;
  console.error(problems.join("\n"));
  process.exit(1);
}

type CleanupState = {
  containers: string[];
  replacedImages: string[];
  docker: string;
};

const state: CleanupState = { containers: [], replacedImages: [], docker: process.env.TRIO_DOCKER ?? "docker" };
let installed = false;

function runDocker(args: readonly string[]): void {
  spawnSync(state.docker, [...args], { encoding: "utf8" });
}

export function cleanupRehearsalResources(): void {
  for (const container of state.containers.splice(0)) runDocker(["rm", "-f", container]);
  for (const image of state.replacedImages.splice(0)) runDocker(["rmi", "-f", image]);
}

export function installRehearsalExitCleanup(dockerBin?: string): void {
  if (dockerBin !== undefined && dockerBin !== "") state.docker = dockerBin;
  if (installed) return;
  installed = true;
  process.on("exit", () => {
    cleanupRehearsalResources();
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      cleanupRehearsalResources();
      process.exit(1);
    });
  }
}

export function trackThrowawayContainer(name: string): void {
  if (!state.containers.includes(name)) state.containers.push(name);
}

export function rememberReplacedImages(previous: readonly string[], current: string, keep: readonly string[] = []): void {
  for (const image of previous) {
    if (image === current) continue;
    if (keep.includes(image)) continue;
    if (!state.replacedImages.includes(image)) state.replacedImages.push(image);
  }
}

export function listRehearsalImages(dockerBin: string): string[] {
  const ran = spawnSync(dockerBin, ["images", "--format", "{{.Repository}}:{{.Tag}}"], { encoding: "utf8" });
  if (ran.status !== 0) return [];
  return String(ran.stdout ?? "").split("\n").map((line) => line.trim()).filter((line) => line.startsWith("trio-release-rehearsal:"));
}

export function keptRehearsalImages(): string[] {
  const named = String(process.env.TRIO_KEEP_REHEARSAL_IMAGES ?? "trio-release-rehearsal:94d8c5599f713184").split(",").map((item) => item.trim()).filter((item) => item !== "");
  return named;
}

export function currentImageStatePath(scratch: string): string {
  return join(scratch, "trio-rehearsal-current-image.txt");
}

export function readCurrentImage(scratch: string): string {
  const path = currentImageStatePath(scratch);
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").trim();
}

export function writeCurrentImage(scratch: string, image: string): void {
  mkdirSync(scratch, { recursive: true });
  writeFileSync(currentImageStatePath(scratch), image + "\n");
}
