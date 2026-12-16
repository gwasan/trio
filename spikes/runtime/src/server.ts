import { createServer, type AddressInfo, type IncomingMessage, type ServerResponse } from "./scheduler.js";

import type { ChiefRuntime, WakeEvent } from "./chief/runtime.js";
import { parseGithubWebhook, verifyGithubSignature } from "./github.js";
import { startTelemetry } from "./telemetry.js";

export interface EventServer {
  port: number;
  close(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(payload);
}

/**
 * HTTP entry for chat and GitHub. It waits for a request. It does not poll.
 */
export async function startEventServer(runtime: ChiefRuntime, secret: string): Promise<EventServer> {
  await startTelemetry();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST") {
        send(response, 405, { error: "POST only" });
        return;
      }
      const body = await readBody(request);
      const chat = /^\/team\/([a-z][a-z0-9-]*)\/chat$/.exec(url.pathname);
      if (chat) {
        const team = chat[1] ?? "";
        if (team !== runtime.team) {
          send(response, 404, { error: "wrong team" });
          return;
        }
        const parsed = JSON.parse(body.toString("utf8")) as { id?: string; text?: string };
        if (!parsed.id || !parsed.text) {
          send(response, 400, { error: "chat needs id and text" });
          return;
        }
        const event: WakeEvent = { id: parsed.id, kind: "chat", team, text: parsed.text };
        send(response, 202, await runtime.accept(event));
        return;
      }
      if (url.pathname === "/events/github") {
        const signature = request.headers["x-hub-signature-256"];
        const header = Array.isArray(signature) ? signature[0] : signature;
        if (!verifyGithubSignature(body, header, secret)) {
          send(response, 401, { error: "bad signature" });
          return;
        }
        const delivery = request.headers["x-github-delivery"];
        const deliveryId = Array.isArray(delivery) ? delivery[0] : delivery;
        if (!deliveryId) {
          send(response, 400, { error: "missing delivery id" });
          return;
        }
        const effect = parseGithubWebhook(JSON.parse(body.toString("utf8")) as unknown);
        if (!effect || effect.team !== runtime.team) {
          send(response, 202, { accepted: false, ignored: true });
          return;
        }
        const result = await runtime.accept({
          id: deliveryId,
          kind: "github",
          team: effect.team,
          identifier: effect.identifier,
          trigger: effect.trigger,
        });
        send(response, result.error && !result.accepted ? 422 : 202, result);
        return;
      }
      if (url.pathname === "/events/agent") {
        const parsed = JSON.parse(body.toString("utf8")) as {
          identifier?: string;
          branch?: string;
          pullRequest?: string;
          commit?: string;
          usage?: { inputTokens: number; outputTokens: number };
        };
        if (!parsed.identifier || !parsed.branch || !parsed.pullRequest || !parsed.commit) {
          send(response, 400, { error: "engineer report needs identifier, branch, pullRequest, and commit" });
          return;
        }
        runtime.completeEngineerReport(
          {
            branch: parsed.branch,
            pullRequest: parsed.pullRequest,
            commit: parsed.commit,
            usage: parsed.usage,
          },
          parsed.identifier,
        );
        send(response, 202, { accepted: true });
        return;
      }
      send(response, 404, { error: "not found" });
    } catch (error) {
      send(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      runtime.setReportBaseUrl(`http://127.0.0.1:${address.port}`);
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}
