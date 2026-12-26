import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { HandoffRecord } from "../../team-store/src/index.ts";
import { DEFAULT_BOTS } from "./bots.ts";
import { flowGraphSchema, type FlowGraph, type GraphEdge, type GraphNode, type TargetRepo } from "./schema.ts";

const SKIP = new Set([".git", "node_modules", "dist", "test-results", "tests", ".trio", ".trio-delivery"]);

export type GraphInput = {
  readonly team: string;
  readonly targetRepos: readonly TargetRepo[];
  readonly targetRoot?: string;
  readonly changedPaths?: readonly string[];
  readonly handoffs?: readonly HandoffRecord[];
};

function walkDirs(root: string, dir: string, found: string[], depth: number): void {
  if (depth > 3 || !existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    const rel = relative(root, path).replaceAll("\\", "/");
    found.push(rel);
    walkDirs(root, path, found, depth + 1);
  }
}

function nodeType(path: string): GraphNode["type"] {
  if (/(^|\/)(web|ui|app|pages|client)(\/|$)/i.test(path)) return "application";
  if (/(^|\/)(api|server|service|services)(\/|$)/i.test(path)) return "service";
  if (/(^|\/)(db|data|store|sqlite|postgres)(\/|$)/i.test(path)) return "store";
  if (/(^|\/)(agent|agents|bot|bots)(\/|$)/i.test(path)) return "agent";
  return "group";
}

function edgeLabel(from: GraphNode, to: GraphNode): string {
  if (from.type === "customer") return "User action";
  if (to.type === "application") return "Page request";
  if (to.type === "service") return "Backend call";
  if (to.type === "store") return "Data read/write";
  if (to.type === "agent") return "Agent handoff";
  if (to.type === "handoff") return "Written handoff";
  return "Depends on";
}

function changed(path: string, changedPaths: readonly string[]): boolean {
  return changedPaths.some((item) => item === path || item.startsWith(`${path}/`) || path.startsWith(`${item}/`));
}

function nodeId(prefix: string, value: string): string {
  const raw = `${prefix}${value}`.replaceAll(/[^A-Za-z0-9._:-]/g, "-");
  return raw.slice(0, 128);
}

function handoffTitle(source: string, target: string): string {
  const cap = (value: string) => value.replace(/\b\w/g, (letter) => letter.toUpperCase());
  return `${cap(source)} → ${cap(target)}`;
}

export function buildFlowGraph(input: GraphInput): FlowGraph {
  const changedPaths = input.changedPaths ?? [];
  const nodes: GraphNode[] = [
    {
      id: "customer",
      type: "customer",
      title: "Customer",
      path: "customer",
      owner: input.team,
      attributes: [{ label: "Entry", value: "Starts every flow" }],
      changed: false,
      column: 0,
    },
  ];
  const edges: GraphEdge[] = [];
  const customer = nodes[0];
  if (customer === undefined) throw new Error("Fix: the customer node is missing.");

  const folders: string[] = [];
  if (input.targetRoot !== undefined && existsSync(input.targetRoot)) {
    walkDirs(input.targetRoot, input.targetRoot, folders, 0);
  }

  const productRoots = input.targetRepos.map((repo) => repo.name);
  const fallbackRoots = productRoots.length > 0 ? productRoots : [input.team];
  const productPath = fallbackRoots[0] ?? input.team;

  for (const path of fallbackRoots) {
    const node: GraphNode = {
      id: nodeId("mod:", path),
      type: "group",
      title: path,
      path,
      owner: input.team,
      attributes: [
        { label: "Owner", value: input.team },
        { label: "Path", value: path },
      ],
      changed: changed(path, changedPaths),
      column: 1,
    };
    nodes.push(node);
    edges.push({
      id: nodeId("e:", `${customer.id}:${node.id}`),
      from: customer.id,
      to: node.id,
      label: edgeLabel(customer, node),
    });
  }

  for (const dir of folders.slice(0, 16)) {
    const parentPath = dir.includes("/") ? dir.split("/").slice(0, -1).join("/") : productPath;
    const parent = nodes.find((node) => node.path === parentPath) ?? nodes.find((node) => node.path === productPath);
    const node: GraphNode = {
      id: nodeId("mod:", dir),
      type: nodeType(dir),
      title: dir.split("/").at(-1) ?? dir,
      path: dir,
      owner: input.team,
      attributes: [{ label: "Folder", value: dir }],
      changed: changed(dir, changedPaths),
      column: (parent?.column ?? 1) + 1,
    };
    if (nodes.some((item) => item.id === node.id)) continue;
    nodes.push(node);
    if (parent !== undefined) {
      edges.push({
        id: nodeId("e:", `${parent.id}:${node.id}`),
        from: parent.id,
        to: node.id,
        label: edgeLabel(parent, node),
      });
    }
  }

  for (const repo of input.targetRepos) {
    const host = nodes.find((node) => node.path === repo.name) ?? nodes[1];
    if (host === undefined) continue;
    host.attributes.push({ label: "Repository", value: repo.repo });
    if (repo.deployUrl !== undefined) host.attributes.push({ label: "Live URL", value: repo.deployUrl });
  }

  const agentColumn = Math.max(2, ...nodes.map((node) => node.column)) + 1;
  const host = nodes.find((node) => node.type === "service") ?? nodes.find((node) => node.type !== "customer") ?? customer;
  for (const bot of DEFAULT_BOTS) {
    const node: GraphNode = {
      id: nodeId("agent:", bot.id),
      type: "agent",
      title: bot.role,
      path: bot.id,
      owner: input.team,
      attributes: [
        { label: "Role", value: bot.role },
        { label: "Limits", value: bot.limits },
      ],
      changed: false,
      column: agentColumn,
    };
    nodes.push(node);
    edges.push({
      id: nodeId("e:", `${host.id}:${node.id}`),
      from: host.id,
      to: node.id,
      label: "Agent handoff",
    });
  }

  let handoffColumn = agentColumn + 1;
  for (const handoff of input.handoffs ?? []) {
    const node: GraphNode = {
      id: nodeId("handoff:", handoff.id),
      type: "handoff",
      title: handoffTitle(handoff.sourceTeam, handoff.targetTeam),
      path: handoff.issueUrl.slice(0, 240),
      owner: handoff.targetTeam,
      attributes: [
        { label: "Issue", value: handoff.issueUrl.slice(0, 240) },
        { label: "Status", value: handoff.status },
        { label: "Contract", value: (handoff.summary ?? "Written handoff").slice(0, 240) },
      ],
      changed: true,
      column: handoffColumn,
    };
    nodes.push(node);
    const from = nodes.find((item) => item.owner === handoff.sourceTeam && item.type !== "customer") ?? nodes[1] ?? customer;
    edges.push({
      id: nodeId("e:", `${from.id}:${node.id}`),
      from: from.id,
      to: node.id,
      label: "Written handoff",
    });
    handoffColumn += 1;
  }

  return flowGraphSchema.parse({ root: "customer", nodes, edges });
}

