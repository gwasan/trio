import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ScaffoldFile } from "./adapters/types.ts";

export const TURBOREPO_LAYOUT = {
  sourcePackage: "create-turbo",
  sourceVersion: "2.11.16",
  turboVersion: "2.11.16",
  packageManager: "pnpm@10.33.4",
  workspaces: ["apps/*", "packages/*"] as const,
  appsDir: "apps",
  packagesDir: "packages",
  typescriptConfigPackage: "@repo/typescript-config",
  typescriptConfigDir: "packages/typescript-config",
  eslintConfigPackage: "@repo/eslint-config",
  eslintConfigDir: "packages/eslint-config",
  apiContractPackage: "@repo/api-contract",
  apiContractDir: "packages/api-contract",
  requiredTurboTasks: ["build", "lint", "typecheck", "test"] as const,
  requiredRootScripts: ["build", "lint", "typecheck", "test"] as const,
  forbiddenRootAppDirs: ["app", "pages", "src"] as const,
  forbiddenRootAppConfigs: ["next.config.js", "next.config.mjs", "next.config.ts", "nest-cli.json"] as const,
  requiredDockerPattern: "turbo prune",
  charterRules: [
    "Follow the Turborepo monorepo layout based on create-turbo@2.11.16: applications live in apps/<name> and shared packages live in packages/*.",
    "Every workspace under apps/* and packages/* must use @repo/typescript-config and @repo/eslint-config.",
    "Root package.json scripts must run build, lint, typecheck, and test via turbo run with matching tasks in turbo.json.",
    "Commit pnpm-lock.yaml and build container images through turbo prune.",
    "For backend repositories, publish OpenAPI and typed request/response shapes from packages/api-contract.",
  ] as const,
} as const;

export function turborepoCharterEntries(): readonly { readonly type: string; readonly title: string; readonly content: string }[] {
  return [
    {
      type: "DomainRule",
      title: "Turborepo layout (" + TURBOREPO_LAYOUT.sourcePackage + "@" + TURBOREPO_LAYOUT.sourceVersion + ")",
      content: TURBOREPO_LAYOUT.charterRules.join(" "),
    },
  ];
}

export function turborepoWorkspaceYaml(): string {
  return "packages:\n" + TURBOREPO_LAYOUT.workspaces.map((entry) => '  - "' + entry + '"').join("\n") + "\n";
}

export function turborepoConfigJson(stack: "nextjs" | "nestjs"): string {
  const buildOutputs =
    stack === "nextjs"
      ? [".next/**", "!.next/cache/**", "!.next/dev/**", "dist/**"]
      : ["dist/**", "openapi.json"];
  return (
    JSON.stringify(
      {
        $schema: "https://turborepo.dev/schema.json",
        tasks: {
          build: {
            dependsOn: ["^build"],
            inputs: ["$TURBO_DEFAULT$", ".env*"],
            outputs: buildOutputs,
          },
          lint: {
            dependsOn: ["^build"],
          },
          typecheck: {
            dependsOn: ["^build"],
          },
          test: {
            dependsOn: ["^build"],
          },
          dev: {
            cache: false,
            persistent: true,
          },
        },
      },
      null,
      2,
    ) + "\n"
  );
}

export function typescriptConfigFiles(stack: "nextjs" | "nestjs"): readonly ScaffoldFile[] {
  const base = {
    $schema: "https://json.schemastore.org/tsconfig",
    compilerOptions: {
      declaration: true,
      declarationMap: true,
      esModuleInterop: true,
      incremental: false,
      isolatedModules: true,
      lib: ["es2022", "DOM", "DOM.Iterable"],
      module: "NodeNext",
      moduleDetection: "force",
      moduleResolution: "NodeNext",
      noUncheckedIndexedAccess: true,
      resolveJsonModule: true,
      skipLibCheck: true,
      strict: true,
      target: "ES2022",
    },
  };
  const files: ScaffoldFile[] = [
    {
      path: TURBOREPO_LAYOUT.typescriptConfigDir + "/package.json",
      content:
        JSON.stringify(
          {
            name: TURBOREPO_LAYOUT.typescriptConfigPackage,
            version: "0.0.0",
            private: true,
            license: "MIT",
          },
          null,
          2,
        ) + "\n",
    },
    {
      path: TURBOREPO_LAYOUT.typescriptConfigDir + "/base.json",
      content: JSON.stringify(base, null, 2) + "\n",
    },
  ];
  if (stack === "nextjs") {
    files.push({
      path: TURBOREPO_LAYOUT.typescriptConfigDir + "/nextjs.json",
      content:
        JSON.stringify(
          {
            extends: "./base.json",
            compilerOptions: {
              plugins: [{ name: "next" }],
              module: "ESNext",
              moduleResolution: "Bundler",
              allowJs: true,
              jsx: "preserve",
              noEmit: true,
              declaration: false,
              declarationMap: false,
              noUncheckedIndexedAccess: false,
            },
          },
          null,
          2,
        ) + "\n",
    });
  } else {
    files.push({
      path: TURBOREPO_LAYOUT.typescriptConfigDir + "/nestjs.json",
      content:
        JSON.stringify(
          {
            extends: "./base.json",
            compilerOptions: {
              module: "CommonJS",
              moduleResolution: "Node",
              emitDecoratorMetadata: true,
              experimentalDecorators: true,
              declaration: false,
              declarationMap: false,
              noUncheckedIndexedAccess: false,
            },
          },
          null,
          2,
        ) + "\n",
    });
  }
  return files;
}

