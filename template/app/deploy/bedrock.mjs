import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function signingKey(secret, dateStamp, region, service) {
  const dateKey = hmac(`AWS4${secret}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, "aws4_request");
}

export function redact(text, secrets = []) {
  let out = String(text);
  const list = secrets.filter((item) => typeof item === "string" && item.length >= 6);
  list.sort((left, right) => right.length - left.length);
  for (const secret of list) out = out.split(secret).join("[redacted]");
  return out
    .replace(/A[KS]IA[0-9A-Z]{16}/g, "[redacted]")
    .replace(/ghp_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]");
}

function encodePath(pathname) {
  return pathname
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function amzDate(now) {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function signBedrockRequest({ region, modelId, body, credentials, now }) {
  if (typeof credentials?.accessKeyId !== "string" || credentials.accessKeyId === "") {
    throw new Error("Fix: the instance role did not provide credentials.");
  }
  if (typeof credentials.secretAccessKey !== "string" || credentials.secretAccessKey === "") {
    throw new Error("Fix: the instance role did not provide credentials.");
  }
  const stamp = amzDate(now);
  const dateStamp = stamp.slice(0, 8);
  const host = `bedrock-runtime.${region}.amazonaws.com`;
  const path = encodePath(`/model/${modelId}/converse`);
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const payloadHash = sha256Hex(payload);
  const headers = {
    "content-type": "application/json",
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
  };
  if (typeof credentials.sessionToken === "string" && credentials.sessionToken !== "") {
    headers["x-amz-security-token"] = credentials.sessionToken;
  }
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name].trim()}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalPath = encodePath(path);
  const canonical = `POST\n${canonicalPath}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${region}/bedrock/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${sha256Hex(canonical)}`;
  const signature = createHmac("sha256", signingKey(credentials.secretAccessKey, dateStamp, region, "bedrock"))
    .update(stringToSign, "utf8")
    .digest("hex");
  const requestHeaders = {
    "content-type": "application/json",
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (headers["x-amz-security-token"] !== undefined) {
    requestHeaders["x-amz-security-token"] = headers["x-amz-security-token"];
  }
  return {
    url: `https://${host}${path}`,
    method: "POST",
    headers: requestHeaders,
    body: payload,
  };
}

function safeMessage(error, secrets) {
  const raw = error instanceof Error ? error.message : "request failed";
  return redact(raw, secrets);
}

function stripReasoningTags(text) {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").replace(/<reasoning>[\s\S]*$/gi, "");
}

/** Visible assistant text from a Converse response. Reasoning blocks are not the reply. */
export function visibleReplyText(parsed) {
  const content = parsed?.output?.message?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part?.text === "string" ? stripReasoningTags(part.text) : ""))
    .join("")
    .trim();
}

export async function converseDetailed({ region, modelId, message, credentials, fetchImpl, now, maxTokens, timeoutMs }) {
  const secrets = [credentials?.secretAccessKey, credentials?.sessionToken].filter(
    (item) => typeof item === "string" && item !== "",
  );
  const body = JSON.stringify({
    messages: [{ role: "user", content: [{ text: message }] }],
    inferenceConfig: { maxTokens: Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 512, temperature: 0 },
  });
  let signed;
  try {
    signed = signBedrockRequest({
      region,
      modelId,
      body,
      credentials,
      now: now ?? new Date(),
    });
  } catch (error) {
    throw new Error(safeMessage(error, secrets));
  }
  let response;
  try {
    response = await fetchImpl(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000),
    });
  } catch (error) {
    throw new Error(`Fix: Bedrock did not answer. ${safeMessage(error, secrets)}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.message === "string") detail = parsed.message.slice(0, 300);
    } catch {
      detail = "";
    }
    const suffix = detail === "" ? "" : ` ${redact(detail, secrets)}`;
    throw new Error(`Fix: Bedrock returned ${response.status}.${suffix}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Fix: Bedrock returned a response that was not JSON.");
  }
  const text = visibleReplyText(parsed);
  if (text === "") {
    const stop = typeof parsed?.stopReason === "string" && parsed.stopReason !== "" ? ` (${parsed.stopReason})` : "";
    throw new Error(`Fix: Bedrock returned no text.${stop}`);
  }
  const stopReason = typeof parsed?.stopReason === "string" ? parsed.stopReason : "";
  return { text, stopReason };
}


