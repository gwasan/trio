import { readFileSync } from "node:fs";

import { parse } from "yaml";

export type GraphicalConfig = {
  readonly enabled: boolean;
  readonly tokenEnv: string;
  readonly repository: string;
};

export type AppUiSource = {
  readonly gitUrl?: string;
  readonly ui?: Record<string, unknown>;
};

const fallback: GraphicalConfig = {
  enabled: false,
  tokenEnv: "GITHUB_TOKEN",
  repository: "gwasan/trio",
};

const tokenName = /^[A-Z][A-Z0-9_]{0,63}$/;
const tokenRef = /^env:[A-Z][A-Z0-9_]{0,63}$/;
const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** owner/repo from an https git URL. A credential in the URL is ignored. */
export function repositoryFromGitUrl(url: string | undefined): string | undefined {
  if (url === undefined || !url.startsWith("https://") || url.includes("@")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const parts = parsed.pathname.replace(/\.git$/, "").split("/").filter((part) => part !== "");
  if (parts.length < 2) return undefined;
  const name = `${parts[0]}/${parts[1]}`;
  return repositoryName.test(name) ? name : undefined;
}

/**
 * The app overlay wins for the fields it sets. A missing flag stays off.
 * A token that is not env:NAME is left unused. The repository falls back to
 * the app git URL, then to the defaults.
 */
export function graphicalSettings(base: GraphicalConfig, source?: AppUiSource): GraphicalConfig {
  if (source === undefined) return base;
  const ui = source.ui;
  const repoField = ui !== undefined && typeof ui.github_repository === "string" && repositoryName.test(ui.github_repository)
    ? ui.github_repository
    : undefined;
  const tokenField = ui !== undefined && typeof ui.github_token === "string" && tokenRef.test(ui.github_token)
    ? ui.github_token.slice("env:".length)
    : undefined;
  const enabled = ui !== undefined && "graphical_answers" in ui ? ui.graphical_answers === true : base.enabled;
  return {
    enabled,
    tokenEnv: tokenField !== undefined && tokenName.test(tokenField) ? tokenField : base.tokenEnv,
    repository: repoField ?? repositoryFromGitUrl(source.gitUrl) ?? base.repository,
  };
}

function readDocument(file: string): AppUiSource | undefined {
  let parsed: unknown;
  try {
    parsed = parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const gitUrl = isRecord(parsed.git) && typeof parsed.git.url === "string" ? parsed.git.url : undefined;
  const ui = isRecord(parsed.ui) ? parsed.ui : undefined;
  return {
    ...(gitUrl === undefined ? {} : { gitUrl }),
    ...(ui === undefined ? {} : { ui }),
  };
}

export function readGraphicalConfig(file: string, appFile?: string): GraphicalConfig {
  const defaults = graphicalSettings(fallback, readDocument(file));
  if (appFile === undefined) return defaults;
  return graphicalSettings(defaults, readDocument(appFile));
}
