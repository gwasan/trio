import { join } from "node:path";

import type { ComponentCatalog } from "./catalog.ts";
import { stateDiagram } from "./diagram.ts";
import { readFeatures, type Feature } from "./features.ts";
import { mergedPullRequests } from "./github.ts";
import { fixtureRoot } from "./paths.ts";
import { latestTo, readTransitions, windowMoves } from "./states.ts";
import { isSafeId, plain } from "./text.ts";

export type DataRow = {
  readonly id: string;
  readonly values: Readonly<Record<string, string>>;
};

export type ToolResult = {
  readonly tool: string;
  readonly title: string;
  readonly rows: readonly DataRow[];
  readonly diagram?: string;
  readonly states?: readonly string[];
};

export type ToolContext = {
  readonly catalog: ComponentCatalog;
  readonly team: string;
  readonly appRoot: string;
  readonly transitionsFile: string;
  readonly fixtures: boolean;
  readonly now: Date;
  readonly token: string;
  readonly tokenEnv: string;
  readonly repository: string;
};

const runners: Readonly<Record<string, (context: ToolContext) => Promise<ToolResult>>> = {
  list_pull_requests: listPullRequests,
  list_specs: listSpecs,
  query_work_items: queryWorkItems,
  read_transitions: readTransitionRows,
};

export function registeredTools(): readonly string[] {
  return Object.keys(runners);
}

export async function runTool(name: string, context: ToolContext): Promise<ToolResult> {
  const run = runners[name];
  if (run === undefined) throw new Error("Fix: that data tool is not registered.");
  const result = await run(context);
  return { ...result, rows: result.rows.filter((row) => safeRow(row, context.token)) };
}

async function listPullRequests(context: ToolContext): Promise<ToolResult> {
  const pulls = await mergedPullRequests({
    repository: context.repository,
    token: context.token,
    tokenEnv: context.tokenEnv,
    fixtures: context.fixtures,
    fixtureFile: join(fixtureRoot(), "merged-prs.json"),
  });
  return {
    tool: "list_pull_requests",
    title: "Merged pull requests",
    rows: pulls.filter((pull) => isSafeId(pull.number)).map((pull) => ({
      id: pull.number,
      values: {
        number: pull.number,
        title: plain(pull.title, pull.number),
        merged: plain(pull.merged, pull.number),
      },
    })),
  };
}

async function listSpecs(context: ToolContext): Promise<ToolResult> {
  return {
    tool: "list_specs",
    title: "Features",
    rows: features(context).map((feature) => featureRow(feature, "")),
  };
}

async function queryWorkItems(context: ToolContext): Promise<ToolResult> {
  const items = features(context);
  const moves = await windowMoves(items, context.appRoot, context.team, context.now, context.catalog.windowDays, context.fixtures);
  const table = readTransitions(context.transitionsFile);
  const diagram = stateDiagram(
    moves.filter((move) => table.edges.some((edge) => edge.from === move.from && edge.to === move.to)),
    table,
  );
  const rows = items.map((feature) => featureRow(feature, latestTo(moves, feature.id) ?? ""));
  const result: ToolResult = { tool: "query_work_items", title: "Last week's work", rows };
  if (diagram === undefined) return result;
  return { ...result, diagram: diagram.source, states: diagram.states };
}

async function readTransitionRows(context: ToolContext): Promise<ToolResult> {
  const table = readTransitions(context.transitionsFile);
  return {
    tool: "read_transitions",
    title: "Transitions",
    rows: table.edges.flatMap((edge) => {
      const id = `${edge.from}-${edge.to}`;
      if (!isSafeId(id)) return [];
      return [{ id, values: { from: edge.from, to: edge.to, when: plain(edge.when, "when") } }];
    }),
  };
}

function features(context: ToolContext): readonly Feature[] {
  const root = context.fixtures ? join(fixtureRoot(), "work") : join(context.appRoot, "specs");
  return readFeatures(root, context.team, context.catalog.size).filter((feature) => isSafeId(feature.id));
}

function featureRow(feature: Feature, latest: string): DataRow {
  const values: Record<string, string> = {
    identifier: feature.id,
    summary: plain(feature.summary, feature.id),
    state: feature.state,
    size: feature.size,
    checks: String(feature.checks),
  };
  if (latest !== "") values.latest = latest;
  return { id: feature.id, values };
}

function safeRow(row: DataRow, token: string): boolean {
  if (!isSafeId(row.id)) return false;
  const joined = Object.values(row.values).join(" ");
  if (token !== "" && joined.includes(token)) return false;
  return !/[<>]/.test(joined);
}
