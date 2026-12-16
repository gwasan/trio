/** Names both the runtime scan and the team-folder scan refuse. */
export const PROTOTYPE_ESCAPES = [
  "Reflect",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getPrototypeOf",
] as const;

export const PROTOTYPE_ESCAPE_NAMES: ReadonlySet<string> = new Set(PROTOTYPE_ESCAPES);
