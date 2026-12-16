export const to = "0.1.0";

export function migrate(files: ReadonlyMap<string, string>): Map<string, string> {
  return new Map(files);
}
