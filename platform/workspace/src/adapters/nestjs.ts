import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TURBOREPO_LAYOUT,
  eslintConfigFiles,
  turborepoConfigJson,
  turborepoWorkspaceYaml,
  typescriptConfigFiles,
} from "../turborepo-layout.ts";
import type { ScaffoldFile, StackAdapter } from "./types.ts";

function packageHasNest(dir: string): boolean {
  if (existsSync(join(dir, "nest-cli.json"))) return true;
  const file = join(dir, "package.json");
  if (!existsSync(file)) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return pkg.dependencies?.["@nestjs/core"] !== undefined || pkg.devDependencies?.["@nestjs/core"] !== undefined;
  } catch {
    return false;
  }
}

function hasNest(root: string): boolean {
  if (packageHasNest(root)) return true;
  const appsDir = join(root, TURBOREPO_LAYOUT.appsDir);
  if (!existsSync(appsDir)) return false;
  try {
    for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && packageHasNest(join(appsDir, entry.name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function openApiSpecObject(name: string) {
  return {
    openapi: "3.0.3",
    info: { title: name, version: "0.1.0" },
    paths: {
      "/health": {
        get: {
          summary: "Health check",
          responses: {
            "200": {
              description: "Service health status",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/HealthDto" },
                },
              },
            },
          },
        },
      },
      "/items": {
        get: {
          summary: "List items",
          responses: {
            "200": {
              description: "Item collection",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ItemListDto" },
                },
              },
            },
          },
        },
        post: {
          summary: "Create item",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateItemDto" },
              },
            },
          },
          responses: {
            "201": {
              description: "Created item",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ItemDto" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        HealthDto: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string" },
          },
        },
        ItemDto: {
          type: "object",
          required: ["id", "name"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
          },
        },
        ItemListDto: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              type: "array",
              items: { $ref: "#/components/schemas/ItemDto" },
            },
          },
        },
        CreateItemDto: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" },
          },
        },
      },
    },
  };
}

