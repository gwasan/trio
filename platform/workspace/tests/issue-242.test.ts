import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { start } from "../../portal/src/server.ts";
import { handleChat } from "../src/engine.ts";
import { generateProduct, requestedFilePaths } from "../src/generate.ts";
import { optionCardSchema } from "../src/schema.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const rankedPlan = {
  reply: "Alerts web can ship the page, the route, and runtime tests.",
  options: [
    { id: "1", label: "Full Implementation with Runtime Tests", detail: "Build app/alerts/page.tsx, the alerts route, and runtime tests." },
    { id: "2", label: "Partial Implementation", detail: "Build the page only." },
    { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
  ],
};

function stubProvider(reply: string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete() {
      return reply;
    },
  };
}

function writeFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function alertsPortal(): Promise<{
  base: string;
  headers: Record<string, string>;
  cardId: string;
  dataDir: string;
  close: () => Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "trio-242-http-"));
  const root = join(dir, "app");
  mkdirSync(join(root, "config/teams/team-c"), { recursive: true });
  writeFileSync(
    join(root, "config/portal.yaml"),
    "links:\n  - team: team-c\n    path: /team/team-c\n    password_secret: secret://team-team-c-password\n",
  );
  writeFileSync(
    join(root, "config/teams/team-c/team.yaml"),
    "team: team-c\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: alerts\n    repo: example/alerts\n    defaultBranch: main\n",
  );
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-team-c-password=correct-horse\n", { mode: 0o600 });
  const store = openTeamStore({ team: "team-c", dataDir: dir });
  const ctx = {
    team: "team-c",
    store,
    teams: ["team-c"],
    targetRepos: [{ name: "alerts", repo: "example/alerts", defaultBranch: "main" }],
    provider: stubProvider(JSON.stringify(rankedPlan)),
  };
  await handleChat(ctx, "chief-of-staff", "Build the Next.js Alerts page app/alerts/page.tsx with tests");
  const card = optionCardSchema.parse(
    store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "option-card")
      .at(-1)?.payload,
  );
  store.close();
  const server = start(0, { root, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    base: `http://127.0.0.1:${address.port}`,
    headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
    cardId: card.id,
    dataDir: dir,
    close: async () => {
      server.close();
      await once(server, "close");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function engineerStarts(dataDir: string): number {
  const store = openTeamStore({ team: "team-c", dataDir });
  try {
    return store.listMessages("chief-of-staff").filter((message) => message.text.includes("Engineer is working")).length;
  } finally {
    store.close();
  }
}

test("issue 242: a duplicate /select on an already approved card returns 409 and starts no second build", async () => {
  const portal = await alertsPortal();
  try {
    const body = JSON.stringify({ bot: "chief-of-staff", cardId: portal.cardId, optionIds: ["1"] });
    const first = await fetch(`${portal.base}/team/team-c/select`, { method: "POST", headers: portal.headers, body });
    assert.equal(first.status, 200);
    const starts = engineerStarts(portal.dataDir);
    assert.equal(starts, 1);
    const duplicate = await fetch(`${portal.base}/team/team-c/select`, { method: "POST", headers: portal.headers, body });
    assert.equal(duplicate.status, 409);
    const payload = (await duplicate.json()) as { error?: string };
    assert.match(payload.error ?? "", /already approved/);
    assert.equal(engineerStarts(portal.dataDir), 1);
  } finally {
    await portal.close();
  }
});

test("issue 242: /select while the team has an active build returns 409 and starts no second build", async () => {
  const portal = await alertsPortal();
  try {
    const store = openTeamStore({ team: "team-c", dataDir: portal.dataDir });
    store.upsertTask({ id: "task-active", title: "Active alerts build", status: "building" });
    store.close();
    const selected = await fetch(`${portal.base}/team/team-c/select`, {
      method: "POST",
      headers: portal.headers,
      body: JSON.stringify({ bot: "chief-of-staff", cardId: portal.cardId, optionIds: ["1"] }),
    });
    assert.equal(selected.status, 409);
    const payload = (await selected.json()) as { error?: string };
    assert.match(payload.error ?? "", /active build/);
    assert.equal(engineerStarts(portal.dataDir), 0);
    const after = openTeamStore({ team: "team-c", dataDir: portal.dataDir });
    try {
      assert.equal(after.listTasks().filter((task) => task.status === "building").length, 1);
      assert.equal(after.listApprovals().some((approval) => approval.cardId === portal.cardId), false);
    } finally {
      after.close();
    }
  } finally {
    await portal.close();
  }
});

test("issue 242: concurrent /select calls on one plan card start only one build", async () => {
  const portal = await alertsPortal();
  try {
    const body = JSON.stringify({ bot: "chief-of-staff", cardId: portal.cardId, optionIds: ["1"] });
    const responses = await Promise.all([
      fetch(`${portal.base}/team/team-c/select`, { method: "POST", headers: portal.headers, body }),
      fetch(`${portal.base}/team/team-c/select`, { method: "POST", headers: portal.headers, body }),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(engineerStarts(portal.dataDir), 1);
  } finally {
    await portal.close();
  }
});

function nextCheckout(prefix: string): string {
  const checkout = mkdtempSync(join(tmpdir(), prefix));
  writeFile(checkout, "package.json", JSON.stringify({ name: "alerts-web", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFile(
    checkout,
    "Dockerfile",
    "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1\nCMD [\"npm\", \"start\"]\n",
  );
  writeFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
  writeFile(
    checkout,
    "tests/home.test.js",
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\n\ntest("home", () => {\n  assert.equal(1, 1);\n});\n',
  );
  return checkout;
}

function delimited(files: readonly { path: string; content: string }[]): string {
  return [
    "SUMMARY: Add alerts.",
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => ["<<<FILE: " + file.path + ">>>", file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

const alertsRoute = {
  path: "app/api/v1/alerts/route.ts",
  content: 'export async function GET() {\n  return Response.json({ alerts: [] });\n}\n',
};

const alertsTest = {
  path: "tests/alerts.test.js",
  content:
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\n\ntest("alerts route returns alerts", async () => {\n  const { GET } = await import("../lib/alerts.js");\n  assert.equal(typeof GET, "function");\n});\n',
};

test("issue 242: an attempt that changes product source without adding or updating a test fails with a Fix hint", async () => {
  const checkout = nextCheckout("trio-242-notest-");
  try {
    const prompts: string[] = [];
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        prompts.push(request.message);
        return delimited([alertsRoute]);
      },
    };
    const result = await generateProduct({
      checkout,
      team: "team-c",
      title: "Add the alerts API route",
      stack: "nextjs",
      provider,
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /Fix: product source changed without adding or updating an automated test/);
    assert.equal(prompts.length, 5);
    assert.match(prompts[1] ?? "", /product source changed without adding or updating an automated test/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 242: an attempt missing an explicitly requested file path fails with a Fix hint", async () => {
  const checkout = nextCheckout("trio-242-missing-");
  try {
    const provider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete() {
        return delimited([alertsRoute, alertsTest]);
      },
    };
    const result = await generateProduct({
      checkout,
      team: "team-c",
      title: "Build the Next.js Alerts page (/alerts, app/alerts/page.tsx) and the Next.js App Router API route (app/api/v1/alerts/route.ts)",
      stack: "nextjs",
      provider,
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /Fix: requested file app\/alerts\/page\.tsx is missing/);
    assert.doesNotMatch(result.detail, /Fix: requested file app\/api\/v1\/alerts\/route\.ts is missing/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("issue 242: requested file paths are read from the brief", () => {
  assert.deepEqual(
    requestedFilePaths("Build `app/alerts/page.tsx`, app/api/v1/alerts/route.ts, and src/alerts/alerts.service.ts."),
    ["app/alerts/page.tsx", "app/api/v1/alerts/route.ts", "src/alerts/alerts.service.ts"],
  );
  assert.deepEqual(requestedFilePaths("Open /alerts and keep /lookup working."), []);
});

