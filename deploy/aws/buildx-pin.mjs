import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const BUILDX_RELEASE = {
  version: "0.39.1",
  arm64: "05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8",
  amd64: "903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4",
};

const PINNED_PLUGIN = "/usr/local/lib/docker/cli-plugins/docker-buildx";
const STOCK_PLUGIN = "/usr/libexec/docker/cli-plugins/docker-buildx";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function readTemplate() {
  return readFileSync(join(here, "user-data.sh.tftpl"), "utf8");
}

export function readCompute() {
  return readFileSync(join(here, "compute.tf"), "utf8");
}

function computeLocals(compute) {
  const values = {};
  for (const match of compute.matchAll(/^\s*(\w+)\s*=\s*"([^"]*)"\s*$/gm)) values[match[1]] = match[2];
  return values;
}

export function renderUserData(template, compute) {
  const locals = computeLocals(compute);
  const block = /templatefile\("\$\{path\.module\}\/user-data\.sh\.tftpl",\s*\{([\s\S]*?)\n\s*\}\)/.exec(compute);
  if (block === null) throw new Error("compute.tf does not render user-data.sh.tftpl");
  const vars = {
    app_name: "trio",
    region: "ap-southeast-2",
    git_url: "https://github.com/example/app.git",
    git_ref: "main",
    teams_csv: "payments",
    eip: "203.0.113.10",
    hostname: "trio.example",
    acme_email: "",
  };
  for (const line of block[1].split("\n")) {
    const pair = /^\s*(\w+)\s*=\s*local\.(\w+)\s*$/.exec(line);
    if (pair !== null && locals[pair[2]] !== undefined) vars[pair[1]] = locals[pair[2]];
  }
  return template.replace(/\$\{(\w+)\}/g, (whole, name) => {
    if (!(name in vars) || vars[name] === undefined) throw new Error("user-data needs " + name);
    return vars[name];
  });
}

export function renderedExports(rendered) {
  const env = {};
  for (const match of rendered.matchAll(/^export ([A-Z_]+)="([^"]*)"$/gm)) env[match[1]] = match[2];
  return env;
}

