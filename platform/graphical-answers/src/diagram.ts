import type { FeatureMove } from "./features.ts";
import { edgeLabel, legalEdge, type TransitionTable } from "./states.ts";

export type Diagram = {
  readonly source: string;
  readonly states: readonly string[];
};

const safeState = /^[A-Za-z][A-Za-z0-9-]{0,40}$/;

export function stateDiagram(moves: readonly FeatureMove[], table: TransitionTable): Diagram | undefined {
  const edges = new Map<string, { from: string; to: string }>();
  for (const move of moves) {
    if (!safeState.test(move.from) || !safeState.test(move.to)) continue;
    if (!legalEdge(table, move.from, move.to)) continue;
    edges.set(`${move.from}\t${move.to}`, { from: move.from, to: move.to });
  }
  if (edges.size === 0) return undefined;
  const used = new Set<string>();
  for (const edge of edges.values()) {
    used.add(edge.from);
    used.add(edge.to);
  }
  const states = table.states.filter((state) => used.has(state));
  const lines = ["stateDiagram-v2"];
  for (const state of states) lines.push(`  state "${state}" as ${alias(state)}`);
  for (const edge of edges.values()) {
    lines.push(`  ${alias(edge.from)} --> ${alias(edge.to)}: ${edgeLabel(table, edge.from, edge.to)}`);
  }
  return { source: lines.join("\n"), states };
}

function alias(state: string): string {
  return `s_${state.replaceAll("-", "_")}`;
}