export function eslintConfigFiles(stack: "nextjs" | "nestjs"): readonly ScaffoldFile[] {
  const exportsField: Record<string, string> = { "./base": "./base.js" };
  if (stack === "nextjs") exportsField["./next-js"] = "./next.js";
  const files: ScaffoldFile[] = [
    {
      path: TURBOREPO_LAYOUT.eslintConfigDir + "/package.json",
      content:
        JSON.stringify(
          {
            name: TURBOREPO_LAYOUT.eslintConfigPackage,
            version: "0.0.0",
            type: "module",
            private: true,
            exports: exportsField,
            dependencies: {
              "@eslint/js": "9.25.0",
              globals: "16.0.0",
              "typescript-eslint": "8.31.1",
            },
          },
          null,
          2,
        ) + "\n",
    },
    {
      path: TURBOREPO_LAYOUT.eslintConfigDir + "/base.js",
      content: [
        'import js from "@eslint/js";',
        'import globals from "globals";',
        'import tseslint from "typescript-eslint";',
        "",
        "export const config = [",
        "  js.configs.recommended,",
        "  ...tseslint.configs.recommended,",
        "  {",
        "    languageOptions: {",
        "      globals: {",
        "        ...globals.node,",
        "      },",
        "    },",
        "  },",
        "  {",
        '    files: ["**/*.js", "**/*.cjs"],',
        "    rules: {",
        '      "@typescript-eslint/no-require-imports": "off",',
        "    },",
        "  },",
        "  {",
        '    ignores: ["dist/**", ".next/**", ".turbo/**", "out/**", "next-env.d.ts", "node_modules/**"],',
        "  },",
        "];",
        "",
      ].join("\n"),
    },
  ];
  if (stack === "nextjs") {
    files.push({
      path: TURBOREPO_LAYOUT.eslintConfigDir + "/next.js",
      content: [
        'import globals from "globals";',
        'import { config as baseConfig } from "./base.js";',
        "",
        "export const nextJsConfig = [",
        "  ...baseConfig,",
        "  {",
        "    languageOptions: {",
        "      globals: {",
        "        ...globals.browser,",
        "        ...globals.serviceworker,",
        "      },",
        "    },",
        "  },",
        "];",
        "",
      ].join("\n"),
    });
  }
  return files;
}

