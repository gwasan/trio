import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const root = process.cwd();
const liveFlag = process.argv.includes("--live-provider");
const prompt =
  "Build a mobile-first catalog search web app for customers. Customers search by phone or email and see verified result cards. Include a Dockerfile, automated tests, and a health endpoint.";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function liveKeysPresent() {
  if ((process.env.TRIO_API_KEY ?? "") !== "" && (process.env.TRIO_BASE_URL ?? "") !== "" && (process.env.TRIO_MODEL ?? "") !== "") {
    return true;
  }
  if ((process.env.AWS_ACCESS_KEY_ID ?? "") !== "" && (process.env.AWS_SECRET_ACCESS_KEY ?? "") !== "") return true;
  if ((process.env.TRIO_PROVIDER ?? "") === "bedrock" && (process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "") !== "") {
    return true;
  }
  return false;
}

const generatedApp = {
  summary: "Ship a mobile-first catalog search web app with tests and a Dockerfile.",
  files: {
    "package.json": `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" } }, null, 2)}\n`,
    "server.js": `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta charset=\\"utf-8\\"><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Lookup</title><style>body{margin:0;font-family:sans-serif}main{padding:1rem;max-width:40rem}input,button{font:inherit;max-width:100%}</style></head><body><main><h1>Catalog search</h1><form><label for=\\"q\\">Phone or email</label><input id=\\"q\\" name=\\"q\\"><button type=\\"submit\\">Search</button></form></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
    "tests/health.test.js": `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
    Dockerfile:
      'FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "require(\'http\').get(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\',(r)=>process.exit(r.statusCode===200?0:1)).on(\'error\',()=>process.exit(1))"\nCMD ["node", "server.js"]\n',
  },
};

function engineerManifest() {
  const blocks = Object.entries(generatedApp.files).map(
    ([path, content]) => `<<<FILE: ${path}>>>\n${content.replace(/\n$/, "")}\n<<<END_FILE>>>`,
  );
  return [`SUMMARY: ${generatedApp.summary}`, "TEST_COMMAND: npm test", "DOCKERFILE_PATH: Dockerfile", "", ...blocks].join("\n");
}

