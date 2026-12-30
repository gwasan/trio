import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = new URL("./post-deploy-smoke.mjs", import.meta.url).pathname;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "trio-post-deploy-"));
  const template = readFileSync(fileURLToPath(new URL("../../template/app/trio.config.yaml", import.meta.url)), "utf8");
  writeFileSync(join(root, "trio.config.yaml"), template.replace("teams: []", "teams: [alpha, beta]"));
  writeFileSync(join(root, "passwords.json"), JSON.stringify({ alpha: "alpha-pass", beta: "beta-pass" }));
  return root;
}

function runScript(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

function serve(handler) {
  const server = createServer(handler);
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ server, base: "http://127.0.0.1:" + String(server.address().port) })));
}

function backupDir(root) {
  const backup = join(root, "backup");
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "restore.sh"), "#!/bin/sh\necho restored portal image and config >> \"$(dirname \"$0\")/restored.log\"\n");
  chmodSync(join(backup, "restore.sh"), 0o755);
  return backup;
}

test("post-deploy smoke restores the pre-deploy backup when a dry-run chat fails", async () => {
  const root = workspace();
  const backup = backupDir(root);
  const { server, base } = await serve((req, res) => {
    if (req.url?.endsWith("/smoke-chat")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "ENOENT" }));
      return;
    }
    res.writeHead(200, { "content-type": req.url === "/health" ? "application/json" : "text/html" });
    res.end(req.url === "/health" ? JSON.stringify({ status: "ok" }) : "<html><body>ok</body></html>");
  });
  try {
    const run = await runScript([script, "--config", join(root, "trio.config.yaml"), "--base-url", base, "--backup", backup], { encoding: "utf8", env: { ...process.env, TRIO_TEAM_PASSWORDS_FILE: join(root, "passwords.json") } });
    const out = run.stdout + run.stderr;
    assert.notEqual(run.status, 0, out);
    assert.equal(existsSync(join(backup, "restored.log")), true, out);
    assert.match(out, /Restored the pre-deploy backup/);
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test("post-deploy smoke does not restore when every check passes", async () => {
  const root = workspace();
  const backup = backupDir(root);
  const page = "<!doctype html><html><body><main>" + "workspace ".repeat(20) + "</main></body></html>";
  const { server, base } = await serve((req, res) => {
    const url = req.url ?? "";
    if (url.endsWith("/smoke-chat")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ dryRun: true, replied: true, plan: true, charter: false, failed: false }));
      return;
    }
    if (url === "/agent/round-trip") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", reply: "ready" }));
      return;
    }
    if (/^\/team\/[a-z]+$/.test(url)) {
      if (req.headers.authorization !== undefined) {
        res.writeHead(401, { "content-type": "text/html" });
        res.end(page);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page.replace("</main>", "<form><input type=password name=password></form></main>"));
      return;
    }
    if (url.endsWith("/workspace")) {
      res.writeHead(req.headers.authorization !== undefined ? 200 : 401, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": url.includes("health") ? "application/json" : "text/html" });
    res.end(url.includes("health") ? JSON.stringify({ status: "ok" }) : page);
  });
  try {
    const run = await runScript([script, "--config", join(root, "trio.config.yaml"), "--base-url", base, "--backup", backup], { encoding: "utf8", env: { ...process.env, TRIO_TEAM_PASSWORDS_FILE: join(root, "passwords.json") } });
    const out = run.stdout + run.stderr;
    assert.equal(existsSync(join(backup, "restored.log")), false, out);
    if (run.status === 0) assert.match(out, /post-deploy smoke passed/);
    else assert.fail(out);
  } finally {
    server.closeAllConnections(); server.close();
  }
});
