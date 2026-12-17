export const team = "{{team}}" as const;

export function health(): { readonly status: "ok" } {
  return { status: "ok" };
}

export function title(): string {
  return team;
}
