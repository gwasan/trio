import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { generateProduct, repairHints } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function nextPackage(): string {
  return `${JSON.stringify(
    {
      name: "storefront",
      scripts: { test: "node --test" },
    },
    null,
    2,
  )}\n`;
}

function nextCheckoutPackage(): string {
  return `${JSON.stringify(
    {
      name: "storefront",
      scripts: { build: "next build", start: "next start", test: "node --test" },
      dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
    },
    null,
    2,
  )}\n`;
}

function delimited(files: readonly { path: string; content: string }[], summary = "Ship a storefront change."): string {
  return [
    `SUMMARY: ${summary}`,
    "TEST_COMMAND: npm test",
    "DOCKERFILE_PATH: Dockerfile",
    "",
    ...files.flatMap((file) => [`<<<FILE: ${file.path}>>>`, file.content.replace(/\n$/, ""), "<<<END_FILE>>>"]),
  ].join("\n");
}

const dockerfile =
  'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "process.exit(0)"\nCMD ["npm", "start"]\n';

function failingTest(message: string): string {
  return `const { test } = require("node:test");
test("reports the builder failure", () => {
  throw new Error(${JSON.stringify(message)});
});
`;
}

test("Next.js App Router prompt requires TypeScript files, typed JSX fields, and built-in fetch", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-230-prompt-"));
  const prompts: string[] = [];
  try {
    writeCheckoutFile(checkout, "package.json", nextCheckoutPackage());
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    writeCheckoutFile(checkout, "app/layout.tsx", "export default function Layout({ children }) { return children; }\n");
    writeCheckoutFile(checkout, "app/health/route.ts", "export function GET() { return Response.json({ status: 'ok' }); }\n");
    await generateProduct({
      checkout,
      team: "web",
      title: "Add a lookup page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          return "not-a-manifest";
        },
      },
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /Always write App Router files in TypeScript/);
    assert.match(prompt, /\.ts \/ \.tsx, NEVER \.js/);
    assert.match(prompt, /app\/api\/\.\.\.\/route\.ts/);
    assert.match(prompt, /app\/\.\.\.\/page\.tsx/);
    assert.match(prompt, /NextResponse from next\/server/);
    assert.match(prompt, /explicit TypeScript interfaces with concrete string\/number\/boolean fields/);
    assert.match(prompt, /NEVER render an unknown value directly inside JSX/);
    assert.match(prompt, /type JSX fields as string or convert with String\(\.\.\.\)/);
    assert.match(prompt, /node:test/);
    assert.match(prompt, /node:assert\/strict/);
    assert.match(prompt, /built-in fetch/);
    assert.match(prompt, /built-in global fetch/);
    assert.match(prompt, /NEVER import node-fetch or supertest/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repairHints tell the Engineer to type JSX fields instead of rendering unknown as ReactNode", () => {
  const hints = repairHints(
    "app/lookup/page.tsx(18,12): error TS2322: Type 'unknown' is not assignable to type 'ReactNode'.",
  );
  assert.equal(
    hints.some(
      (hint) =>
        /explicit TypeScript interface with string fields/.test(hint) &&
        /String\(\.\.\.\)/.test(hint) &&
        /unknown in JSX/.test(hint),
    ),
    true,
  );
  assert.equal(hints.every((hint) => !hint.includes("\n")), true);
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("repairHints tell the Engineer to rename .js App Router files after ESLint no-undef on Node globals", () => {
  const samples = [
    "app/api/v1/lookup/route.js\n  3:19  error  'process' is not defined  no-undef",
    "app/api/v1/lookup/route.js\n  4:11  error  'fetch' is not defined  no-undef",
    "app/api/v1/lookup/route.js\n  5:10  error  'Response' is not defined  no-undef",
    "app/api/v1/lookup/route.js\n  6:22  error  'URL' is not defined  no-undef",
    "  1:1  error  'window' is not defined  no-undef",
  ];
  for (const sample of samples) {
    const hints = repairHints(sample);
    assert.equal(
      hints.some(
        (hint) =>
          /rename any \.js App Router route or page file to \.ts\/\.tsx/.test(hint) &&
          /route\.ts/.test(hint) &&
          /NextResponse from next\/server/.test(hint),
      ),
      true,
      sample,
    );
    assert.equal(hints.every((hint) => !hint.includes("\n")), true);
  }
});

test("generateProduct repair prompt includes the ReactNode and no-undef hints", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-230-repair-"));
  const prompts: string[] = [];
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "Dockerfile", dockerfile);
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    writeCheckoutFile(checkout, "app/layout.tsx", "export default function Layout({ children }) { return children; }\n");
    writeCheckoutFile(checkout, "app/health/route.ts", "export function GET() { return Response.json({ status: 'ok' }); }\n");
    await generateProduct({
      checkout,
      team: "web",
      title: "Add a lookup page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          if (prompts.length === 1) {
            return delimited([
              { path: "Dockerfile", content: dockerfile },
              {
                path: "tests/lookup.test.js",
                content: failingTest("Type 'unknown' is not assignable to type 'ReactNode'"),
              },
            ]);
          }
          if (prompts.length === 2) {
            return delimited([
              {
                path: "tests/lookup.test.js",
                content: failingTest("'URL' is not defined\nno-undef"),
              },
            ]);
          }
          return "not-a-manifest";
        },
      },
    });
    const reactRepair = prompts[1] ?? "";
    assert.match(reactRepair, /Type 'unknown' is not assignable to type 'ReactNode'/);
    assert.match(reactRepair, /explicit TypeScript interface with string fields/);
    assert.match(reactRepair, /String\(\.\.\.\)/);
    assert.match(reactRepair, /unknown in JSX/);
    const undefRepair = prompts[2] ?? "";
    assert.match(undefRepair, /'URL' is not defined/);
    assert.match(undefRepair, /rename any \.js App Router route or page file to \.ts\/\.tsx/);
    assert.match(undefRepair, /route\.ts/);
    assert.match(undefRepair, /NextResponse from next\/server/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
