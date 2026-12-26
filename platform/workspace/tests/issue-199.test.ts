import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const CHARTER =
  "Workspace Charter: the Next.js frontend lives in gwasan/trio-demo-truecontact-web and the NestJS backend lives in gwasan/trio-demo-truecontact-api.";
const BACKEND_REQUEST = "Add GET /api/v1/lookup to the NestJS backend API for official contact search.";

const dualRepos = [
  {
    name: "web",
    repo: "gwasan/trio-demo-truecontact-web",
    defaultBranch: "main",
    role: "frontend" as const,
    stack: "nextjs",
    path: "products/web",
  },
  {
    name: "api",
    repo: "gwasan/trio-demo-truecontact-api",
    defaultBranch: "main",
    role: "backend" as const,
    stack: "nestjs",
    path: "products/api",
  },
];

function stubProvider(): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete() {
      return JSON.stringify({
        reply: "I drafted a grounded backend plan.",
        options: [
          { id: "approve-build", label: "Approve and build", detail: "Recommended. Build the NestJS lookup endpoint." },
          { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting." },
          { id: "hold", label: "Hold for now", detail: "Save the plan." },
        ],
      });
    },
  };
}

function lastCard(store: ReturnType<typeof openTeamStore>) {
  return optionCardSchema.parse(
    store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "option-card")
      .at(-1)?.payload,
  );
}

function writeDualWorkspace(root: string): void {
  writeFileSync(
    join(root, "trio.config.yaml"),
    `products:
  - name: web
    repo: gwasan/trio-demo-truecontact-web
    defaultBranch: main
    role: frontend
    stack: nextjs
    path: products/web
  - name: api
    repo: gwasan/trio-demo-truecontact-api
    defaultBranch: main
    role: backend
    stack: nestjs
    path: products/api
`,
  );
  mkdirSync(join(root, "products/web/app"), { recursive: true });
  mkdirSync(join(root, "products/api/src"), { recursive: true });
  writeFileSync(join(root, "products/web/package.json"), `${JSON.stringify({ name: "web" })}\n`);
  writeFileSync(join(root, "products/web/app/page.tsx"), "export default function Page() { return null; }\n");
  writeFileSync(join(root, "products/api/package.json"), `${JSON.stringify({ name: "api" })}\n`);
  writeFileSync(
    join(root, "products/api/src/lookup.controller.ts"),
    "export class LookupController { search() { return []; } }\n",
  );
}

function seedCharter(dataDir: string): void {
  const memory = openWorkspaceMemory({ dataDir });
  try {
    memory.writeFact({
      nodeKey: "charter:architecture",
      type: "ProductCharter",
      title: "Repository roles",
      content: CHARTER,
      team: "lookup",
      sourceRef: "charter:architecture",
    });
  } finally {
    memory.close();
  }
}

test("a NestJS backend request persists the API repo through plan drafting and Option 1 delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-199-target-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-199-target-data-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    writeDualWorkspace(root);
    seedCharter(dataDir);
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      configRoot: root,
      dataDir,
      targetRoot: join(root, "products/web"),
      targetRepos: dualRepos,
      provider: stubProvider(),
    };
    await handleChat(ctx, "chief-of-staff", BACKEND_REQUEST);
    const planMessage = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(planMessage !== undefined);
    const plan = planMessage.blocks.find((block) => block.kind === "plan")?.payload as
      | { targetProductId?: string; targetRepo?: string; engineeringBrief?: string }
      | undefined;
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    assert.equal(plan?.targetProductId ?? card.context?.targetProductId, "api");
    assert.equal(plan?.targetRepo ?? card.context?.targetRepo, "gwasan/trio-demo-truecontact-api");
    assert.equal(String(card.context?.engineeringBrief ?? plan?.engineeringBrief ?? "").includes("Next.js"), true);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: [card.options[0]?.id ?? "approve-build"] });
    const task = store.listTasks()[0];
    assert.ok(task !== undefined);
    assert.match(task.pullUrl ?? "", /gwasan\/trio-demo-truecontact-api/);
    assert.equal((task.pullUrl ?? "").includes("gwasan/trio-demo-truecontact-web"), false);
    assert.equal((task.issueUrl ?? "").includes("gwasan/trio-demo-truecontact-web"), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("local stub delivery never marks QA Passed or renders a Merge and deploy card", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-199-stub-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "api", repo: "gwasan/trio-demo-truecontact-api", defaultBranch: "main" }],
      provider: stubProvider(),
    };
    await handleChat(ctx, "chief-of-staff", BACKEND_REQUEST);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-build"] });
    const task = store.listTasks()[0];
    assert.ok(task !== undefined);
    assert.equal(task.status, "local-stub");
    assert.notEqual(task.qaVerdict, "pass");
    assert.equal(task.qaVerdict, "stub");
    const messages = store.listMessages("chief-of-staff");
    const cards = messages.flatMap((message) => message.blocks).filter((block) => block.kind === "option-card");
    assert.equal(
      cards.some((block) => optionCardSchema.parse(block.payload).options.some((option) => option.label === "Merge and deploy")),
      false,
    );
    const transcript = messages.map((message) => message.text).join("\n");
    assert.match(transcript, /local stub mode/i);
    assert.equal(/Quality Assurance passed/i.test(transcript), false);
    assert.equal(/\bPassed\b/.test(transcript), false);
    const qa = store
      .listMessages("quality-assurance")
      .flatMap((message) => message.blocks)
      .find((block) => block.kind === "qa-evidence")?.payload as { verdict?: string } | undefined;
    assert.equal(qa?.verdict, "stub");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