function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BEDROCK_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

export function bedrockToolUseName(name) {
  return typeof name === "string" && BEDROCK_TOOL_NAME.test(name) ? name : "invalid_tool";
}

function bedrockMessages(messages) {
  return messages.map((message) => {
    const content = [];
    if (message.role === "assistant") {
      if (typeof message.text === "string" && message.text !== "") content.push({ text: message.text });
      for (const call of message.toolCalls ?? []) {
        content.push({ toolUse: { toolUseId: call.id, name: bedrockToolUseName(call.name), input: call.input ?? {} } });
      }
    } else {
      for (const result of message.toolResults ?? []) {
        content.push({
          toolResult: {
            toolUseId: result.toolCallId,
            content: [{ text: String(result.content ?? "") }],
            ...(result.isError === true ? { status: "error" } : {}),
          },
        });
      }
      if (typeof message.text === "string" && message.text !== "") content.push({ text: message.text });
    }
    if (content.length === 0) content.push({ text: " " });
    return { role: message.role === "assistant" ? "assistant" : "user", content };
  });
}

function bedrockToolCalls(parsed) {
  const content = parsed?.output?.message?.content;
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const part of content) {
    const use = part?.toolUse;
    if (!isRecord(use) || typeof use.name !== "string") continue;
    const id = typeof use.toolUseId === "string" && use.toolUseId !== "" ? use.toolUseId : `call_${calls.length + 1}`;
    let input = use.input;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = {};
      }
    }
    calls.push({ id, name: use.name, input: isRecord(input) ? input : {} });
  }
  return calls;
}

async function sendConverse({ region, modelId, body, credentials, fetchImpl, now, timeoutMs }) {
  const secrets = [credentials?.secretAccessKey, credentials?.sessionToken].filter(
    (item) => typeof item === "string" && item !== "",
  );
  let signed;
  try {
    signed = signBedrockRequest({
      region,
      modelId,
      body,
      credentials,
      now: now ?? new Date(),
    });
  } catch (error) {
    throw new Error(safeMessage(error, secrets));
  }
  let response;
  try {
    response = await fetchImpl(signed.url, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000),
    });
  } catch (error) {
    throw new Error(`Fix: Bedrock did not answer. ${safeMessage(error, secrets)}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.message === "string") detail = parsed.message.slice(0, 300);
    } catch {
      detail = "";
    }
    const suffix = detail === "" ? "" : ` ${redact(detail, secrets)}`;
    throw new Error(`Fix: Bedrock returned ${response.status}.${suffix}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Fix: Bedrock returned a response that was not JSON.");
  }
}

export async function converseTools({
  region,
  modelId,
  messages,
  system,
  tools,
  credentials,
  fetchImpl,
  now,
  maxTokens,
  timeoutMs,
}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Fix: the conversation must contain at least one message.");
  }
  const payload = {
    messages: bedrockMessages(messages),
    inferenceConfig: { maxTokens: Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 512, temperature: 0 },
  };
  if (typeof system === "string" && system.trim() !== "") payload.system = [{ text: system }];
  if (Array.isArray(tools) && tools.length > 0) {
    payload.toolConfig = {
      tools: tools.map((tool) => ({
        toolSpec: {
          name: tool.name,
          description: tool.description,
          inputSchema: { json: tool.parameters ?? { type: "object", properties: {} } },
        },
      })),
    };
  }
  const parsed = await sendConverse({
    region,
    modelId,
    body: JSON.stringify(payload),
    credentials,
    fetchImpl,
    now,
    timeoutMs,
  });
  const text = visibleReplyText(parsed);
  const toolCalls = bedrockToolCalls(parsed);
  const stopReason = typeof parsed?.stopReason === "string" ? parsed.stopReason : "";
  if (text === "" && toolCalls.length === 0) {
    const stop = stopReason === "" ? "" : ` (${stopReason})`;
    throw new Error(`Fix: Bedrock returned no text.${stop}`);
  }
  return { text, toolCalls, stopReason };
}

