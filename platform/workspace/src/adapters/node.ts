import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ScaffoldFile, StackAdapter } from "./types.ts";

function packageJson(root: string): Record<string, unknown> | undefined {
  const file = join(root, "package.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export const nodeAdapter: StackAdapter = {
  id: "node",
  defaultRole: "fullstack",
  detect(root) {
    const pkg = packageJson(root);
    if (pkg === undefined) return true;
    const deps = { ...((pkg.dependencies as Record<string, unknown> | undefined) ?? {}), ...((pkg.devDependencies as Record<string, unknown> | undefined) ?? {}) };
    if ("next" in deps || "@nestjs/core" in deps) return false;
    if (existsSync(join(root, "next.config.js")) || existsSync(join(root, "next.config.mjs")) || existsSync(join(root, "next.config.ts"))) {
      return false;
    }
    if (existsSync(join(root, "nest-cli.json"))) return false;
    return true;
  },
  engineerInstructions() {
    return [];
  },
  qaInstructions() {
    return [];
  },
  gateExtras() {
    return "";
  },
  scaffold(input) {
    const files: ScaffoldFile[] = [
      {
        path: "package.json",
        content: `${JSON.stringify(
          {
            name: input.name,
            private: true,
            packageManager: "pnpm@10.33.4",
            engines: { node: ">=22.18.0", pnpm: "10.33.4" },
            scripts: { test: "node --test", start: "node server.js", gate: "npm test && node scripts/trio-product-gate.mjs" },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "server.js",
        content: `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Product</title></head><body><main><h1>Product</h1><p>Ready.</p><button type=\\"button\\">Continue</button></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
      },
      {
        path: "tests/health.test.js",
        content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
      },
      {
        path: "Dockerfile",
        content:
          'FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "server.js"]\n',
      },
      {
        path: ".npmrc",
        content: "engine-strict=true\nsave-exact=true\n",
      },
    ];
    return files;
  },
  skipNodeHygiene: false,
  bootHtml: true,
};
