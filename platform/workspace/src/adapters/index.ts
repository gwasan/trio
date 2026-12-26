import { nestjsAdapter } from "./nestjs.ts";
import { nextjsAdapter } from "./nextjs.ts";
import { nodeAdapter } from "./node.ts";
import type { StackAdapter } from "./types.ts";

const adapters = new Map<string, StackAdapter>([
  [nodeAdapter.id, nodeAdapter],
  [nextjsAdapter.id, nextjsAdapter],
  [nestjsAdapter.id, nestjsAdapter],
]);

export function registerStackAdapter(adapter: StackAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function listStackAdapters(): readonly StackAdapter[] {
  return [...adapters.values()];
}

export function resolveStackAdapter(stack: string | undefined, root?: string): StackAdapter {
  if (stack !== undefined && stack !== "") {
    const named = adapters.get(stack);
    if (named !== undefined) return named;
  }
  if (root !== undefined) {
    if (nextjsAdapter.detect(root)) return nextjsAdapter;
    if (nestjsAdapter.detect(root)) return nestjsAdapter;
  }
  return nodeAdapter;
}

export function detectStackId(root: string): string {
  return resolveStackAdapter(undefined, root).id;
}

export type { ScaffoldFile, StackAdapter } from "./types.ts";
export { nestjsAdapter } from "./nestjs.ts";
export { nextjsAdapter, UI_UX_GUIDELINES } from "./nextjs.ts";
export { nodeAdapter } from "./node.ts";