function tl_readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function tl_subDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function turborepoLayoutProblems(root: string, stack: "nextjs" | "nestjs"): string[] {
  const problems: string[] = [];
  const L = TURBOREPO_LAYOUT;

  for (const dir of L.forbiddenRootAppDirs) {
    if (existsSync(join(root, dir))) {
      problems.push("Fix: app code must not live at the repository root (" + dir + "/). Move application code into " + L.appsDir + "/<name>/.");
    }
  }
  for (const cfg of L.forbiddenRootAppConfigs) {
    if (existsSync(join(root, cfg))) {
      problems.push("Fix: " + cfg + " must not live at the repository root. Place it inside " + L.appsDir + "/<name>/.");
    }
  }

  const wsPath = join(root, "pnpm-workspace.yaml");
  if (!existsSync(wsPath)) {
    problems.push("Fix: pnpm-workspace.yaml is missing. Declare workspaces " + L.workspaces.join(", ") + ".");
  } else {
    const wsText = readFileSync(wsPath, "utf8");
    for (const pattern of L.workspaces) {
      if (!wsText.includes(pattern)) {
        problems.push("Fix: pnpm-workspace.yaml must include " + pattern + ".");
      }
    }
  }

  const apps = tl_subDirs(join(root, L.appsDir)).filter((name) => existsSync(join(root, L.appsDir, name, "package.json")));
  if (apps.length === 0) {
    problems.push("Fix: Turborepo layout requires an application workspace under " + L.appsDir + "/<name>/.");
  }

  if (!existsSync(join(root, L.typescriptConfigDir, "package.json"))) {
    problems.push("Fix: shared package " + L.typescriptConfigDir + " (" + L.typescriptConfigPackage + ") is missing.");
  }
  if (!existsSync(join(root, L.eslintConfigDir, "package.json"))) {
    problems.push("Fix: shared package " + L.eslintConfigDir + " (" + L.eslintConfigPackage + ") is missing.");
  }
  if (stack === "nestjs") {
    if (!existsSync(join(root, L.apiContractDir, "package.json"))) {
      problems.push("Fix: backend Turborepo requires workspace package " + L.apiContractDir + " (" + L.apiContractPackage + ").");
    }
    if (!existsSync(join(root, L.apiContractDir, "openapi.json"))) {
      problems.push("Fix: backend contract package must provide " + L.apiContractDir + "/openapi.json.");
    }
  }

  const turboPath = join(root, "turbo.json");
  const turbo = tl_readJson(turboPath);
  if (turbo === undefined) {
    problems.push("Fix: turbo.json is missing or invalid JSON.");
  } else {
    const tasks = (turbo.tasks && typeof turbo.tasks === "object" && !Array.isArray(turbo.tasks)
      ? turbo.tasks
      : {}) as Record<string, Record<string, unknown>>;
    for (const task of L.requiredTurboTasks) {
      if (tasks[task] === undefined && !(task === "typecheck" && tasks["check-types"] !== undefined)) {
        problems.push("Fix: turbo.json is missing required task " + task + ".");
      }
    }
    const buildTask = tasks.build;
    if (buildTask !== undefined) {
      if (!Array.isArray(buildTask.dependsOn) || buildTask.dependsOn.length === 0) {
        problems.push("Fix: turbo.json build task must declare dependsOn.");
      }
      if (!Array.isArray(buildTask.outputs) || buildTask.outputs.length === 0) {
        problems.push("Fix: turbo.json build task must declare outputs.");
      }
    }
  }

  const rootPkg = tl_readJson(join(root, "package.json"));
  if (rootPkg !== undefined) {
    const scripts = (rootPkg.scripts && typeof rootPkg.scripts === "object" ? rootPkg.scripts : {}) as Record<string, unknown>;
    for (const name of L.requiredRootScripts) {
      const cmd = typeof scripts[name] === "string" ? scripts[name] : "";
      const alias = name === "typecheck" && typeof scripts["check-types"] === "string" ? scripts["check-types"] : "";
      if (!/\bturbo\s+run\b/.test(cmd) && !/\bturbo\s+run\b/.test(alias)) {
        problems.push("Fix: root package.json script " + name + " must call turbo run.");
      }
    }
  }

  const configDirs = new Set<string>([L.typescriptConfigDir, L.eslintConfigDir]);
  const workspaces: string[] = [];
  for (const name of apps) workspaces.push(L.appsDir + "/" + name);
  for (const name of tl_subDirs(join(root, L.packagesDir))) {
    const rel = L.packagesDir + "/" + name;
    if (!configDirs.has(rel) && existsSync(join(root, rel, "package.json"))) workspaces.push(rel);
  }
  for (const rel of workspaces) {
    const pkg = tl_readJson(join(root, rel, "package.json"));
    const deps = {
      ...((pkg?.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}) as Record<string, unknown>),
      ...((pkg?.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}) as Record<string, unknown>),
    };
    if (deps[L.typescriptConfigPackage] === undefined) {
      problems.push("Fix: workspace " + rel + " must depend on " + L.typescriptConfigPackage + ".");
    }
    if (deps[L.eslintConfigPackage] === undefined) {
      problems.push("Fix: workspace " + rel + " must depend on " + L.eslintConfigPackage + ".");
    }
    const tsconfig = tl_readJson(join(root, rel, "tsconfig.json"));
    const ext = typeof tsconfig?.extends === "string" ? tsconfig.extends : "";
    if (!ext.startsWith(L.typescriptConfigPackage + "/")) {
      problems.push("Fix: workspace " + rel + "/tsconfig.json must extend " + L.typescriptConfigPackage + ".");
    }
    const eslintFile = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs"]
      .map((name) => join(root, rel, name))
      .find((path) => existsSync(path));
    if (eslintFile === undefined || !readFileSync(eslintFile, "utf8").includes(L.eslintConfigPackage)) {
      problems.push("Fix: workspace " + rel + " must use " + L.eslintConfigPackage + " in its ESLint config.");
    }
  }

  const dockerPath = join(root, "Dockerfile");
  if (existsSync(dockerPath)) {
    const dockerText = readFileSync(dockerPath, "utf8");
    if (!/\bturbo(?:@[^\s]+)?\s+prune\b/.test(dockerText)) {
      problems.push("Fix: Dockerfile must build through " + L.requiredDockerPattern + ".");
    }
  }

  return problems;
}
