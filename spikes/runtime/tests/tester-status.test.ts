import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import { engineerResult, startContractServer, testerResult } from "../src/a2a/stub-server.js";
import { ChiefRuntime } from "../src/chief/runtime.js";
import { loadConfig } from "../src/config.js";
import { SqliteTeamMemory } from "../src/memory.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import { startEventServer } from "../src/server.js";
import { postTesterStatus, reportTesterVerdict } from "../src/tester-status.js";

setLogger(null);

const commit = "abc123def456abc123def456abc123def456abc1";

function listen(): Promise<{ url: string; close: () => Promise<void>; requests: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] }> {
  const requests: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

test("the tester posts a tester status through the GitHub statuses API", async () => {
  const stub = await listen();
  try {
    await postTesterStatus({
      apiBase: stub.url,
      repository: "gwasan/trio",
      commit,
      verdict: "pass",
      evidenceUrl: "https://example.com/evidence/run",
      token: "test-token",
    });
    await postTesterStatus({
      apiBase: stub.url,
      repository: "gwasan/trio",
      commit,
      verdict: "fail",
      evidenceUrl: "apps/payments/web/refund.png",
      token: "test-token",
    });
    assert.equal(stub.requests.length, 2);
    assert.equal(stub.requests[0]?.url, `/repos/gwasan/trio/statuses/${commit}`);
    assert.equal(stub.requests[0]?.headers.authorization, "Bearer test-token");
    const pass = JSON.parse(stub.requests[0]?.body ?? "{}") as { state: string; context: string; target_url: string };
    assert.equal(pass.state, "success");
    assert.equal(pass.context, "tester");
    assert.equal(pass.target_url, "https://example.com/evidence/run");
    const fail = JSON.parse(stub.requests[1]?.body ?? "{}") as { state: string; context: string; target_url: string };
    assert.equal(fail.state, "failure");
    assert.equal(fail.context, "tester");
    assert.equal(fail.target_url, `https://github.com/gwasan/trio/blob/${commit}/apps/payments/web/refund.png`);
    const text = JSON.stringify(stub.requests);
    assert.equal(text.includes("test-token") && (stub.requests[0]?.body ?? "").includes("test-token"), false);
  } finally {
    await stub.close();
  }
});

test("the tester status uses the runtime token when one is passed through", async () => {
  const stub = await listen();
  const savedGh = process.env.GH_TOKEN;
  const savedGithub = process.env.GITHUB_TOKEN;
  const savedCi = process.env.CI;
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.CI;
  try {
    await reportTesterVerdict({
      apiBase: stub.url,
      repository: "gwasan/trio",
      commit,
      verdict: "pass",
      evidence: "https://example.com/evidence/run",
      token: "runtime-token",
    });
    assert.equal(stub.requests[0]?.headers.authorization, "Bearer runtime-token");
    process.env.GH_TOKEN = "env-token";
    await reportTesterVerdict({
      apiBase: stub.url,
      repository: "gwasan/trio",
      commit,
      verdict: "fail",
      evidence: "https://example.com/evidence/run",
    });
    assert.equal(stub.requests[1]?.headers.authorization, "Bearer env-token");
    const fail = JSON.parse(stub.requests[1]?.body ?? "{}") as { state: string; context: string };
    assert.equal(fail.state, "failure");
    assert.equal(fail.context, "tester");
    delete process.env.GH_TOKEN;
    delete process.env.CI;
    await assert.rejects(
      () =>
        reportTesterVerdict({
          repository: "gwasan/trio",
          commit,
          verdict: "fail",
          evidence: "https://example.com/evidence/run",
        }),
      /Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN\./,
    );
    process.env.GH_TOKEN = "   ";
    await assert.rejects(
      () =>
        reportTesterVerdict({
          repository: "gwasan/trio",
          commit,
          verdict: "fail",
          evidence: "https://example.com/evidence/run",
        }),
      /Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN\./,
    );
    process.env.CI = "true";
    delete process.env.GH_TOKEN;
    await assert.rejects(
      () =>
        reportTesterVerdict({
          repository: "gwasan/trio",
          commit,
          verdict: "fail",
          evidence: "https://example.com/evidence/run",
        }),
      /Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN\./,
    );
    assert.equal(stub.requests.length, 2);
  } finally {
    if (savedGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedGh;
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithub;
    if (savedCi === undefined) delete process.env.CI;
    else process.env.CI = savedCi;
    await stub.close();
  }
});

test("the chief runtime errors on a missing, empty, or invalid token without printing it", async () => {
  const secret = "rejected-status-token";
  const savedGh = process.env.GH_TOKEN;
  const savedGithub = process.env.GITHUB_TOKEN;
  const savedApi = process.env.GITHUB_API_URL;
  const notes: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...args: unknown[]) => {
    notes.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    notes.push(args.map(String).join(" "));
  };
  const configDir = fileURLToPath(new URL("../../config", import.meta.url));
  const webhook = "test-webhook-secret";
  const sign = (body: string) => "sha256=" + createHmac("sha256", webhook).update(body).digest("hex");

  async function gatePass(): Promise<{ status: number; error: string }> {
    const config = loadConfig(configDir, "payments");
    const workRoot = mkdtempSync(path.join(tmpdir(), "trio-status-"));
    const memory = new SqliteTeamMemory(path.join(workRoot, "memory.db"));
    const sequence = { n: 0 };
    const engineer = await startContractServer({
      name: "engineer",
      description: "Stub engineer",
      skill: "build",
      requests: [],
      handle: (input) => engineerResult(input, sequence, { team: "payments", repository: "gwasan/trio" }),
    });
    const tester = await startContractServer({
      name: "tester",
      description: "Stub tester",
      skill: "test",
      requests: [],
      handle: (input) => testerResult(input, "pass", () => path.join(workRoot, "evidence.txt")),
    });
    const runtime = new ChiefRuntime({
      config,
      memory,
      bedrock: new ScriptedBedrockClient(chiefDraftResponse),
      workRoot,
      engineerCardUrl: engineer.url,
      testerCardUrl: tester.url,
      now: () => new Date("2026-12-16T03:00:00Z"),
      sleep: async () => undefined,
      schedule: () => ({ cancel() {} }),
      runGate: async () => ({ ok: true, log: "", defer: true }),
    });
    const server = await startEventServer(runtime, webhook);
    const post = async (pathname: string, payload: unknown, delivery?: string) => {
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (delivery !== undefined) {
        headers["x-hub-signature-256"] = sign(body);
        headers["x-github-delivery"] = delivery;
      }
      const response = await fetch(`http://127.0.0.1:${server.port}${pathname}`, { method: "POST", headers, body });
      const parsed = (await response.json()) as { error?: string };
      return { status: response.status, error: parsed.error ?? "" };
    };
    try {
      await post("/team/payments/chat", { id: "chat-status", text: "Show the fare" });
      const item = runtime.currentItem();
      assert.ok(item);
      await post(
        "/events/github",
        { action: "closed", pull_request: { merged: true, head: { ref: `spec/payments/${item.identifier}` } } },
        "merge-status",
      );
      return await post(
        "/events/github",
        {
          action: "completed",
          check_run: {
            name: "gate",
            conclusion: "success",
            pull_requests: [{ head: { ref: `work/payments/${item.identifier}` } }],
          },
        },
        "gate-status",
      );
    } finally {
      runtime.stop();
      await server.close();
      await engineer.close();
      await tester.close();
      memory.close();
    }
  }

  try {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_API_URL;
    const missing = await gatePass();
    assert.equal(missing.status, 500);
    assert.match(missing.error, /Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN\./);

    process.env.GH_TOKEN = "";
    const empty = await gatePass();
    assert.equal(empty.status, 500);
    assert.match(empty.error, /Fix: the tester status needs GH_TOKEN or GITHUB_TOKEN\./);

    const rejector = createServer((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end("{}");
    });
    await new Promise<void>((resolve) => {
      rejector.listen(0, "127.0.0.1", () => resolve());
    });
    const address = rejector.address() as AddressInfo;
    process.env.GH_TOKEN = secret;
    process.env.GITHUB_API_URL = `http://127.0.0.1:${address.port}`;
    try {
      const invalid = await gatePass();
      assert.equal(invalid.status, 500);
      assert.match(invalid.error, /Fix:/);
      const printed = `${invalid.error}\n${notes.join("\n")}`;
      assert.equal(printed.includes(secret), false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        rejector.close((error) => (error ? reject(error) : resolve()));
      });
    }
  } finally {
    console.log = log;
    console.error = err;
    if (savedGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedGh;
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithub;
    if (savedApi === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = savedApi;
  }
});
