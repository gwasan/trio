/** Portal order. Must match REQUIRED_TEAMS in platform/gate/src/teams.ts. */
export const TEAMS = ["payments", "orders", "catalog", "accounts", "support"] as const;

export type PortalTeam = (typeof TEAMS)[number];