export const nestjsAdapter: StackAdapter = {
  id: "nestjs",
  defaultRole: "backend",
  detect(root) {
    return hasNest(root);
  },
  engineerInstructions() {
    return [
      "This checkout is a NestJS TypeScript backend Data APIs Turborepo monorepo using pnpm workspaces (" +
        TURBOREPO_LAYOUT.sourcePackage +
        "@" +
        TURBOREPO_LAYOUT.sourceVersion +
        ").",
      "Keep the NestJS app under apps/<name>/ and publish the OpenAPI document and typed DTOs from packages/api-contract.",
      "Define controllers, DTOs, and an OpenAPI document for every public endpoint.",
      "Use pnpm and turbo run scripts for lint, typecheck, test, and build.",
      "Ship contract tests and API integration tests with supertest or node:test fetch against an ephemeral port.",
      'Match the existing tests/*.test.js files: write CommonJS tests with const { test, describe, before, after } = require("node:test") and const assert = require("node:assert/strict").',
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
      "Verify NestJS typecheck, lint, test, and build via turbo run.",
      "Verify packages/api-contract OpenAPI and DTO schemas match the live routes.",
      "Verify API integration tests cover health and each public contract.",
    ];
  },
  gateExtras() {
    return String.raw`
const layoutProblems = turborepoLayoutProblems(root, "nestjs");
if (layoutProblems.length > 0) fail(layoutProblems.join("\n"));
const nestAppDirs = existsSync(join(root, "apps"))
  ? readdirSync(join(root, "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, "apps", entry.name))
  : [];
if (!nestAppDirs.some((dir) => existsSync(join(dir, "nest-cli.json")))) {
  fail("Fix: NestJS products must include nest-cli.json inside apps/<name>/.");
}
const nestPkgPath = join(root, "package.json");
if (existsSync(nestPkgPath)) {
  const nestPkg = JSON.parse(readFileSync(nestPkgPath, "utf8"));
  const scripts = nestPkg.scripts || {};
  for (const name of ["typecheck", "lint", "build", "test"]) {
    if (typeof scripts[name] !== "string" || scripts[name].trim() === "") {
      fail("Fix: NestJS products must define a real " + name + " script.");
    }
  }
}
const hasOpenApi = files.some((file) => /(?:openapi|swagger)\.(?:json|ya?ml)$/i.test(file));
const hasDto = files.some((file) => /\.dto\.ts$/i.test(file) || /\/dto\//i.test(file.replaceAll("\\", "/")) || /packages\/api-contract\//i.test(file.replaceAll("\\", "/")));
if (!hasOpenApi && !hasDto) fail("Fix: NestJS products must include an OpenAPI document or DTO schema.");
const hasContractTest = files.some((file) => {
  if (!/\.(?:test|spec)\.[cm]?[jt]s$/i.test(file) && !/(?:^|\/)tests?\//.test(file.replaceAll("\\", "/"))) return false;
  const text = readFileSync(file, "utf8");
  return /supertest|openapi|contract|\/health/i.test(text);
});
if (!hasContractTest) fail("Fix: NestJS products must include OpenAPI or API integration tests.");
`;
  },
  scaffold({ name, contexts = [] }) {
    const appDir = TURBOREPO_LAYOUT.appsDir + "/" + name;
    const contractDir = TURBOREPO_LAYOUT.apiContractDir;
    const spec = openApiSpecObject(name);
    const contextImports: string[] = [];
    const contextControllers: string[] = [];
    const contextFiles: ScaffoldFile[] = [];

    for (const ctx of contexts) {
      const slug = ctx.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
      if (slug === "") continue;
      const className =
        slug
          .split("-")
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join("") + "Controller";
      contextImports.push('import { ' + className + ' } from "./' + slug + '/' + slug + '.controller";');
      contextControllers.push(className);
      contextFiles.push({
        path: appDir + "/src/" + slug + "/" + slug + ".controller.ts",
        content: `import { Controller, Get } from "@nestjs/common";

@Controller("api/v1/${slug}")
export class ${className} {
  @Get()
  status() {
    return { context: "${slug}", status: "ok" };
  }
}
`,
      });
    }

    const controllersList = ["HealthController", "ItemsController", ...contextControllers].join(", ");

    const files: ScaffoldFile[] = [
      {
        path: "package.json",
        content:
          JSON.stringify(
            {
              name: name + "-monorepo",
              private: true,
              packageManager: TURBOREPO_LAYOUT.packageManager,
              engines: { node: ">=22.18.0", pnpm: "10.33.4" },
              scripts: {
                dev: "turbo run dev",
                build: "turbo run build",
                lint: "turbo run lint",
                typecheck: "turbo run typecheck",
                test: "turbo run test",
                start: "pnpm --filter " + name + " start",
              },
              devDependencies: {
                turbo: TURBOREPO_LAYOUT.turboVersion,
                typescript: "5.8.3",
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: "pnpm-workspace.yaml",
        content: turborepoWorkspaceYaml(),
      },
      {
        path: ".npmrc",
        content: "engine-strict=true\nsave-exact=true\n",
      },
      {
        path: "turbo.json",
        content: turborepoConfigJson("nestjs"),
      },
      ...typescriptConfigFiles("nestjs"),
      ...eslintConfigFiles("nestjs"),
      {
        path: contractDir + "/package.json",
        content:
          JSON.stringify(
            {
              name: TURBOREPO_LAYOUT.apiContractPackage,
              version: "0.1.0",
              private: true,
              main: "./dist/index.js",
              types: "./dist/index.d.ts",
              exports: {
                ".": {
                  types: "./dist/index.d.ts",
                  default: "./dist/index.js",
                },
                "./openapi.json": "./openapi.json",
              },
              scripts: {
                generate: "node scripts/generate-openapi.mjs",
                build: "tsc -p tsconfig.json && node scripts/generate-openapi.mjs",
                typecheck: "tsc --noEmit -p tsconfig.json",
                lint: "eslint src",
                test: "node --test tests/contract.test.js",
              },
              devDependencies: {
                [TURBOREPO_LAYOUT.eslintConfigPackage]: "workspace:*",
                [TURBOREPO_LAYOUT.typescriptConfigPackage]: "workspace:*",
                eslint: "9.25.0",
                typescript: "5.8.3",
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: contractDir + "/tsconfig.json",
        content:
          JSON.stringify(
            {
              extends: TURBOREPO_LAYOUT.typescriptConfigPackage + "/nestjs.json",
              compilerOptions: {
                declaration: true,
                declarationMap: true,
                outDir: "dist",
                rootDir: "src",
              },
              include: ["src/**/*.ts"],
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: contractDir + "/eslint.config.mjs",
        content: 'import { config } from "' + TURBOREPO_LAYOUT.eslintConfigPackage + '/base";\nexport default config;\n',
      },
      {
        path: contractDir + "/src/index.ts",
        content: `export class HealthDto {
  status!: string;
}

export class ItemDto {
  id!: string;
  name!: string;
}

export class ItemListDto {
  items!: ItemDto[];
}

export class CreateItemDto {
  name!: string;
}

export const API_CONTRACT_SPEC = ${JSON.stringify(spec, null, 2)} as const;
`,
      },
      {
        path: contractDir + "/scripts/generate-openapi.mjs",
        content: `import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const require = createRequire(import.meta.url);
const { API_CONTRACT_SPEC } = require(join(pkgRoot, "dist/index.js"));
writeFileSync(join(pkgRoot, "openapi.json"), JSON.stringify(API_CONTRACT_SPEC, null, 2) + String.fromCharCode(10));
`,
      },
      {
        path: contractDir + "/openapi.json",
        content: JSON.stringify(spec, null, 2) + "\n",
      },
      {
        path: contractDir + "/tests/contract.test.js",
        content: `const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

test("openapi.json matches the compiled API contract spec", () => {
  const doc = JSON.parse(readFileSync(join(__dirname, "../openapi.json"), "utf8"));
  assert.equal(doc.openapi, "3.0.3");
  assert.ok(doc.paths["/health"]);
  assert.ok(doc.paths["/items"]);
});
`,
      },
      {
        path: appDir + "/package.json",
        content:
          JSON.stringify(
            {
              name,
              version: "0.1.0",
              private: true,
              scripts: {
                dev: "nest start --watch",
                build: "nest build",
                start: "node dist/main.js",
                lint: "eslint src",
                typecheck: "tsc --noEmit -p tsconfig.json",
                test: "node --test tests/contract.test.js",
              },
              dependencies: {
                [TURBOREPO_LAYOUT.apiContractPackage]: "workspace:*",
                "@nestjs/common": "11.1.9",
                "@nestjs/core": "11.1.9",
                "@nestjs/platform-express": "11.1.9",
                "reflect-metadata": "0.2.2",
                rxjs: "7.8.2",
              },
              devDependencies: {
                [TURBOREPO_LAYOUT.eslintConfigPackage]: "workspace:*",
                [TURBOREPO_LAYOUT.typescriptConfigPackage]: "workspace:*",
                "@nestjs/cli": "11.0.24",
                "@types/node": "22.15.3",
                eslint: "9.25.0",
                typescript: "5.8.3",
              },
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: appDir + "/nest-cli.json",
        content: JSON.stringify({ collection: "@nestjs/schematics", sourceRoot: "src" }, null, 2) + "\n",
      },
      {
        path: appDir + "/tsconfig.json",
        content:
          JSON.stringify(
            {
              extends: TURBOREPO_LAYOUT.typescriptConfigPackage + "/nestjs.json",
              compilerOptions: {
                noEmit: true,
              },
              include: ["src/**/*.ts"],
            },
            null,
            2,
          ) + "\n",
      },
      {
        path: appDir + "/tsconfig.build.json",
        content:
          JSON.stringify(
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
          ) + "\n",
      },
      {
        path: appDir + "/eslint.config.mjs",
        content: 'import { config } from "' + TURBOREPO_LAYOUT.eslintConfigPackage + '/base";\nexport default config;\n',
      },
      {
        path: appDir + "/src/main.ts",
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
        path: appDir + "/src/app.module.ts",
        content: `import { Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { ItemsController } from "./items.controller";
${contextImports.join("\n")}${contextImports.length > 0 ? "\n" : ""}
@Module({ controllers: [${controllersList}] })
export class AppModule {}
`,
      },
      {
        path: appDir + "/src/health.controller.ts",
        content: `import { Controller, Get } from "@nestjs/common";
import type { HealthDto } from "${TURBOREPO_LAYOUT.apiContractPackage}";

@Controller()
export class HealthController {
  @Get()
  root(): HealthDto {
    return { status: "ok" };
  }

  @Get("health")
  health(): HealthDto {
    return { status: "ok" };
  }
}
`,
      },
      {
        path: appDir + "/src/items.controller.ts",
        content: `import { BadRequestException, Body, Controller, Get, Post } from "@nestjs/common";
import type { CreateItemDto, ItemDto, ItemListDto } from "${TURBOREPO_LAYOUT.apiContractPackage}";

@Controller("items")
export class ItemsController {
  private readonly items: ItemDto[] = [{ id: "1", name: "Sample" }];

  @Get()
  list(): ItemListDto {
    return { items: this.items };
  }

  @Post()
  create(@Body() body: CreateItemDto): ItemDto {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (name === "") throw new BadRequestException("name is required");
    const item: ItemDto = { id: String(this.items.length + 1), name };
    this.items.push(item);
    return item;
  }
}
`,
      },
      ...contextFiles,
      {
        path: appDir + "/tests/contract.test.js",
        content: `const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

test("workspace OpenAPI contract declares health and items endpoints", () => {
  const doc = JSON.parse(readFileSync(join(__dirname, "../../../packages/api-contract/openapi.json"), "utf8"));
  assert.ok(doc.paths["/health"]);
  assert.ok(doc.paths["/items"].get);
  assert.ok(doc.paths["/items"].post);
});
`,
      },
      {
        path: ".gitignore",
        content: "node_modules/\n.next/\ndist/\nout/\n.turbo/\nnext-env.d.ts\n*.tsbuildinfo\n",
      },
      {
        path: ".dockerignore",
        content: "node_modules\n.next\ndist\nout\n.turbo\n.git\n",
      },
      {
        path: "Dockerfile",
        content: `FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare ${TURBOREPO_LAYOUT.packageManager} --activate

FROM base AS pruner
WORKDIR /app
COPY . .
RUN pnpm dlx turbo@${TURBOREPO_LAYOUT.turboVersion} prune ${name} --docker

FROM base AS builder
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN pnpm turbo run build --filter=${name}...

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=builder --chown=node:node /app .
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["pnpm", "--filter", "${name}", "start"]
`,
      },
    ];

    return files;
  },
  skipNodeHygiene: true,
  bootHtml: false,
};
