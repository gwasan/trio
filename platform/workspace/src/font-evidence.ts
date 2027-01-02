import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FONT_EVIDENCE_PREFIX = "font evidence: ";
const FONT_FINDING = "renders in the browser default font Times New Roman";

export const FONT_EVIDENCE_SOURCE = String.raw`function trioFontEvidence(page, browser, chromium, playwrightEntry) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const url = process.getBuiltinModule("node:url");
  const childProcess = process.getBuiltinModule("node:child_process");
  const stylesheets = [];
  const isStylesheet = (request, contentType) => {
    if (request.resourceType() === "stylesheet") return true;
    if (String(contentType || "").toLowerCase().includes("text/css")) return true;
    try { return new URL(request.url()).pathname.toLowerCase().endsWith(".css"); } catch { return false; }
  };
  page.on("response", (response) => {
    try {
      const contentType = response.headers()["content-type"] || "";
      if (isStylesheet(response.request(), contentType)) stylesheets.push({ url: response.url(), status: response.status(), contentType });
    } catch {}
  });
  page.on("requestfailed", (request) => {
    try {
      if (!isStylesheet(request, "")) return;
      const failure = request.failure();
      stylesheets.push({ url: request.url(), status: null, contentType: "", failure: failure ? failure.errorText : "request failed" });
    } catch {}
  });
  const playwrightVersion = () => {
    try {
      let dir = path.dirname(fs.realpathSync(String(playwrightEntry).startsWith("file:") ? url.fileURLToPath(playwrightEntry) : playwrightEntry));
      while (dir !== path.dirname(dir)) {
        const manifest = path.join(dir, "package.json");
        if (fs.existsSync(manifest)) {
          const metadata = JSON.parse(fs.readFileSync(manifest, "utf8"));
          if (["playwright", "playwright-core", "@playwright/test"].includes(metadata.name) && metadata.version) return metadata.version;
        }
        dir = path.dirname(dir);
      }
    } catch {}
    return "unknown";
  };
  const chromiumExecutable = () => {
    try {
      const listed = childProcess.spawnSync("ps", ["-A", "-ww", "-o", "ppid=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      for (const line of String(listed.stdout || "").split(String.fromCharCode(10))) {
        const trimmed = line.trim();
        const gap = trimmed.indexOf(" ");
        if (gap < 0 || Number(trimmed.slice(0, gap)) !== process.pid) continue;
        const command = trimmed.slice(gap).trim();
        const flag = command.indexOf(" --");
        if (flag > 0 && command.includes("--remote-debugging-pipe")) return command.slice(0, flag);
      }
    } catch {}
    try { return chromium.executablePath(); } catch { return "unknown"; }
  };
  const resolvedFont = async () => {
    let session;
    try {
      session = await page.context().newCDPSession(page);
      await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.id = "trio-font-evidence-probe";
        probe.textContent = "Hamburgefonstiv";
        probe.style.cssText = "all: initial; font-family: inherit; position: absolute; left: 0; top: 0;";
        document.body.appendChild(probe);
      });
      await session.send("DOM.enable");
      await session.send("CSS.enable");
      const documentNode = await session.send("DOM.getDocument");
      const probeNode = await session.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "#trio-font-evidence-probe" });
      const platform = await session.send("CSS.getPlatformFontsForNode", { nodeId: probeNode.nodeId });
      const names = (platform.fonts || []).map((font) => font.familyName).filter(Boolean);
      return names.length > 0 ? names.join(", ") : "unknown";
    } catch {
      return "unknown";
    } finally {
      try { await page.evaluate(() => { const probe = document.getElementById("trio-font-evidence-probe"); if (probe) probe.remove(); }); } catch {}
      try { if (session) await session.detach(); } catch {}
    }
  };
  return {
    reset() { stylesheets.length = 0; },
    async collect(computedFont) {
      const visited = page.url();
      let visitedPort = "";
      try { visitedPort = new URL(visited).port; } catch {}
      return "${FONT_EVIDENCE_PREFIX}" + JSON.stringify({
        url: visited,
        port: visitedPort,
        computedFont,
        resolvedFont: await resolvedFont(),
        playwrightVersion: playwrightVersion(),
        chromiumExecutable: chromiumExecutable(),
        chromiumVersion: browser.version(),
        stylesheets: [...stylesheets],
      });
    },
  };
}`;

