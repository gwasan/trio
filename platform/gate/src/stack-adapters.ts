/**
 * A stack whose rules fit config/schema/stack.schema.json needs no adapter.
 * Register at most one adapter per stack id, and only when a check cannot be
 * written as profile data. config/stacks/<id>.yaml sets `adapter` to that id.
 */
export type StackAdapter = {
  readonly id: string;
};

export const stackAdapters: Readonly<Record<string, StackAdapter>> = {};
