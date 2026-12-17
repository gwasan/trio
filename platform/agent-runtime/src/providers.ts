/**
 * The adapters the provider registry builds without a module path.
 * The runtime registry is typed on this list, and the model schema is generated from it.
 */
export const BUILT_IN_ADAPTERS = ["bedrock", "openai-compatible"] as const;

export type BuiltInAdapter = (typeof BUILT_IN_ADAPTERS)[number];

export function isBuiltInAdapter(value: string): value is BuiltInAdapter {
  return (BUILT_IN_ADAPTERS as readonly string[]).includes(value);
}

/** A configured adapter module: a relative or absolute path, or a script file name. */
export function isModulePath(value: string): boolean {
  return (
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.endsWith(".mjs") ||
    value.endsWith(".js") ||
    value.endsWith(".cjs") ||
    value.endsWith(".ts")
  );
}

/** True when the registry can resolve a ladder `provider`: a built-in, a `providers` name, or a module path. */
export function isRegisteredProvider(provider: string, configured: Iterable<string>): boolean {
  if (isBuiltInAdapter(provider) || isModulePath(provider)) return true;
  for (const name of configured) {
    if (name === provider) return true;
  }
  return false;
}
