import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { loadCatalog } from "../src/catalog.ts";
import { runMeasurement } from "../src/measure.ts";
import { fixtureModel, type ModelClient } from "../src/model.ts";
import { catalogFile } from "../src/paths.ts";

const catalog = loadCatalog(catalogFile());

test("the fixture measurement scores every catalog request", async () => {
  const measurement = await runMeasurement({
    catalog,
    repeats: 7,
    model: fixtureModel(catalog),
    live: false,
    reason: "fixture",
  });
  assert.equal(measurement.mode, "fixture");
  assert.equal(measurement.live, false);
  assert.equal(measurement.requests, 21);
  assert.equal(measurement.correct, 21);
  assert.equal(measurement.rate, 1);
});

test("a model that picks the wrong component is not counted as correct", async () => {
  const wrong: ModelClient = { async pick() { return "Chart"; } };
  const measurement = await runMeasurement({
    catalog,
    repeats: 7,
    model: wrong,
    live: false,
    reason: "fixture",
  });
  assert.equal(measurement.requests, 21);
  assert.equal(measurement.correct, 0);
  assert.equal(measurement.rate, 0);
});

test("the measurement script reports the fixture mode when no model key is set", () => {
  const env = { ...process.env };
  delete env.TRIO_API_KEY;
  delete env.TRIO_API_KEY_ENV;
  delete env.TRIO_BASE_URL;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "platform/graphical-answers/src/measure.ts"], {
    cwd: repoRoot(import.meta.url),
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { mode: string; live: boolean; requests: number; correct: number; rate: number; reason: string };
  assert.equal(report.mode, "fixture");
  assert.equal(report.live, false);
  assert.equal(report.requests, 21);
  assert.equal(report.correct, 21);
  assert.equal(report.rate, 1);
  assert.match(report.reason, /Live measurement was not run/);
});