export function versionAtLeast(text, minimum = [0, 17, 0]) {
  const match = /\bv?(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (match === null) return false;
  const found = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  for (let i = 0; i < 3; i += 1) {
    if (found[i] !== minimum[i]) return found[i] > minimum[i];
  }
  return true;
}

function pythonBody(rendered) {
  const start = rendered.indexOf("<<'PY'\n");
  const end = rendered.lastIndexOf("\nPY\n");
  if (start < 0 || end < 0) throw new Error("user-data has no python body");
  return rendered.slice(start + "<<'PY'\n".length, end + 1);
}

function pythonSection(body) {
  const lines = body.split("\n");
  const composeDone = lines.findIndex((line) => line.startsWith('run(["docker", "compose", "version"])'));
  const stop = lines.findIndex((line, index) => index > composeDone && line.startsWith("def imds_token"));
  if (composeDone < 0 || stop < 0) throw new Error("user-data plugin install section not found");
  let checksBeforeUp = 0;
  let ups = 0;
  lines.forEach((line, index) => {
    if (!line.includes('"up", "-d", "--build"')) return;
    ups += 1;
    let before = index - 1;
    while (before >= 0 && !/^\s*run\(/.test(lines[before]) && lines[before].trim() !== "require_buildx()") before -= 1;
    if (/^\s*run\(/.test(lines[before] ?? "")) before -= 1;
    while (before >= 0 && lines[before].trim() === "") before -= 1;
    if (lines[before]?.trim() === "require_buildx()") checksBeforeUp += 1;
  });
  return { install: lines.slice(0, stop), checksBeforeUp, ups };
}

const DRIVER = [
  "import hashlib, json, os, pathlib, shutil, subprocess, sys, urllib.request",
  "",
  "spec = json.loads(pathlib.Path(sys.argv[1]).read_text())",
  "root = pathlib.Path(spec['root'])",
  "",
  "def mapped(path):",
  "    text = str(path)",
  "    if text.startswith(str(root) + '/usr/') or text.startswith(str(root) + '/tmp/docker-buildx'):",
  "        return pathlib.Path(path)",
  "    if text.startswith('/usr/') or text.startswith('/tmp/docker-buildx'):",
  "        return root / text.lstrip('/')",
  "    return pathlib.Path(path)",
  "",
  "downloads = []",
  "def urlretrieve(url, filename):",
  "    downloads.append(url)",
  "    asset = 'arm64' if 'arm64' in url or 'aarch64' in url else 'amd64' if 'amd64' in url or 'x86_64' in url else 'other'",
  "    kind = 'compose-' if 'docker/compose/' in url else 'buildx-'",
  "    source = spec['served'].get(kind + asset)",
  "    target = mapped(filename)",
  "    target.parent.mkdir(parents=True, exist_ok=True)",
  "    if source is None:",
  "        target.write_bytes(b'unknown asset')",
  "    else:",
  "        shutil.copyfile(source, target)",
  "    return (str(filename), None)",
  "urllib.request.urlretrieve = urlretrieve",
  "",
  "def fake_uname():",
  "    return os.uname_result(('Linux', 'trio', '6.1', '#1', spec['machine']))",
  "os.uname = fake_uname",
  "",
  "def buildx_output():",
  "    for candidate in [mapped(p) for p in spec['lookup']]:",
  "        if candidate.exists():",
  "            digest = hashlib.sha256(candidate.resolve().read_bytes()).hexdigest()",
  "            if digest in spec['standInShas']:",
  "                return 'github.com/docker/buildx v' + spec['pinnedVersion'] + ' 0000000'",
  "            return 'github.com/docker/buildx v' + spec['stockVersion']",
  "    return ''",
  "",
  "def check_output(cmd, **kwargs):",
  "    if list(cmd[:3]) == ['docker', 'buildx', 'version']:",
  "        if spec.get('reported') is not None:",
  "            if spec['reported'] == '':",
  "                raise subprocess.CalledProcessError(1, cmd)",
  "            return spec['reported']",
  "        out = buildx_output()",
  "        if out == '':",
  "            raise subprocess.CalledProcessError(1, cmd)",
  "        return out",
  "    raise subprocess.CalledProcessError(1, cmd)",
  "subprocess.check_output = check_output",
  "subprocess.check_call = lambda *a, **k: 0",
  "",
  "namespace = {'os': os, 'pathlib': pathlib, 'hashlib': hashlib, 'shutil': shutil, 'subprocess': subprocess, 'urllib': urllib}",
  "result = {}",
  "try:",
  "    source = spec['install']",
  "    for prefix in ('/usr/', '/tmp/docker-buildx'):",
  "        source = source.replace(chr(34) + prefix, chr(34) + str(root) + prefix)",
  "    exec(compile(source, 'install', 'exec'), namespace)",
  "    result['installError'] = None",
  "except SystemExit as exc:",
  "    result['installError'] = str(exc)",
  "result['downloads'] = downloads",
  "pinned = mapped(spec['pinned'])",
  "stock = mapped(spec['stock'])",
  "result['pinnedExists'] = pinned.is_file() and not pinned.is_symlink()",
  "result['pinnedMode'] = oct(pinned.stat().st_mode & 0o777) if pinned.exists() else None",
  "result['pinnedSha'] = hashlib.sha256(pinned.read_bytes()).hexdigest() if pinned.is_file() else None",
  "result['stockLinksToPinned'] = stock.is_symlink() and stock.resolve() == pinned.resolve()",
  "result['effective'] = buildx_output()",
  "checks = []",
  "if 'require_buildx' in namespace:",
  "    for _ in range(max(spec['ups'], 1)):",
  "        try:",
  "            namespace['require_buildx']()",
  "            checks.append({'ok': True, 'message': ''})",
  "        except SystemExit as exc:",
  "            checks.append({'ok': False, 'message': str(exc)})",
  "result['hasCheck'] = 'require_buildx' in namespace",
  "result['checks'] = checks",
  "print(json.dumps(result))",
  "",
].join("\n");

export function bootPlugins(options) {
  const {
    rendered,
    machine,
    workDir,
    stockVersion = "0.12.2",
    tamperBuildx = false,
    reported,
    standInPins = true,
  } = options;
  const section = pythonSection(pythonBody(rendered));
  const root = join(workDir, "root");
  const servedDir = join(workDir, "served");
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(servedDir, { recursive: true });
  const stock = join(root, STOCK_PLUGIN.slice(1));
  mkdirSync(dirname(stock), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  writeFileSync(stock, "amazon linux stock docker-buildx " + stockVersion + "\n");
  chmodSync(stock, 0o755);

  const env = renderedExports(rendered);
  const served = {};
  const standInShas = [];
  const contents = {
    "compose-arm64": "stand-in docker compose aarch64\n",
    "compose-amd64": "stand-in docker compose x86_64\n",
    "buildx-arm64": "stand-in docker buildx linux-arm64 " + (env.BUILDX_VERSION ?? "") + "\n",
    "buildx-amd64": "stand-in docker buildx linux-amd64 " + (env.BUILDX_VERSION ?? "") + "\n",
  };
  for (const [name, text] of Object.entries(contents)) {
    const path = join(servedDir, name);
    writeFileSync(path, text);
    served[name] = path;
    if (name.startsWith("buildx-")) standInShas.push(sha256(text));
  }
  if (tamperBuildx) {
    for (const name of ["buildx-arm64", "buildx-amd64"]) {
      writeFileSync(served[name], contents[name] + "changed in transit\n");
    }
  }
  if (standInPins) {
    env.COMPOSE_SHA_ARM = sha256(contents["compose-arm64"]);
    env.COMPOSE_SHA_AMD = sha256(contents["compose-amd64"]);
    if (env.BUILDX_SHA_ARM !== undefined) env.BUILDX_SHA_ARM = sha256(contents["buildx-arm64"]);
    if (env.BUILDX_SHA_AMD !== undefined) env.BUILDX_SHA_AMD = sha256(contents["buildx-amd64"]);
  }
  const spec = {
    root,
    machine,
    install: section.install.join("\n"),
    ups: section.ups,
    served,
    lookup: [PINNED_PLUGIN, STOCK_PLUGIN],
    pinned: PINNED_PLUGIN,
    stock: STOCK_PLUGIN,
    standInShas,
    pinnedVersion: env.BUILDX_VERSION ?? BUILDX_RELEASE.version,
    stockVersion,
    reported: reported ?? null,
  };
  const specFile = join(workDir, "spec.json");
  writeFileSync(specFile, JSON.stringify(spec));
  const driver = join(workDir, "driver.py");
  writeFileSync(driver, DRIVER);
  const run = spawnSync("python3", [driver, specFile], { encoding: "utf8", env: { ...process.env, ...env } });
  if (run.status !== 0) throw new Error("boot sandbox failed: " + run.stderr);
  const parsed = JSON.parse(run.stdout);
  const asset = machine === "aarch64" ? "arm64" : "amd64";
  return {
    ...parsed,
    ups: section.ups,
    checksBeforeUp: section.checksBeforeUp,
    standInSha: sha256(contents["buildx-" + asset]),
    exports: renderedExports(rendered),
  };
}

export function pinnedBuildxProblems(rendered) {
  const env = renderedExports(rendered);
  const problems = [];
  if (env.BUILDX_VERSION === undefined || !versionAtLeast(env.BUILDX_VERSION)) {
    problems.push("pinned buildx version is missing or older than 0.17.0");
  }
  if (env.BUILDX_VERSION !== BUILDX_RELEASE.version) problems.push("pinned buildx version is not the recorded release");
  if (env.BUILDX_SHA_ARM !== BUILDX_RELEASE.arm64) problems.push("linux-arm64 sha256 is not the official release checksum");
  if (env.BUILDX_SHA_AMD !== BUILDX_RELEASE.amd64) problems.push("linux-amd64 sha256 is not the official release checksum");
  if (!rendered.includes("https://github.com/docker/buildx/releases/download/v{buildx_version}/")) {
    problems.push("buildx is not downloaded from the official docker/buildx release");
  }
  if (!rendered.includes("buildx-v{buildx_version}.linux-{buildx_asset_by_arch[machine]}")) {
    problems.push("buildx download does not pick the asset for this CPU");
  }
  if (!rendered.includes('"aarch64": "arm64"') || !rendered.includes('"x86_64": "amd64"')) {
    problems.push("CPU names are not mapped to arm64 and amd64 assets");
  }
  if (!rendered.includes("hashlib.sha256(buildx_download.read_bytes()).hexdigest()") ||
      !rendered.includes("if buildx_digest != buildx_sha_by_arch[machine]:")) {
    problems.push("buildx download is not sha256-verified");
  }
  return problems;
}

export function deployBuildxHolds(rendered, machine, workDir, stockVersion = "0.12.2") {
  if (pinnedBuildxProblems(rendered).length > 0) return false;
  const boot = bootPlugins({ rendered, machine, workDir, stockVersion });
  const asset = machine === "aarch64" ? "arm64" : "amd64";
  if (boot.installError !== null) return false;
  if (!boot.pinnedExists || boot.pinnedMode !== "0o755") return false;
  if (boot.pinnedSha !== boot.standInSha) return false;
  if (!boot.stockLinksToPinned) return false;
  if (!boot.downloads.some((url) => url === "https://github.com/docker/buildx/releases/download/v" + BUILDX_RELEASE.version + "/buildx-v" + BUILDX_RELEASE.version + ".linux-" + asset)) return false;
  if (boot.ups === 0 || boot.checksBeforeUp !== boot.ups) return false;
  if (!boot.effective.includes("v" + BUILDX_RELEASE.version)) return false;
  if (!boot.checks.every((check) => check.ok)) return false;
  const tampered = bootPlugins({ rendered, machine, workDir, stockVersion, tamperBuildx: true });
  return tampered.installError !== null && tampered.installError.includes("buildx checksum");
}

export function buildxCheckHolds(rendered, machine, workDir, reported) {
  const boot = bootPlugins({ rendered, machine, workDir, reported });
  if (!boot.hasCheck || boot.ups === 0 || boot.checksBeforeUp !== boot.ups) return false;
  const accepted = boot.checks.every((check) => check.ok);
  return accepted === versionAtLeast(reported);
}

export function oldDeployBuildxHolds(rendered, machine, workDir) {
  const boot = bootPlugins({ rendered, machine, workDir });
  if (boot.installError !== null) return false;
  if (!versionAtLeast(boot.effective)) return false;
  return boot.ups > 0 && boot.checksBeforeUp === boot.ups;
}

export function oldUserDataFrom(template, compute) {
  let text = template;
  const cut = (start, end) => {
    const from = text.indexOf(start);
    if (from < 0) return;
    const to = text.indexOf(end, from);
    if (to < 0) return;
    text = text.slice(0, from) + text.slice(to);
  };
  cut('export BUILDX_VERSION=', "python3 - <<'PY'\n");
  text = text.replace("import re\n", "");
  cut("buildx_version = os.environ", "\n\ndef run(");
  cut("\nbuildx_url = (", "\n\ndef imds_token");
  text = text.replaceAll("    require_buildx()\n", "");
  let tf = compute;
  tf = tf.replace(/^\s*buildx_(version|sha_arm|sha_amd)\s*=.*\n/gm, "");
  return { template: text, compute: tf };
}
