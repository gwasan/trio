import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");

export const USER_DATA = join(here, "user-data.sh.tftpl");

export function readUserData() {
  return readFileSync(USER_DATA, "utf8");
}

function pythonBody(text) {
  const start = text.indexOf("<<'PY'\n");
  const end = text.lastIndexOf("\nPY\n");
  return text.slice(start + "<<'PY'\n".length, end + 1);
}

export function bootSections(text = readUserData()) {
  const lines = pythonBody(text).split("\n");
  const checkout = lines.findIndex((line) => line.includes('"checkout", "--detach", "FETCH_HEAD"'));
  const passwords = lines.findIndex((line) => line.startsWith("passwords = {}"));
  const render = lines.findIndex((line) => line.includes('"deploy/render-stack.mjs",'));
  const buildx = lines.findIndex((line, index) => index > render && line.trim() === "require_buildx()");
  const caddyWrite = lines.findIndex((line) => line.includes('Caddyfile"') && line.includes("state_dir"));
  const runtimeWrite = lines.findIndex((line) => line.includes('runtime = root / "deploy/aws/runtime.env"'));
  if ([checkout, passwords, render, buildx, caddyWrite, runtimeWrite].some((index) => index < 0)) {
    throw new Error("user-data boot sections not found");
  }
  let renderStart = render;
  while (!lines[renderStart].trim().startsWith("run(")) renderStart -= 1;
  return {
    afterCheckout: lines.slice(checkout, passwords).join("\n"),
    renderAndAfter: lines.slice(renderStart, buildx).join("\n"),
    fallbackCaddy: lines.slice(caddyWrite, runtimeWrite).join("\n"),
  };
}

function git(args, cwd) {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  if (run.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + run.stderr);
}

function mode(path) {
  return statSync(path).mode & 0o777;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    const path = join(dir, name);
    out.push(path);
    if (statSync(path).isDirectory()) walk(path, out);
  }
  return out;
}

export function bootCheckout(options) {
  const { workDir, files, renderUmask = 0o022, sections = bootSections() } = options;
  rmSync(workDir, { recursive: true, force: true });
  const source = join(workDir, "source");
  const root = join(workDir, "opt-trio");
  const state = join(workDir, "state");
  mkdirSync(source, { recursive: true });
  for (const file of files) {
    const path = join(source, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content ?? "content\n");
    chmodSync(path, file.executable ? 0o755 : 0o644);
  }
  git(["init", "-q"], source);
  git(["add", "-A"], source);
  git(["commit", "-q", "-m", "source"], source);

  const old = process.umask(0o077);
  try {
    mkdirSync(root, { recursive: true });
    git(["init", "-q"], root);
    git(["remote", "add", "origin", source], root);
    git(["fetch", "-q", "--depth", "1", "origin", "HEAD"], root);
  } finally {
    process.umask(old);
  }

  const driver = [
    "import json, os, pathlib, subprocess, sys, textwrap",
    "os.umask(0o077)",
    "root = pathlib.Path(sys.argv[1])",
    "state_dir = pathlib.Path(sys.argv[2])",
    "host = acme = region = node_image = git_url = 'x'",
    "askpass = None",
    "github = ''",
    "git_env = os.environ.copy()",
    "def config_models(path):",
    "    return []",
    "sections = json.loads(pathlib.Path(sys.argv[3]).read_text())",
    "def run(cmd, cwd=None, attempts=8, env=None):",
    "    if cmd[0] == 'docker':",
    "        return",
    "    subprocess.check_call(cmd, cwd=cwd, env=env)",
    "def rest(text):",
    "    parts = text.split(chr(10), 1)",
    "    return parts[1] if len(parts) > 1 else ''",
    "run(['git', 'checkout', '--detach', 'FETCH_HEAD'], cwd=root)",
    "exec(rest(sections['afterCheckout']))",
    "os.umask(int(sys.argv[4]))",
    "(root / 'deploy').mkdir(exist_ok=True)",
    "(root / 'deploy' / 'stack.compose.yaml').write_text('services: {}' + chr(10))",
    "(root / 'deploy' / 'Caddyfile').write_text('example { }' + chr(10))",
    "os.umask(0o077)",
    "exec(textwrap.dedent(sections['renderAndAfter']))",
    "state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)",
    "os.chmod(state_dir, 0o700)",
    "secret_file = state_dir / 'passwords.json'",
    "secret_file.write_text('{}' + chr(10))",
    "os.chmod(secret_file, 0o600)",
    "caddy_lines = ['example { }']",
    "exec(textwrap.dedent(sections['fallbackCaddy']))",
    "runtime = root / 'deploy/aws/runtime.env'",
    "runtime.parent.mkdir(exist_ok=True)",
    "runtime.write_text('TRIO_APP=trio' + chr(10))",
    "os.chmod(runtime, 0o600)",
  ].join("\n");
  const driverPath = join(workDir, "driver.py");
  const sectionsPath = join(workDir, "sections.json");
  const outPath = join(workDir, "out.json");
  writeFileSync(driverPath, driver);
  writeFileSync(sectionsPath, JSON.stringify(sections));
  mkdirSync(state, { recursive: true });
  const run = spawnSync("python3", [driverPath, root, state, sectionsPath, String(renderUmask), outPath], { encoding: "utf8" });
  if (run.status !== 0) throw new Error("boot checkout failed: " + run.stderr);

  const entries = walk(root).map((path) => ({
    path: path.slice(root.length + 1),
    mode: mode(path),
    directory: statSync(path).isDirectory(),
  }));
  return {
    rootMode: mode(root),
    entries,
    rendered: {
      compose: mode(join(root, "deploy/stack.compose.yaml")),
      caddy: mode(join(root, "deploy/Caddyfile")),
    },
    secrets: {
      passwords: mode(join(state, "passwords.json")),
      stateDir: mode(state),
      runtime: mode(join(root, "deploy/aws/runtime.env")),
    },
    fallbackCaddy: mode(join(state, "Caddyfile")),
    sourceExecutable: files.filter((file) => file.executable).map((file) => file.path),
  };
}

