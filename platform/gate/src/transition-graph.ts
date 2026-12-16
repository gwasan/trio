export type TransitionEdge = { readonly from: string; readonly to: string; readonly when: string };

/**
 * Every transition is reachable when a walk from the first state can take it.
 * The walk ignores guard text: the edge exists, so a work item can be in the
 * from-state and then take it. This is exhaustive on a finite graph.
 */
export function unreachableTransitions(
  states: readonly string[],
  transitions: readonly TransitionEdge[],
): TransitionEdge[] {
  const start = states[0];
  if (start === undefined) return [...transitions];
  const out = new Map<string, TransitionEdge[]>();
  for (const edge of transitions) {
    const list = out.get(edge.from) ?? [];
    list.push(edge);
    out.set(edge.from, list);
  }
  const visited = new Set<string>();
  const queue = [start];
  const used = new Set<TransitionEdge>();
  while (queue.length > 0) {
    const state = queue.shift();
    if (state === undefined || visited.has(state)) continue;
    visited.add(state);
    for (const edge of out.get(state) ?? []) {
      used.add(edge);
      if (!visited.has(edge.to)) queue.push(edge.to);
    }
  }
  return transitions.filter((edge) => !used.has(edge));
}
