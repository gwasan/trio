const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isSafeId(value: string): boolean {
  return safeId.test(value);
}

export function plain(value: string, fallback: string): string {
  const cleaned = value.replaceAll(/[<>]/g, "").replaceAll(/\s+/g, " ").trim();
  const chosen = cleaned === "" ? fallback : cleaned;
  return chosen.length > 400 ? chosen.slice(0, 400) : chosen;
}
