const ROLES = {
  "chief-of-staff": "chief_of_staff",
  engineer: "engineer",
  tester: "tester",
};

const ENVIRONMENTS = new Set(["free-box", "demo-server", "kubernetes"]);
const OPENAI_SHAPED = new Set(["openai-compatible", "litellm", "portkey"]);
const PROVIDERS = new Set(["fake", "bedrock", "openai-compatible", "litellm", "portkey"]);

function pick(value, fallback) {
  if (typeof value === "string" && value !== "") return value;
  return fallback ?? "";
}

function unquote(raw) {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function readLadder(configText, role) {
  const key = ROLES[role];
  if (key === undefined) {
    throw new Error("Fix: TRIO_ROLE must be chief-of-staff, engineer, or tester.");
  }
  let region = "";
  let environment = "";
  let inRole = false;
  let inLadder = false;
  let provider = "";
  let model = "";
  for (const line of configText.split(/\r?\n/)) {
    if (!line.startsWith(" ")) {
      const top = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
      if (top?.[1] === "region") region = unquote(top[2] ?? "");
      if (top?.[1] === "environment") environment = unquote(top[2] ?? "");
    }
    if (line === `  ${key}:`) {
      inRole = true;
      inLadder = false;
      provider = "";
      model = "";
      continue;
    }
    if (inRole && /^  [A-Za-z0-9_]+:/.test(line)) {
      inRole = false;
      inLadder = false;
    }
    if (!inRole) continue;
    if (line.trim() === "model_ladder:") {
      inLadder = true;
      continue;
    }
    if (!inLadder) continue;
    const providerLine = /^\s+-\s+provider:\s*(.+?)\s*$/.exec(line);
    const nameLine = /^\s+name:\s*(.+?)\s*$/.exec(line);
    if (providerLine?.[1] !== undefined && provider === "") provider = unquote(providerLine[1]);
    if (nameLine?.[1] !== undefined && model === "") model = unquote(nameLine[1]);
    if (provider !== "" && model !== "") break;
  }
  if (provider === "" || model === "") {
    throw new Error(`Fix: ${key} needs a model ladder in the trio config.`);
  }
  return { provider, model, region, environment };
}

function modelOf(value, required) {
  if (value === "") {
    if (required) {
      throw new Error("Fix: set TRIO_MODEL or a model ladder rung. The model id is sent unchanged.");
    }
    return "";
  }
  if (/\s/.test(value) || value.length > 256) {
    throw new Error("Fix: the model id must be a single token. It is sent unchanged.");
  }
  return value;
}

function regionOf(value) {
  if (value === "") return "";
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/.test(value)) {
    throw new Error("Fix: region must look like ap-southeast-2.");
  }
  return value;
}

function teamOf(value) {
  if (value === undefined || value === "") return "";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(value)) {
    throw new Error("Fix: TRIO_TEAM must be a lowercase name.");
  }
  return value;
}

function providerPath(value) {
  if (value === undefined || value === "") return "";
  if (!value.startsWith("/") || value.includes("..") || /\s/.test(value)) {
    throw new Error("Fix: TRIO_PROVIDER_PATH must be an absolute path.");
  }
  return value;
}

function headersFrom(raw) {
  if (raw === undefined || raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Fix: TRIO_PROVIDER_HEADERS must be a JSON object of strings.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fix: TRIO_PROVIDER_HEADERS must be a JSON object of strings.");
  }
  const headers = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error("Fix: TRIO_PROVIDER_HEADERS values must be strings.");
    }
    headers[key] = value;
  }
  return headers;
}

function keyReady(env) {
  const named = pick(env.TRIO_API_KEY_ENV, "");
  if (named !== "") {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) {
      throw new Error("Fix: TRIO_API_KEY_ENV must name an environment variable.");
    }
    if (pick(env[named], "") === "") {
      throw new Error(`Fix: ${named} is empty. Put the provider key in that variable, not in config.`);
    }
    return named;
  }
  if (pick(env.TRIO_API_KEY, "") === "") {
    throw new Error("Fix: set TRIO_API_KEY or TRIO_API_KEY_ENV. Do not put the key in the trio config.");
  }
  return "TRIO_API_KEY";
}

function rejectConfigSecrets(configText) {
  if (
    /AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_|sk-[A-Za-z0-9]{10,}|BEGIN [A-Z ]*PRIVATE KEY/.test(
      configText,
    )
  ) {
    throw new Error("Fix: the trio config contains a key. Pass the key through the environment.");
  }
}

export function resolveProvider(env, configText) {
  const role = env.TRIO_ROLE ?? "";
  if (!Object.hasOwn(ROLES, role)) {
    throw new Error("Fix: TRIO_ROLE must be chief-of-staff, engineer, or tester.");
  }
  rejectConfigSecrets(configText);
  const fromFile = configText.trim() === "" ? null : readLadder(configText, role);
  const id = pick(env.TRIO_PROVIDER, fromFile?.provider ?? "");
  if (!PROVIDERS.has(id)) {
    throw new Error(
      `Fix: provider ${id || "(empty)"} is not built in. Use fake, bedrock, openai-compatible, litellm, or portkey.`,
    );
  }
  const environment = pick(env.TRIO_ENVIRONMENT, fromFile?.environment ?? "") || "free-box";
  if (!ENVIRONMENTS.has(environment)) {
    throw new Error("Fix: environment must be free-box, demo-server, or kubernetes.");
  }
  const settings = {
    role,
    team: teamOf(env.TRIO_TEAM),
    id,
    model: modelOf(pick(env.TRIO_MODEL, fromFile?.model ?? ""), id !== "fake"),
    region: regionOf(pick(env.AWS_REGION, pick(env.TRIO_REGION, fromFile?.region ?? ""))),
    environment,
    baseUrl: "",
    path: "",
    headers: {},
    apiKeyEnv: "",
  };
  if (id === "fake") return settings;
  if (id === "bedrock") {
    if (settings.region === "") {
      throw new Error("Fix: set AWS_REGION or region in the trio config for bedrock.");
    }
    return settings;
  }
  if (!OPENAI_SHAPED.has(id)) {
    throw new Error(`Fix: provider ${id} is not built in.`);
  }
  const baseUrl = pick(env.TRIO_BASE_URL, "");
  if (!/^https?:\/\//.test(baseUrl) || baseUrl.includes("@") || /\s/.test(baseUrl)) {
    throw new Error("Fix: TRIO_BASE_URL must be an http or https URL without credentials.");
  }
  return {
    ...settings,
    baseUrl,
    path: providerPath(env.TRIO_PROVIDER_PATH),
    headers: headersFrom(env.TRIO_PROVIDER_HEADERS),
    apiKeyEnv: keyReady(env),
  };
}
