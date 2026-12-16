import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

test("the collector stays out of Compose unless the otel profile is selected", () => {
  const document = parse(readFileSync(join(root, "deploy/compose.yaml"), "utf8")) as {
    services: Record<string, { profiles?: string[] }>;
  };
  const selected = (profiles: readonly string[]): string[] =>
    Object.entries(document.services)
      .filter(([, service]) => {
        const required = service.profiles ?? [];
        return required.length === 0 || required.some((profile) => profiles.includes(profile));
      })
      .map(([name]) => name);
  assert.equal(selected([]).includes("otel-collector"), false);
  assert.equal(selected(["otel"]).includes("otel-collector"), true);
  const makefile = readFileSync(join(root, "Makefile"), "utf8");
  assert.match(makefile, /docker compose -f deploy\/compose\.yaml up --build --wait/);
  assert.equal(makefile.includes("--profile"), false);
});