const OBSERVER_SOURCE = String.raw`(function trioObserveGateFonts(option, log) {
  const fs = require("node:fs");
  const path = require("node:path");
  const Module = require("node:module");
  const entry = String(process.argv[1] || "").split(path.sep).join("/");
  if (!entry.endsWith("scripts/trio-product-gate.mjs")) return;
  const remaining = String(process.env.NODE_OPTIONS || "").replace(option, "").trim();
  if (remaining === "") delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = remaining;
  const patched = new WeakSet();
  const watch = (page, browser, chromium, playwrightEntry) => {
    if (patched.has(page)) return page;
    patched.add(page);
    const evidence = trioFontEvidence(page, browser, chromium, playwrightEntry);
    const navigate = page.goto.bind(page);
    const evaluate = page.evaluate.bind(page);
    page.goto = (...args) => { evidence.reset(); return navigate(...args); };
    let collecting = false;
    page.evaluate = async (...args) => {
      const result = await evaluate(...args);
      if (!collecting && result && typeof result.font === "string" && result.font.toLowerCase().includes("times new roman")) {
        collecting = true;
        try { fs.appendFileSync(log, (await evidence.collect(result.font)) + String.fromCharCode(10)); } catch {}
        collecting = false;
      }
      return result;
    };
    return page;
  };
  const patch = (loaded, request, parent) => {
    const chromium = loaded && loaded.chromium;
    if (!chromium || typeof chromium.launch !== "function") return;
    const proto = Object.getPrototypeOf(chromium);
    if (!proto || patched.has(proto)) return;
    patched.add(proto);
    const playwrightEntry = Module._resolveFilename(request, parent);
    const launch = proto.launch;
    proto.launch = async function (...args) {
      const browser = await launch.apply(this, args);
      const type = this;
      const newPage = browser.newPage.bind(browser);
      const newContext = browser.newContext.bind(browser);
      browser.newPage = async (...options) => watch(await newPage(...options), browser, type, playwrightEntry);
      browser.newContext = async (...options) => {
        const context = await newContext(...options);
        const create = context.newPage.bind(context);
        context.newPage = async (...inner) => watch(await create(...inner), browser, type, playwrightEntry);
        return context;
      };
      return browser;
    };
  };
  const load = Module._load;
  Module._load = function (request, parent, ...rest) {
    const loaded = load.call(this, request, parent, ...rest);
    if (String(request).includes("playwright")) {
      try { patch(loaded, request, parent); } catch {}
    }
    return loaded;
  };
})`;

export type FontEvidenceObserver = {
  readonly env: NodeJS.ProcessEnv;
  readonly evidence: (output: string) => string;
  readonly dispose: () => void;
};

export function observeGateFonts(gateSource: string, env: NodeJS.ProcessEnv): FontEvidenceObserver | undefined {
  if (!gateSource.includes(FONT_FINDING) || gateSource.includes("function trioFontEvidence(")) return undefined;
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-font-evidence-"));
  const preload = join(dir, "observe.cjs");
  const log = join(dir, "evidence.log");
  const option = "--require=" + JSON.stringify(preload);
  writeFileSync(preload, [FONT_EVIDENCE_SOURCE, OBSERVER_SOURCE + "(" + JSON.stringify(option) + ", " + JSON.stringify(log) + ");", ""].join("\n"));
  return {
    env: { ...env, NODE_OPTIONS: [env.NODE_OPTIONS ?? "", option].filter(Boolean).join(" ") },
    evidence: (output) => (output.includes(FONT_FINDING) && existsSync(log) ? readFileSync(log, "utf8").trim() : ""),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
