import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ScaffoldFile, StackAdapter } from "./types.ts";

function hasNest(root: string): boolean {
  if (existsSync(join(root, "nest-cli.json"))) return true;
  const file = join(root, "package.json");
  if (!existsSync(file)) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return pkg.dependencies?.["@nestjs/core"] !== undefined || pkg.devDependencies?.["@nestjs/core"] !== undefined;
  } catch {
    return false;
  }
}

export const nestjsAdapter: StackAdapter = {
  id: "nestjs",
  defaultRole: "backend",
  detect(root) {
    return hasNest(root);
  },
  engineerInstructions() {
    return [
      "This checkout is a NestJS TypeScript backend Data APIs monorepo using pnpm workspaces.",
      "Define controllers, DTOs, and an OpenAPI document for every public endpoint.",
      "Use pnpm scripts for lint, typecheck, test, and build.",
      "Ship contract tests and API integration tests with supertest or node:test fetch against an ephemeral port.",
      "Match the existing tests/*.test.js files: write CommonJS tests with const { test, describe, before, after } = require(\"node:test\") and const assert = require(\"node:assert/strict\").",
      "Use node:test before and after. Never use Jest beforeAll, afterAll, test.beforeAll, or test.afterAll.",
      "Bind an ephemeral port with app.listen(0) and read the assigned port from app.getHttpServer().address(). Never hardcode port 3000.",
      "Import compiled code from ../dist/... after build. When the package is ESM, include the .js extension on those imports.",
      "When an endpoint, DTO, or OpenAPI contract changes, keep the schema exact so Trio can record the ApiContract.",
      "Only import packages already listed in package.json. Do not import class-validator or class-transformer unless they are present in package.json; validate inputs with plain TypeScript checks and BadRequestException.",
      "Under strict TypeScript, declare DTOs as an interface or with optional or definite-assignment properties (prop!: string or prop?: string) so TS2564 never triggers.",
      "NestJS @Post() endpoints return HTTP 201 by default. Expect 201 in tests unless @HttpCode(200) is explicitly set.",
    ];
  },
  qaInstructions() {
    return [
      "Verify NestJS typecheck, lint, and build.",
      "Verify OpenAPI or DTO schemas match the live routes.",
      "Verify API integration tests cover health and each public contract.",
    ];
  },
  gateExtras() {
    return `
if (!existsSync(join(root, "nest-cli.json"))) fail("Fix: NestJS products must include nest-cli.json.");
const nestPkgPath = join(root, "package.json");
if (existsSync(nestPkgPath)) {
  const nestPkg = JSON.parse(readFileSync(nestPkgPath, "utf8"));
  const scripts = nestPkg.scripts || {};
  for (const name of ["typecheck", "lint", "build"]) {
    if (typeof scripts[name] !== "string" || scripts[name].trim() === "") {
      fail("Fix: NestJS products must define a real " + name + " script.");
    }
  }
}
const hasOpenApi = files.some((file) => /(?:openapi|swagger)\\.(?:json|ya?ml)$/i.test(file));
const hasDto = files.some((file) => /\\.dto\\.ts$/i.test(file) || /\\/dto\\//i.test(file.replaceAll("\\\\", "/")));
if (!hasOpenApi && !hasDto) fail("Fix: NestJS products must include an OpenAPI document or DTO schema.");
const hasContractTest = files.some((file) => {
  if (!/\\.(?:test|spec)\\.[cm]?[jt]s$/i.test(file) && !/(?:^|\\/)tests?\\//.test(file.replaceAll("\\\\", "/"))) return false;
  const text = readFileSync(file, "utf8");
  return /supertest|openapi|contract|\\/health/i.test(text);
});
if (!hasContractTest) fail("Fix: NestJS products must include OpenAPI or API integration tests.");
`;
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
            scripts: {
              start: "node dist/main.js",
              build: "nest build",
              lint: "eslint src --max-warnings=0",
              typecheck: "tsc --noEmit -p tsconfig.json",
              test: "node --test",
              gate: "npm test && node scripts/trio-product-gate.mjs",
            },
            dependencies: {
              "@nestjs/common": "11.1.9",
              "@nestjs/core": "11.1.9",
              "@nestjs/platform-express": "11.1.9",
              "reflect-metadata": "0.2.2",
              rxjs: "7.8.2",
            },
            devDependencies: {
              typescript: "5.9.3",
              "@types/node": "22.19.0",
              "@nestjs/cli": "11.0.24",
              eslint: "9.39.2",
              "@eslint/js": "9.39.2",
              "typescript-eslint": "8.46.4",
              supertest: "7.1.4",
            },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "pnpm-workspace.yaml",
        content: "packages:\n  - apps/*\n  - packages/*\n",
      },
      {
        path: "nest-cli.json",
        content: `${JSON.stringify(
          {
            collection: "@nestjs/schematics",
            sourceRoot: "src",
            compilerOptions: { tsConfigPath: "tsconfig.build.json" },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "eslint.config.mjs",
        content: `import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
`,
      },
      {
        path: "tsconfig.json",
        content: `${JSON.stringify(
          {
            compilerOptions: {
              module: "commonjs",
              moduleResolution: "node",
              target: "ES2022",
              emitDecoratorMetadata: true,
              experimentalDecorators: true,
              esModuleInterop: true,
              strict: true,
              skipLibCheck: true,
              noEmit: true,
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "tsconfig.build.json",
        content: `${JSON.stringify(
          {
            extends: "./tsconfig.json",
            compilerOptions: {
              noEmit: false,
              outDir: "dist",
              rootDir: "src",
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "src/main.ts",
        content: `import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(Number(process.env.PORT || 3000), "0.0.0.0");
}

void bootstrap();
`,
      },
      {
        path: "src/app.module.ts",
        content: `import { Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { ItemsController } from "./items.controller";

@Module({ controllers: [HealthController, ItemsController] })
export class AppModule {}
`,
      },
      {
        path: "src/health.controller.ts",
        content: `import { Controller, Get } from "@nestjs/common";

@Controller()
export class HealthController {
  @Get()
  root() {
    return { status: "ok" };
  }

  @Get("health")
  health() {
    return { status: "ok" };
  }
}
`,
      },
      {
        path: "src/items.dto.ts",
        content: `export class ItemDto {
  id!: string;
  name!: string;
}

export class ItemListDto {
  items!: ItemDto[];
}

export class CreateItemDto {
  name!: string;
}
`,
      },
      {
        path: "src/items.controller.ts",
        content: `import { Body, Controller, Get, Post } from "@nestjs/common";
import { CreateItemDto, ItemDto, ItemListDto } from "./items.dto";

@Controller("items")
export class ItemsController {
  private readonly items: ItemDto[] = [{ id: "1", name: "Sample" }];

  @Get()
  list(): ItemListDto {
    return { items: this.items };
  }

  @Post()
  create(@Body() body: CreateItemDto): ItemDto {
    const name = typeof body?.name === "string" && body.name.trim() !== "" ? body.name.trim() : "Item";
    const item = { id: String(this.items.length + 1), name };
    this.items.push(item);
    return item;
  }
}
`,
      },
      {
        path: "openapi.json",
        content: `${JSON.stringify(
          {
            openapi: "3.0.3",
            info: { title: input.name, version: "1.0.0" },
            paths: {
              "/health": { get: { responses: { "200": { description: "Health" } } } },
              "/items": {
                get: { responses: { "200": { description: "Item list" } } },
                post: {
                  requestBody: {
                    required: true,
                    content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } },
                  },
                  responses: { "201": { description: "Created item" } },
                },
              },
            },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: "tests/contract.test.js",
        content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
test("openapi lists health and items contracts", () => {
  const doc = JSON.parse(readFileSync("openapi.json", "utf8"));
  assert.equal(typeof doc.paths["/health"], "object");
  assert.equal(typeof doc.paths["/items"].get, "object");
  assert.equal(typeof doc.paths["/items"].post, "object");
  const controller = readFileSync("src/items.controller.ts", "utf8");
  assert.equal(controller.includes("@Get()"), true);
  assert.equal(controller.includes("@Post()"), true);
});
`,
      },
      {
        path: ".gitignore",
        content: "node_modules/\n.next/\ndist/\nnext-env.d.ts\n*.tsbuildinfo\n",
      },
      {
        path: ".dockerignore",
        content: "node_modules\ndist\n.git\n",
      },
      {
        path: "Dockerfile",
        content:
          'FROM node:22-alpine\nWORKDIR /app\nCOPY package.json ./\nRUN npm install --no-audit --no-fund\nCOPY . .\nRUN npm run build\nENV PORT=3000\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "dist/main.js"]\n',
      },
    ];
    return files;
  },
  skipNodeHygiene: true,
  bootHtml: false,
};