function chatReply() {
  return JSON.stringify({
    reply: "Lookup can search contacts by phone or email.",
    diagram: "flowchart LR\nCustomer-->Lookup",
    options: [
      { id: "approve-build", label: "Approve and build", detail: "Recommended. Dispatch Engineer, then Quality Assurance." },
      { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting to narrow or widen the request." },
      { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
    ],
  });
}

function startStub(port) {
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const message = body.messages?.[0]?.content ?? "";
      const text = message.includes("You are the Trio Engineer") ? engineerManifest() : chatReply();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function waitFor(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  fail("Fix: timed out waiting for " + url);
}

function passwordFrom(file, team) {
  const line = readFileSync(file, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`team-${team}-password=`));
  const value = line?.slice(`team-${team}-password=`.length);
  if (value === undefined || value === "") fail("Fix: rehearsal secrets are missing the team password.");
  return value;
}

function run(command, args, cwd, timeout) {
  const ran = spawnSync(command, args, { cwd, encoding: "utf8", timeout, env: { ...process.env, CI: "1" } });
  if (ran.status !== 0) fail(`Fix: ${command} ${args.join(" ")} failed.\n${ran.stdout}\n${ran.stderr}`);
  return `${ran.stdout}\n${ran.stderr}`;
}

const scratch = mkdtempSync(join(tmpdir(), "trio-rehearsal-"));
const checkout = join(scratch, "product");
const secrets = join(scratch, "portal.secret");
const dataDir = join(scratch, "data");
mkdirSync(checkout, { recursive: true });
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(checkout, "README.md"), "rehearsal product\n");
run("git", ["init", "-b", "main"], checkout, 10_000);
run("git", ["config", "user.email", "rehearsal@localhost"], checkout, 10_000);
run("git", ["config", "user.name", "rehearsal"], checkout, 10_000);
run("git", ["add", "."], checkout, 10_000);
run("git", ["commit", "-m", "seed"], checkout, 10_000);

const useLive = liveFlag || liveKeysPresent();
if (liveFlag && !liveKeysPresent()) fail("Fix: --live-provider requires a configured live model key.");

let stub;
const portalPort = await freePort();
const env = {
  ...process.env,
  PORT: String(portalPort),
  TRIO_APP_ROOT: join(root, "template/fixtures/demo"),
  TRIO_DEV_SECRETS: "1",
  TRIO_SECRETS_FILE: secrets,
  TRIO_DATA_DIR: dataDir,
  TRIO_DELIVERY_MODE: "local",
  TRIO_TARGET_ROOT: checkout,
};
if (!useLive) {
  const stubPort = await freePort();
  stub = await startStub(stubPort);
  env.TRIO_PROVIDER = "openai-compatible";
  env.TRIO_BASE_URL = `http://127.0.0.1:${stubPort}/v1`;
  env.TRIO_MODEL = "rehearsal-double";
  env.TRIO_API_KEY = "rehearsal-double";
}

const portal = spawn(process.execPath, ["--experimental-strip-types", "platform/portal/src/server.ts"], {
  cwd: root,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

const team = "payments";
let browser;
try {
  await waitFor(`http://127.0.0.1:${portalPort}/health`, 30_000);
  const password = passwordFrom(secrets, team);
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(msg.text());
  });
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("response", (response) => {
    const url = response.url();
    if (url.startsWith(`http://127.0.0.1:${portalPort}`) && response.status() >= 400) {
      problems.push(`${url} ${response.status()}`);
    }
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${portalPort}/`);
  const home = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (home.scrollWidth > home.innerWidth) fail("Fix: home page overflows at 390x844.");
  await page.goto(`http://127.0.0.1:${portalPort}/team/${team}`);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Open" }).click();
  await page.getByRole("heading", { name: `${team} workspace` }).waitFor();
  const workspace = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (workspace.scrollWidth > workspace.innerWidth) fail("Fix: team page overflows at 390x844.");
  await page.getByLabel("Message").fill(prompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: /Approve and build/ }).first().click();
  await page.getByText(/local stub mode/i).first().waitFor({ timeout: 120_000 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await page.getByRole("button", { name: "Flow Graph", exact: true }).click();
  const customer = page.locator("[data-node='customer']");
  await customer.waitFor();
  const customerBox = await customer.boundingBox();
  const other = page.locator(".gnode").nth(1);
  const otherBox = await other.boundingBox();
  if (customerBox === null || otherBox === null || customerBox.x > otherBox.x) {
    fail("Fix: post-feature flow graph must start with Customer on the left.");
  }
  if (problems.length > 0) fail("Fix: browser errors during rehearsal: " + problems.join("; "));
  if (!existsSync(join(checkout, "package.json"))) fail("Fix: Engineer generation did not write the product.");
  for (let i = 0; i < 3; i += 1) run("npm", ["test"], checkout, 60_000);
  const gateEnv = { ...process.env, CI: "1", NODE_PATH: join(root, "node_modules") };
  const gated = spawnSync("npm", ["run", "gate"], { cwd: checkout, encoding: "utf8", timeout: 90_000, env: gateEnv });
  if (gated.status !== 0) fail(`Fix: npm run gate failed.\n${gated.stdout}\n${gated.stderr}`);
  const docker = spawnSync("docker", ["--version"], { encoding: "utf8" });
  if (docker.status === 0) run("docker", ["build", "-t", "trio-rehearsal:local", "."], checkout, 180_000);
  const productPort = await freePort();
  const child = spawn("npm", ["start"], {
    cwd: checkout,
    env: { ...process.env, PORT: String(productPort) },
    stdio: "ignore",
    detached: true,
  });
  try {
    await waitFor(`http://127.0.0.1:${productPort}/`, 15_000);
    await waitFor(`http://127.0.0.1:${productPort}/health`, 15_000);
  } finally {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }
  }
  console.log("demo-rehearsal: ok");
} finally {
  if (browser !== undefined) await browser.close();
  portal.kill("SIGTERM");
  if (stub !== undefined) stub.close();
  rmSync(scratch, { recursive: true, force: true });
}
