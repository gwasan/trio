import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { generateProduct, repairHints, scaffoldManifestProblems } from "../src/generate.ts";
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

test("scaffold validation rejects next/document imports and pages/_document files in an App Router repo", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-228-guard-"));
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
    writeCheckoutFile(checkout, "app/layout.tsx", "export default function Layout({ children }) { return children; }\n");
    const imported = scaffoldManifestProblems(checkout, [
      {
        path: "app/lookup/page.tsx",
        content: 'import { Html } from "next/document";\nexport default function Page() { return <Html />; }\n',
      },
    ]);
    assert.equal(imported.some((problem) => /app\/lookup\/page\.tsx/.test(problem) && /next\/document/.test(problem)), true);
    assert.equal(imported.some((problem) => /app\/layout\.tsx/.test(problem)), true);

    const singleQuoted = scaffoldManifestProblems(checkout, [
      {
        path: "app/page.tsx",
        content: "import Document from 'next/document';\nexport default function Page() { return null; }\n",
      },
    ]);
    assert.equal(singleQuoted.some((problem) => /next\/document/.test(problem)), true);

    const documentFile = scaffoldManifestProblems(checkout, [
      { path: "pages/_document.tsx", content: "export default function Document() { return null; }\n" },
    ]);
    assert.equal(documentFile.some((problem) => /pages\/_document\.tsx/.test(problem)), true);
    assert.equal(documentFile.some((problem) => /pages\/_app/.test(problem) || /app\/layout\.tsx/.test(problem)), true);

    const appFile = scaffoldManifestProblems(checkout, [
      { path: "pages/_app.js", content: "export default function App({ Component, pageProps }) { return <Component {...pageProps} />; }\n" },
    ]);
    assert.equal(appFile.some((problem) => /pages\/_app\.js/.test(problem)), true);

    const srcApp = mkdtempSync(join(tmpdir(), "trio-228-src-app-"));
    try {
      writeCheckoutFile(srcApp, "package.json", nextPackage());
      writeCheckoutFile(srcApp, "src/app/page.tsx", "export default function Page() { return <main>Home</main>; }\n");
      const srcDocument = scaffoldManifestProblems(srcApp, [
        { path: "src/pages/_document.tsx", content: "export default function Document() { return null; }\n" },
      ]);
      assert.equal(srcDocument.some((problem) => /src\/pages\/_document\.tsx/.test(problem)), true);
    } finally {
      rmSync(srcApp, { recursive: true, force: true });
    }

    const allowed = scaffoldManifestProblems(checkout, [
      { path: "app/lookup/page.tsx", content: "export default function Page() { return <main>Lookup</main>; }\n" },
      { path: "app/api/lookup/route.ts", content: "export function GET() { return Response.json({ ok: true }); }\n" },
    ]);
    assert.deepEqual(allowed, []);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("scaffold validation allows next/document in a Pages Router repo without app/", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-228-pages-"));
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "pages/index.tsx", "export default function Page() { return <main>Home</main>; }\n");
    const allowed = scaffoldManifestProblems(checkout, [
      {
        path: "pages/_document.tsx",
        content: 'import { Html, Head, Main, NextScript } from "next/document";\nexport default function Document() { return <Html />; }\n',
      },
    ]);
    assert.deepEqual(allowed, []);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct restores the checkout when an App Router emit imports next/document", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-228-restore-"));
  const originalPage = "export default function Page() { return <main>Home</main>; }\n";
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
    writeCheckoutFile(checkout, "app/page.tsx", originalPage);
    writeCheckoutFile(checkout, "app/layout.tsx", "export default function Layout({ children }) { return children; }\n");
    const result = await generateProduct({
      checkout,
      team: "web",
      title: "Add a lookup page",
      stack: "nextjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return delimited([
            {
              path: "app/page.tsx",
              content: 'import { Html } from "next/document";\nexport default function Page() { return <Html />; }\n',
            },
            { path: "pages/_document.tsx", content: "export default function Document() { return null; }\n" },
          ]);
        },
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /next\/document|pages\/_document/);
    assert.doesNotMatch(result.detail, /dependency install failed|build failed/);
    assert.equal(readFileSync(join(checkout, "app/page.tsx"), "utf8"), originalPage);
    assert.equal(existsSync(join(checkout, "pages/_document.tsx")), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repairHints tell the Engineer to replace any and to drop next/document pages files", () => {
  const unexpectedAny = repairHints("Error: Unexpected any. Specify a different type.  @typescript-eslint/no-explicit-any");
  assert.equal(
    unexpectedAny.some(
      (hint) => /replace every any/i.test(hint) && /explicit TypeScript interface/i.test(hint) && /unknown/.test(hint),
    ),
    true,
  );
  const eslintAny = repairHints("./app/lookup/page.tsx\n12:7  Error: Unexpected any. Specify a different type.  @typescript-eslint/no-explicit-any");
  assert.equal(eslintAny.some((hint) => /unknown with type narrowing/.test(hint)), true);

  const htmlDocument = repairHints("<Html> should not be imported outside of pages/_document.");
  assert.equal(
    htmlDocument.some(
      (hint) => /next\/document/.test(hint) && /pages\//.test(hint) && /app\/layout\.tsx/.test(hint),
    ),
    true,
  );
  const nextDocument = repairHints("Module not found: Can't resolve 'next/document'");
  assert.equal(nextDocument.some((hint) => /remove any next\/document import/.test(hint) && /app\//.test(hint)), true);
  assert.equal(unexpectedAny.every((hint) => !hint.includes("\n")), true);
  assert.equal(htmlDocument.every((hint) => !hint.includes("\n")), true);
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("Next.js App Router prompt forbids workflow re-emission, any, and next/document, and uses an 8192 token budget", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-228-prompt-"));
  const prompts: string[] = [];
  const budgets: number[] = [];
  try {
    writeCheckoutFile(checkout, "package.json", nextPackage());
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
          if (request.maxTokens !== undefined) budgets.push(request.maxTokens);
          if (prompts.length === 1) {
            return delimited([
              {
                path: "app/page.tsx",
                content: 'import { Html } from "next/document";\nexport default function Page() { return <Html />; }\n',
              },
            ]);
          }
          return "not-a-manifest";
        },
      },
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /Emit ONLY the new or modified application files/);
    assert.match(prompt, /2-4 concise files/);
    assert.match(prompt, /\.github\/workflows\/\*/);
    assert.match(prompt, /scripts\/\*/);
    assert.match(prompt, /unchanged scaffold files/);
    assert.match(prompt, /NEVER use TypeScript any/);
    assert.match(prompt, /explicit interfaces or unknown/);
    assert.match(prompt, /NEVER import from next\/document/);
    assert.match(prompt, /pages\/ files/);
    assert.match(prompt, /app\/layout\.tsx/);
    assert.match(prompt, /<<<FILE:\.\.\.>>>/);
    assert.match(prompt, /<<<END_FILE>>>/);
    assert.equal(budgets.length > 0, true);
    assert.equal(budgets.every((value) => value >= 8192), true);
    const repair = prompts[1] ?? "";
    assert.match(repair, /next\/document/);
    assert.match(repair, /remove any next\/document import and pages\/ files/);
    assert.match(repair, /app\/layout\.tsx/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
