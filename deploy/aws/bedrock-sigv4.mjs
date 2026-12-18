import { createHash, createHmac } from "node:crypto";

const sha256 = (data) => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data, "utf8").digest();

export function encodeSegment(segment) {
  return encodeURIComponent(segment);
}

export function referenceSignature(options) {
  const { region, modelId, body, credentials, now, doubleEncode, blankLineBeforeSignedHeaders } = options;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const dateStamp = stamp.slice(0, 8);
  const host = "bedrock-runtime." + region + ".amazonaws.com";
  let path = "/model/" + encodeSegment(modelId) + "/converse";
  if (doubleEncode) path = path.split("/").map(encodeSegment).join("/");
  const payloadHash = sha256(body);
  const headers = [
    ["content-type", "application/json"],
    ["host", host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", stamp],
  ];
  if (credentials.sessionToken) headers.push(["x-amz-security-token", credentials.sessionToken]);
  headers.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const canonical = [
    "POST",
    path,
    "",
    ...headers.map(([name, value]) => name + ":" + value),
    ...(blankLineBeforeSignedHeaders ? [""] : []),
    headers.map(([name]) => name).join(";"),
    payloadHash,
  ].join("\n");
  const scope = dateStamp + "/" + region + "/bedrock/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
  let key = hmac("AWS4" + credentials.secretAccessKey, dateStamp);
  key = hmac(key, region);
  key = hmac(key, "bedrock");
  key = hmac(key, "aws4_request");
  return createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
}

export function signatureOf(signed) {
  return signed.headers.authorization.split("Signature=")[1];
}

export const FIXED_VECTOR = {
  region: "ap-southeast-2",
  modelId: "openai.gpt-oss-20b-1:0",
  body: JSON.stringify({ messages: [{ role: "user", content: [{ text: "hello" }] }] }),
  now: new Date("2026-12-17T00:00:00.000Z"),
  credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
  signature: "0f13f6ef6f23e1ab395f6e90b2223415ce1dded0d945370fdf9628308510c348",
  sessionSignature: "103de9d50060e0e7bdbddd106e61d5015280d86f7c3656d5bb573652549f6fdf",
};
