import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig, modelNames, passwordTeams } from "./read-config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const configText = readFileSync(join(root, "trio.config.yaml"), "utf8");
const baseText = readFileSync(join(root, "config/base.yaml"), "utf8");

const ladder = [
  "openai.gpt-oss-20b-1:0",
  "qwen.qwen3-coder-30b-a3b-v1:0",
  "openai.gpt-oss-120b-1:0",
];

test("trio.config.yaml matches the platform config and the deploy defaults", () => {
  const config = loadConfig(configText);
  assert.equal(config.app_name, "trio");
  assert.equal(config.region, "ap-southeast-2");
  assert.equal(config.instance_type, "t4g.medium");
  assert.equal(config.architecture, "arm64");
  assert.equal(config.root_volume_gb, 30);
  assert.equal(config.hostname_service, "sslip.io");
  assert.equal(config.hostname, "");
  assert.equal(config.budget_enabled, false);
  assert.equal(config.ssh_cidr, "");
  assert.equal(config.budget_usd, 50);
  assert.equal(config.auto_stop, "cron(0 13 * * ? *)");
  assert.equal(config.budget_email, "");
  assert.equal(configText.includes("@"), false);
  assert.equal(config.subnet_id, "");
  assert.equal(config.acme_email, "");
  assert.deepEqual(config.model_ids, ladder);
  assert.deepEqual(config.model_ids, modelNames(baseText));
  assert.deepEqual(config.teams, passwordTeams(baseText));
  assert.equal(config.git_url, "https://github.com/gwasan/trio.git");
  assert.equal(config.git_ref, "main");
});

test("a credential in the git URL is rejected", () => {
  const bad = configText.replace(
    "url: https://github.com/gwasan/trio.git",
    "url: https://user:token@github.com/gwasan/trio.git",
  );
  assert.throws(() => loadConfig(bad), /Fix:/);
});

test("a committed key is rejected", () => {
  assert.throws(() => loadConfig(`${configText}\n# AKIA${"A".repeat(16)}\n`), /Fix:/);
});

function replaceConfig(from, to) {
  assert.notEqual(configText.includes(from), false, from);
  return configText.replace(from, to);
}

test("a missing config file names the fix", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-missing-"));
  const missing = join(dir, "trio.config.yaml");
  try {
    const result = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "read-config.mjs"), missing], {
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Fix: .+ does not exist/);
    assert.doesNotMatch(result.stderr, /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty auto_stop disables the nightly stop", () => {
  const off = replaceConfig('auto_stop: "cron(0 13 * * ? *)"', 'auto_stop: ""');
  assert.equal(loadConfig(off).auto_stop, "");
});

test("a budget email comes from config and a non-address is rejected", () => {
  const address = ["budget-alert", "example.com"].join("@");
  const withEmail = replaceConfig('budget_email: ""', `budget_email: "${address}"`);
  assert.equal(loadConfig(withEmail).budget_email, address);
  assert.throws(() => loadConfig(replaceConfig('budget_email: ""', "budget_email: not-an-email")), /Fix:/);
});

test("dns without a hostname is rejected", () => {
  const bad = replaceConfig("hostname_service: sslip.io", "hostname_service: dns");
  assert.throws(() => loadConfig(bad), /Fix:/);
});