export async function converse(args) {
  return (await converseDetailed(args)).text;
}

function credentialsFromEnv(env) {
  const accessKeyId = env.AWS_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY ?? "";
  if (accessKeyId === "" || secretAccessKey === "") return undefined;
  const sessionToken = env.AWS_SESSION_TOKEN ?? "";
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken === "" ? {} : { sessionToken }),
  };
}

function credentialsFromSharedFile(env) {
  const file = env.AWS_SHARED_CREDENTIALS_FILE || join(env.HOME || homedir(), ".aws", "credentials");
  if (!existsSync(file)) return undefined;
  const profile = env.AWS_PROFILE || env.AWS_DEFAULT_PROFILE || "default";
  const text = readFileSync(file, "utf8");
  let current = "";
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section?.[1] !== undefined) {
      current = section[1];
      continue;
    }
    if (current !== profile) continue;
    const split = line.indexOf("=");
    if (split < 0) continue;
    values[line.slice(0, split).trim()] = line.slice(split + 1).trim();
  }
  const accessKeyId = values.aws_access_key_id ?? "";
  const secretAccessKey = values.aws_secret_access_key ?? "";
  if (accessKeyId === "" || secretAccessKey === "") return undefined;
  const sessionToken = values.aws_session_token ?? "";
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken === "" ? {} : { sessionToken }),
  };
}

export async function credentialsFromDefaultChain(fetchImpl, env = process.env) {
  return credentialsFromEnv(env) ?? credentialsFromSharedFile(env) ?? (await credentialsFromImds(fetchImpl));
}

const IMDS_TIMEOUT_MS = 2000;

export async function credentialsFromImds(fetchImpl) {
  const fail = "Fix: the instance role credentials could not be read.";
  let tokenResponse;
  try {
    tokenResponse = await fetchImpl("http://169.254.169.254/latest/api/token", {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(IMDS_TIMEOUT_MS),
    });
  } catch {
    throw new Error(fail);
  }
  if (!tokenResponse.ok) throw new Error(fail);
  const token = (await tokenResponse.text()).trim();
  if (token === "") throw new Error(fail);
  let roleResponse;
  try {
    roleResponse = await fetchImpl("http://169.254.169.254/latest/meta-data/iam/security-credentials/", {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(IMDS_TIMEOUT_MS),
    });
  } catch {
    throw new Error(fail);
  }
  if (!roleResponse.ok) throw new Error(fail);
  const roleName = (await roleResponse.text()).split("\n")[0]?.trim() ?? "";
  if (!/^[A-Za-z0-9+=,.@_-]{1,128}$/.test(roleName)) throw new Error(fail);
  let credResponse;
  try {
    credResponse = await fetchImpl(`http://169.254.169.254/latest/meta-data/iam/security-credentials/${roleName}`, {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(IMDS_TIMEOUT_MS),
    });
  } catch {
    throw new Error(fail);
  }
  if (!credResponse.ok) throw new Error(fail);
  let body;
  try {
    body = await credResponse.json();
  } catch {
    throw new Error(fail);
  }
  if (
    body?.Code !== "Success" ||
    typeof body.AccessKeyId !== "string" ||
    typeof body.SecretAccessKey !== "string" ||
    typeof body.Token !== "string" ||
    body.AccessKeyId === "" ||
    body.SecretAccessKey === "" ||
    body.Token === ""
  ) {
    throw new Error(fail);
  }
  return {
    accessKeyId: body.AccessKeyId,
    secretAccessKey: body.SecretAccessKey,
    sessionToken: body.Token,
  };
}
