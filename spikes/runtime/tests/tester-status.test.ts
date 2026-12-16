import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { postTesterStatus, reportTesterVerdict } from "../src/tester-status.js";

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
      evidenceUrl: "screens/payments/refund.png",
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
    assert.equal(fail.target_url, `https://github.com/gwasan/trio/blob/${commit}/screens/payments/refund.png`);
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
    await reportTesterVerdict({
      repository: "gwasan/trio",
      commit,
      verdict: "fail",
      evidence: "https://example.com/evidence/run",
    });
    assert.equal(stub.requests.length, 2);
    process.env.CI = "true";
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
