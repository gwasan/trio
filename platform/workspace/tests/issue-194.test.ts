import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { loadTargetRepos } from "../src/config.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { classifyIntent } from "../src/intent.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const TURN_1 =
  "Now that our charter is set, let's start with the backend Data APIs for official contact lookup. What data model and endpoints would you suggest for searching by phone number, domain, or SMS sender ID?";
const TURN_2 =
  "Love that — let's keep it lean for our first GitHub issue: search by phone number, domain, or SMS sender ID, plus a seeded list of major Australian banks, telcos, and platforms. Can you open the GitHub issue and put together a grounded plan?";

const dualRepos = [
  { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend" as const, stack: "nextjs", path: "products/web" },
  { name: "api", repo: "example/api", defaultBranch: "main", role: "backend" as const, stack: "nestjs", path: "products/api" },
];

function stubProvider(reply: (message: string) => string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete(request) {
      return reply(request.message);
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
    repo: example/web
    defaultBranch: main
    role: frontend
    stack: nextjs
    path: products/web
  - name: api
    repo: example/api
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
    join(root, "products/api/src/contacts.controller.ts"),
    "export class ContactsController { search() { return []; } }\n",
  );
  writeFileSync(join(root, "products/api/src/contacts.dto.ts"), "export class ContactDto { phone!: string; }\n");
}

test("natural GitHub-issue and grounded-plan phrasing is a feature request", () => {
  assert.equal(classifyIntent(TURN_1).kind, "chat");
  assert.equal(classifyIntent(TURN_2).kind, "feature");
  assert.equal(classifyIntent("Can you open the GitHub issue and put together a grounded plan?").kind, "feature");
  assert.equal(classifyIntent("Please file an issue for the lookup search").kind, "feature");
  assert.equal(classifyIntent("Let's go ahead and draft a plan").kind, "feature");
  assert.equal(
    classifyIntent("Love that, let's keep it lean and proceed with the backend search.", [], {
      priorUser: TURN_1,
      priorAssistant: "I suggest a Contact record with phone, domain, and sender ID plus GET /contacts.",
    }).kind,
    "feature",
  );
});

test("opening a GitHub issue and asking for a grounded plan drafts against the NestJS backend repo", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-194-open-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-194-open-data-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    writeDualWorkspace(root);
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      configRoot: root,
      dataDir,
      targetRoot: join(root, "products/web"),
      targetRepos: dualRepos,
      provider: stubProvider(() =>
        JSON.stringify({
          reply: "The issue is created at https://github.com/example/api/issues/1",
          options: [
            { id: "1", label: "Full Issue Plan", detail: "Open the issue and start the backend search." },
            { id: "2", label: "Alternative Plan", detail: "Keep chatting." },
            { id: "3", label: "Minimal Plan", detail: "Do less." },
          ],
        }),
      ),
    };
    await handleChat(ctx, "chief-of-staff", TURN_1);
    await handleChat(ctx, "chief-of-staff", "Can you open the GitHub issue and put together a grounded plan?");
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.text.includes("https://github.com/example/api/issues/1"), false);
    assert.equal(/the issue is created at/i.test(last.text), false);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    const plan = last.blocks.find((block) => block.kind === "plan")?.payload as
      | { files?: string[]; engineeringBrief?: string; request?: string }
      | undefined;
    const haystack = `${JSON.stringify(plan ?? {})} ${JSON.stringify(card.context ?? {})}`.toLowerCase();
    assert.equal(haystack.includes("contacts.controller") || haystack.includes("example/api") || haystack.includes("nestjs"), true);
    assert.equal(haystack.includes("products/web/app/page.tsx"), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Turn 2 of the live lookup transcript drafts a grounded plan against the NestJS backend repo", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-194-plan-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-194-plan-data-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    writeDualWorkspace(root);
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      configRoot: root,
      dataDir,
      targetRoot: join(root, "products/web"),
      targetRepos: dualRepos,
      provider: stubProvider((message) => {
        if (message.includes("open the GitHub issue")) {
          return JSON.stringify({
            reply: "The issue is created at https://github.com/example/api/issues/1",
            options: [
              { id: "1", label: "Full Issue Plan", detail: "Open the issue and start the backend search." },
              { id: "2", label: "Alternative Plan", detail: "Keep chatting." },
              { id: "3", label: "Minimal Plan", detail: "Do less." },
            ],
          });
        }
        return JSON.stringify({
          reply: "I suggest a Contact record with phone, domain, and sender ID plus GET /contacts.",
          options: [
            { id: "1", label: "Full Issue Plan", detail: "Open the first GitHub issue." },
            { id: "2", label: "Alternative Plan", detail: "Keep chatting." },
            { id: "3", label: "Minimal Plan", detail: "Do less." },
          ],
        });
      }),
    };
    await handleChat(ctx, "chief-of-staff", TURN_1);
    const design = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(design !== undefined);
    assert.equal(design.text.includes("https://github.com/example/api/issues/1"), false);
    await handleChat(ctx, "chief-of-staff", TURN_2);
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.text.includes("https://github.com/example/api/issues/1"), false);
    assert.equal(/the issue is created at/i.test(last.text), false);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    const plan = last.blocks.find((block) => block.kind === "plan")?.payload as
      | { files?: string[]; engineeringBrief?: string; request?: string }
      | undefined;
    const haystack = `${JSON.stringify(plan ?? {})} ${JSON.stringify(card.context ?? {})}`.toLowerCase();
    assert.equal(haystack.includes("contacts.controller") || haystack.includes("example/api") || haystack.includes("nestjs"), true);
    assert.equal(haystack.includes("products/web/app/page.tsx"), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an ordinary chat reply cannot keep a fabricated GitHub issue URL", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-194-hallucination-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "api", repo: "example/api", defaultBranch: "main" }],
      provider: stubProvider(() =>
        JSON.stringify({
          reply: "The issue is created at https://github.com/example/api/issues/1",
          options: [{ id: "1", label: "Full Issue Plan", detail: "Looks done." }],
        }),
      ),
    };
    await handleChat(ctx, "chief-of-staff", "How should lookup search contacts?");
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.text.includes("https://github.com/example/api/issues/1"), false);
    assert.equal(/the issue is created at/i.test(last.text), false);
    assert.match(last.text, /grounded plan|approve/i);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("selecting Full Issue Plan after a design turn drafts a grounded plan instead of recording 1", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-194-select-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-194-select-data-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    writeDualWorkspace(root);
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      configRoot: root,
      dataDir,
      targetRoot: join(root, "products/web"),
      targetRepos: dualRepos,
      provider: stubProvider(() =>
        JSON.stringify({
          reply: "I suggest a Contact record with phone, domain, and sender ID plus GET /contacts.",
          options: [
            { id: "1", label: "Full Issue Plan", detail: "Open the first GitHub issue." },
            { id: "2", label: "Alternative Plan", detail: "Keep chatting." },
            { id: "3", label: "Minimal Plan", detail: "Do less." },
          ],
        }),
      ),
    };
    await handleChat(ctx, "chief-of-staff", TURN_1);
    const proposal = lastCard(store);
    await handleSelect(ctx, "chief-of-staff", { cardId: proposal.id, optionIds: ["1"] });
    const after = store.listMessages("chief-of-staff");
    assert.equal(after.some((message) => message.text === "Recorded 1."), false);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: [card.options[0]?.id ?? "approve-build"] });
    assert.equal(store.listTasks().length > 0, true);
    assert.equal(
      store.listMessages("chief-of-staff").some((message) => message.text.includes("Engineer is working")),
      true,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("configured products replace a stale single-repo target when products change", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-194-repos-"));
  try {
    writeDualWorkspace(root);
    mkdirSync(join(root, "config/teams/lookup"), { recursive: true });
    writeFileSync(
      join(root, "config/teams/lookup/team.yaml"),
      "team: lookup\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: lookup\n    repo: example/legacy\n    defaultBranch: main\n",
    );
    const repos = loadTargetRepos(root, "lookup");
    assert.deepEqual(
      repos.map((repo) => repo.repo),
      ["example/web", "example/api"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
