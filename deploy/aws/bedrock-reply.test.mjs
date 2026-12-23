import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { startAgent } from "../../template/app/deploy/agent.mjs";
import { converse, visibleReplyText } from "../../template/app/deploy/bedrock.mjs";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "SESSIONTOKENEXAMPLE",
};

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  };
}

function converseWith(message, responseBody, capture) {
  return converse({
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
    message,
    credentials,
    now: new Date("2026-12-17T00:00:00.000Z"),
    fetchImpl: async (_url, init) => {
      if (capture !== undefined) capture.body = JSON.parse(String(init.body));
      return jsonResponse(responseBody);
    },
  });
}

test("visibleReplyText reads a text-only Converse block", () => {
  assert.equal(visibleReplyText({ output: { message: { content: [{ text: "ready" }] } } }), "ready");
});

test("visibleReplyText skips reasoning blocks and keeps the later text", () => {
  const parsed = {
    output: {
      message: {
        content: [
          { reasoningContent: { reasoningText: { text: "The user asked for a greeting." } } },
          { text: "Hello from the payments team." },
        ],
      },
    },
  };
  assert.equal(visibleReplyText(parsed), "Hello from the payments team.");
});

test("visibleReplyText strips reasoning tags that gpt-oss can place in text", () => {
  const parsed = {
    output: {
      message: {
        content: [{ text: "<reasoning>plan the greeting</reasoning>\nHello from the payments team." }],
      },
    },
  };
  assert.equal(visibleReplyText(parsed), "Hello from the payments team.");
});

test("visibleReplyText joins several text blocks and ignores empty ones", () => {
  const parsed = {
    output: {
      message: {
        content: [{ text: "Hello " }, { reasoningContent: { reasoningText: { text: "skip" } } }, { text: "there." }],
      },
    },
  };
  assert.equal(visibleReplyText(parsed), "Hello there.");
});

test("a default round-trip message returns the model text", async () => {
  const capture = {};
  const reply = await converseWith("Reply with the word ready.", {
    output: { message: { content: [{ text: "ready" }] } },
    stopReason: "end_turn",
  }, capture);
  assert.equal(reply, "ready");
  assert.equal(capture.body.messages[0].content[0].text, "Reply with the word ready.");
  assert.equal(capture.body.inferenceConfig.maxTokens >= 256, true);
});

test("a custom round-trip message is sent unchanged and the text reply is returned", async () => {
  const capture = {};
  const reply = await converseWith(
    "Say hello from the payments team.",
    {
      output: {
        message: {
          content: [
            { reasoningContent: { reasoningText: { text: "They asked me to say hello." } } },
            { text: "Hello from the payments team." },
          ],
        },
      },
      stopReason: "end_turn",
    },
    capture,
  );
  assert.equal(reply, "Hello from the payments team.");
  assert.equal(capture.body.messages[0].content[0].text, "Say hello from the payments team.");
  assert.equal(capture.body.inferenceConfig.maxTokens >= 256, true);
});

test("a reasoning-only Converse reply is refused with the stop reason", async () => {
  await assert.rejects(
    () =>
      converseWith("Say hello from the payments team.", {
        output: {
          message: {
            content: [{ reasoningContent: { reasoningText: { text: "Need more tokens." } } }],
          },
        },
        stopReason: "max_tokens",
      }),
    (error) => {
      assert.equal(error instanceof Error, true);
      assert.match(error.message, /Fix: Bedrock returned no text/);
      assert.match(error.message, /max_tokens/);
      return true;
    },
  );
});

test("POST /agent/round-trip accepts the default body and a custom message", async () => {
  const seen = [];
  const server = startAgent(0, {
    host: "127.0.0.1",
    converse: async (message) => {
      seen.push(message);
      return message === "Reply with the word ready." ? "ready" : `echo:${message}`;
    },
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    const empty = await fetch(`http://127.0.0.1:${port}/agent/round-trip`, { method: "POST" });
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { status: "ok", reply: "ready" });
    const custom = await fetch(`http://127.0.0.1:${port}/agent/round-trip`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Say hello from the payments team." }),
    });
    assert.equal(custom.status, 200);
    assert.deepEqual(await custom.json(), {
      status: "ok",
      reply: "echo:Say hello from the payments team.",
    });
    assert.deepEqual(seen, ["Reply with the word ready.", "Say hello from the payments team."]);
  } finally {
    server.close();
  }
});
