import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readLadder } from "./providers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const ladder = readLadder(readFileSync(join(root, "config/base.yaml"), "utf8"), "chief-of-staff");

const checks = [
  { url: "http://127.0.0.1:8080/health", expect: { status: "ok" }, agent: false },
  { url: "http://127.0.0.1:8000/health", expect: { status: "ok" }, agent: false },
  {
    url: "http://127.0.0.1:8091/health",
    expect: { status: "ok", role: "chief-of-staff", provider: "fake", model: ladder.model, environment: "free-box" },
    agent: true,
  },
  {
    url: "http://127.0.0.1:8092/health",
    expect: { status: "ok", role: "engineer", provider: "fake", model: ladder.model, environment: "free-box" },
    agent: true,
  },
  {
    url: "http://127.0.0.1:8093/health",
    expect: { status: "ok", role: "tester", provider: "fake", model: ladder.model, environment: "free-box" },
    agent: true,
  },
];

for (const check of checks) {
  let response;
  try {
    response = await fetch(check.url, { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    console.error(`Fix: ${check.url} did not answer (${detail}).`);
    process.exit(1);
  }
  if (!response.ok) {
    console.error(`Fix: ${check.url} returned ${response.status}.`);
    process.exit(1);
  }
  const body = await response.json();
  if (!check.agent && typeof body === "object" && body !== null && "role" in body) {
    console.error(`Fix: ${check.url} answered as an agent.`);
    process.exit(1);
  }
  for (const [key, value] of Object.entries(check.expect)) {
    if (body[key] !== value) {
      console.error(`Fix: ${check.url} ${key} is ${JSON.stringify(body[key])}, expected ${JSON.stringify(value)}.`);
      process.exit(1);
    }
  }
  console.log(`${check.url} ok`);
}
