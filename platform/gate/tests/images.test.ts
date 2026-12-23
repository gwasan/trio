import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { imageProblems, imageReferenceProblem, imageToken } from "../src/check-images.ts";
import { repoRoot } from "../src/repo-root.ts";

const root = repoRoot(import.meta.url);

test("the repository pins base images and does not log in to a registry", () => {
  assert.deepEqual(imageProblems(root), []);
});

test("the portal image copies the Bedrock module the workspace model provider imports", () => {
  const dockerfile = readFileSync(join(root, "deploy/Dockerfile"), "utf8");
  assert.match(dockerfile, /COPY template\/app\/deploy\/bedrock\.mjs \.\/template\/app\/deploy\/bedrock\.mjs/);
});

test("a docker.io or unpinned image fails with a Fix message", () => {
  assert.equal(imageToken("${TRIO_PORTAL_IMAGE:-trio-portal:local}"), "trio-portal:local");
  assert.equal(imageReferenceProblem("trio-portal:local"), undefined);
  assert.equal(imageReferenceProblem("scratch"), undefined);
  const hub = imageReferenceProblem("caddy:2.11.9");
  assert.match(hub ?? "", /^image caddy:2\.11\.9 is a docker\.io reference/);
  const bare = imageReferenceProblem("otel/opentelemetry-collector:0.167.0");
  assert.match(bare ?? "", /docker\.io reference/);
  const named = imageReferenceProblem("docker.io/library/node:22-bookworm-slim@sha256:" + "a".repeat(64));
  assert.match(named ?? "", /docker\.io reference/);
  assert.equal(named?.includes("a".repeat(64)), true);
  const open = imageReferenceProblem("public.ecr.aws/docker/library/node:22-bookworm-slim");
  assert.match(open ?? "", /not pinned by digest/);
  assert.equal(
    imageReferenceProblem(
      "public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070",
    ),
    undefined,
  );
  const other = imageReferenceProblem("quay.io/org/app:1@sha256:" + "b".repeat(64));
  assert.match(other ?? "", /not a no-login mirror/);
});
