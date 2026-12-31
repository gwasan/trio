import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    const run = await runScript([script, "--config", join(root, "trio.config.yaml"), "--base-url", base, "--backup", backup], { ...process.env, TRIO_TEAM_PASSWORDS_FILE: join(root, "passwords.json") });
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
      res.end(JSON.stringify({ team: url.split("/")[2], bots: [] }));
      return;
    }
    res.writeHead(200, { "content-type": url.includes("health") ? "application/json" : "text/html" });
    res.end(url.includes("health") ? JSON.stringify({ status: "ok" }) : page);
  });
  try {
    const run = await runScript([script, "--config", join(root, "trio.config.yaml"), "--base-url", base, "--backup", backup], { ...process.env, TRIO_TEAM_PASSWORDS_FILE: join(root, "passwords.json") });
    const out = run.stdout + run.stderr;
    assert.equal(existsSync(join(backup, "restored.log")), false, out);
    assert.equal(run.status, 0, out);
    assert.match(out, /post-deploy smoke passed/);
    for (const team of ["alpha", "beta"]) {
      assert.match(out, new RegExp("pass: " + team + " workspace ok"));
      assert.match(out, new RegExp("pass: " + team + " dry-run chat plan ok"));
    }
  } finally {
    server.closeAllConnections(); server.close();
  }
});

for (const failChat of [true, false]) {
  test("post-deploy smoke upgrade " + (failChat ? "restores the saved portal image and config when a dry-run chat fails" : "keeps the new portal when every check passes"), async () => {
    const root = workspace();
    mkdirSync(join(root, "deploy"));
    const compose = join(root, "deploy", "stack.compose.yaml");
    writeFileSync(compose, "original compose\n");
    const stateFile = join(root, "docker-state.json");
    writeFileSync(stateFile, JSON.stringify({ images: { "example-portal:latest": "old-image" }, running: "old-image" }));
    const fake = join(root, "docker");
    writeFileSync(fake, [
      "#!" + process.execPath,
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "const file = " + JSON.stringify(stateFile) + ";",
      "const root = " + JSON.stringify(root) + ";",
      "const state = fs.readFileSync(file, 'utf8') && JSON.parse(fs.readFileSync(file, 'utf8'));",
      "if (args.includes('ps')) console.log('portal-container');",
      "else if (args[0] === 'inspect') console.log(JSON.stringify([{ Image: state.running, Config: { Image: 'example-portal:latest', Env: [] }, Mounts: [{ Destination: '/run/trio/passwords.json', Source: root + '/passwords.json' }] }]));",
      "else if (args[0] === 'tag') state.images[args[2]] = state.images[args[1]] ?? args[1];",
      "else if (args.includes('build')) state.images['example-portal:latest'] = 'new-image';",
      "else if (args.includes('up')) { state.running = state.images['example-portal:latest']; if (state.running === 'new-image') fs.writeFileSync(root + '/deploy/stack.compose.yaml', 'changed compose\\n'); }",
      "fs.writeFileSync(file, JSON.stringify(state));",
    ].join("\n") + "\n");
    chmodSync(fake, 0o755);
    const page = "<!doctype html><html><body><main>" + "workspace ".repeat(20) + "</main></body></html>";
    const { server, base } = await serve((req, res) => {
      const url = req.url ?? "";
      const json = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (url.endsWith("/smoke-chat")) return failChat && url.includes("/beta/") ? json(400, { error: "ENOENT" }) : json(200, { dryRun: true, replied: true, plan: true, charter: false, failed: false });
      if (url === "/agent/round-trip") return json(200, { status: "ok", reply: "ready" });
      if (/^\/team\/[a-z]+$/.test(url)) {
        res.writeHead(req.headers.authorization !== undefined ? 401 : 200, { "content-type": "text/html" });
        return res.end(page.replace("</main>", "<form><input type=password name=password></form></main>"));
      }
      const team = /^\/team\/([a-z]+)\/workspace$/.exec(url)?.[1];
      if (team) return req.headers.authorization !== undefined ? json(200, { team, bots: [] }) : json(401, {});
      if (url.includes("health")) return json(200, { status: "ok" });
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page);
    });
    try {
      const run = await runScript([script, "--upgrade", "--compose", compose, "--project", "example", "--backup-dir", join(root, "backups"), "--config", join(root, "trio.config.yaml"), "--base-url", base], {
        ...process.env, TRIO_DOCKER: fake, TRIO_TEAM_PASSWORDS_FILE: "", TRIO_SMOKE_START_TIMEOUT: "2",
      });
      const out = run.stdout + run.stderr;
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      const backups = readdirSync(join(root, "backups"));
      assert.equal(backups.length, 1, out);
      if (failChat) {
        assert.notEqual(run.status, 0, out);
        assert.equal(state.running, "old-image", out);
        assert.equal(state.images["example-portal:latest"], "old-image", out);
        assert.equal(readFileSync(compose, "utf8"), "original compose\n", out);
        assert.match(out, /beta dry-run chat plan/);
        assert.match(out, /Restored the pre-deploy backup/);
      } else {
        assert.equal(run.status, 0, out);
        assert.equal(state.running, "new-image", out);
        assert.match(out, /post-deploy smoke passed/);
      }
    } finally {
      server.closeAllConnections(); server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("post-deploy smoke fails and restores the backup when a dry-run chat returns only a charter card", async () => {
  const root = workspace();
  const backup = backupDir(root);
  const page = "<!doctype html><html><body><main>" + "workspace ".repeat(20) + "</main></body></html>";
  const { server, base } = await serve((req, res) => {
    const url = req.url ?? "";
    if (url.endsWith("/smoke-chat")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ dryRun: true, replied: true, plan: false, charter: true, failed: false }));
      return;
    }
    if (url === "/agent/round-trip") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", reply: "ready" }));
      return;
    }
    if (/^\/team\/[a-z]+$/.test(url)) {
      res.writeHead(req.headers.authorization !== undefined ? 401 : 200, { "content-type": "text/html" });
      res.end(page.replace("</main>", "<form><input type=password name=password></form></main>"));
      return;
    }
    const team = /^\/team\/([a-z]+)\/workspace$/.exec(url)?.[1];
    if (team) {
      res.writeHead(req.headers.authorization !== undefined ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(req.headers.authorization !== undefined ? { team, bots: [] } : {}));
      return;
    }
    res.writeHead(200, { "content-type": url.includes("health") ? "application/json" : "text/html" });
    res.end(url.includes("health") ? JSON.stringify({ status: "ok" }) : page);
  });
  try {
    const run = await runScript([script, "--config", join(root, "trio.config.yaml"), "--base-url", base, "--backup", backup], { ...process.env, TRIO_TEAM_PASSWORDS_FILE: join(root, "passwords.json") });
    const out = run.stdout + run.stderr;
    assert.notEqual(run.status, 0, out);
    assert.match(out, /no chief-of-staff plan reply/);
    assert.equal(existsSync(join(backup, "restored.log")), true, out);
    assert.match(out, /Restored the pre-deploy backup/);
  } finally {
    server.closeAllConnections(); server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