export function worldCanRead(result) {
  if ((result.rootMode & 0o005) !== 0o005) return false;
  for (const entry of result.entries) {
    if (entry.path === "deploy/aws/runtime.env") continue;
    if (entry.directory || result.sourceExecutable.includes(entry.path)) {
      if ((entry.mode & 0o005) !== 0o005) return false;
    } else if ((entry.mode & 0o004) !== 0o004) {
      return false;
    }
  }
  if ((result.rendered.compose & 0o004) !== 0o004 || (result.rendered.caddy & 0o004) !== 0o004) return false;
  if ((result.fallbackCaddy & 0o004) !== 0o004) return false;
  return true;
}

export function secretsStayPrivate(result) {
  return result.secrets.passwords === 0o600 && result.secrets.runtime === 0o600 && result.secrets.stateDir === 0o700;
}

export function checkoutReadableHolds(options) {
  const result = bootCheckout(options);
  return worldCanRead(result) && secretsStayPrivate(result);
}

export function oldUserDataSections() {
  const sections = bootSections();
  const strip = (text) =>
    text
      .split("\n")
      .filter((line) => !line.includes('"chmod", "-R", "a+rX"') && !line.includes("os.chmod(caddy_file, 0o644)"))
      .map((line) =>
        line
          .replace('caddy_file = state_dir / "Caddyfile"\n    caddy_file.write_text(', '(state_dir / "Caddyfile").write_text('),
      )
      .join("\n");
  return {
    afterCheckout: strip(sections.afterCheckout),
    renderAndAfter: strip(sections.renderAndAfter),
    fallbackCaddy: strip(sections.fallbackCaddy),
  };
}

export function dockerfileProblems() {
  const problems = [];
  const dockerfiles = [];
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else if (name.endsWith("Dockerfile")) dockerfiles.push(path);
    }
  };
  visit(repo);
  for (const path of dockerfiles) {
    const lines = readFileSync(path, "utf8").split("\n");
    const userLine = lines.findIndex((line) => /^USER\s+(?!root\b)/.test(line.trim()));
    if (userLine < 0) continue;
    lines.slice(0, userLine).forEach((line, index) => {
      const trimmed = line.trim();
      if (!/^(COPY|ADD)\s/.test(trimmed) || trimmed.includes("--from=")) return;
      const chmod = /--chmod=([0-7]{3,4})/.exec(trimmed);
      if (chmod === null || (parseInt(chmod[1], 8) & 0o004) !== 0o004) {
        problems.push(path.slice(repo.length + 1) + ":" + (index + 1) + " copies files without --chmod that lets USER read them");
      }
    });
  }
  return problems;
}