export function customerFlowMermaid(input: {
  readonly team: string;
  readonly title: string;
  readonly repos: readonly TargetRepo[];
}): string {
  const product = (input.repos[0]?.name ?? input.team).replaceAll(/[^A-Za-z0-9]+/g, "");
  const label = input.title.replaceAll(/["[\]]/g, "").slice(0, 48) || product;
  return [
    "flowchart LR",
    `  Customer["Customer"] --> App["${label}"]`,
    `  App --> Page["GET /"]`,
    `  App --> Health["GET /health"]`,
  ].join("\n");
}

export function buildCustomerFlowGraph(input: GraphInput & { readonly title?: string }): FlowGraph {
  const product = input.targetRepos[0]?.name ?? input.team;
  const title = (input.title ?? product).slice(0, 120);
  const nodes: GraphNode[] = [
    {
      id: "customer",
      type: "customer",
      title: "Customer",
      path: "customer",
      owner: input.team,
      attributes: [{ label: "Entry", value: "Starts every flow" }],
      changed: false,
      column: 0,
    },
    {
      id: "app",
      type: "application",
      title,
      path: product,
      owner: input.team,
      attributes: [{ label: "Owner", value: input.team }],
      changed: true,
      column: 1,
    },
    {
      id: "page",
      type: "service",
      title: "Home page",
      path: "/",
      owner: input.team,
      attributes: [{ label: "Route", value: "GET /" }],
      changed: false,
      column: 2,
    },
    {
      id: "health",
      type: "service",
      title: "Health check",
      path: "/health",
      owner: input.team,
      attributes: [{ label: "Route", value: "GET /health" }],
      changed: false,
      column: 2,
    },
  ];
  const edges: GraphEdge[] = [
    { id: "e:customer:app", from: "customer", to: "app", label: "User action" },
    { id: "e:app:page", from: "app", to: "page", label: "Page request" },
    { id: "e:app:health", from: "app", to: "health", label: "Health check" },
  ];
  let handoffColumn = 3;
  for (const handoff of input.handoffs ?? []) {
    const node: GraphNode = {
      id: nodeId("handoff:", handoff.id),
      type: "handoff",
      title: handoffTitle(handoff.sourceTeam, handoff.targetTeam),
      path: handoff.issueUrl.slice(0, 240),
      owner: handoff.targetTeam,
      attributes: [
        { label: "Issue", value: handoff.issueUrl.slice(0, 240) },
        { label: "Status", value: handoff.status },
        { label: "Contract", value: (handoff.summary ?? "Written handoff").slice(0, 240) },
      ],
      changed: true,
      column: handoffColumn,
    };
    nodes.push(node);
    edges.push({
      id: nodeId("e:", `app:${node.id}`),
      from: "app",
      to: node.id,
      label: "Written handoff",
    });
    handoffColumn += 1;
  }
  return flowGraphSchema.parse({ root: "customer", nodes, edges });
}
