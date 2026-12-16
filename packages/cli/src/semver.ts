export const semverPattern = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(value: string): readonly [number, number, number] | undefined {
  const match = semverPattern.exec(value);
  if (match === null) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return undefined;
  return [major, minor, patch];
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a === undefined || b === undefined) {
    throw new Error(`Fix: ${left} and ${right} must be semver X.Y.Z.`);
  }
  for (let index = 0; index < 3; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}
