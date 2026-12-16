export const approvalActions = ["spec", "deploy", "cross_team", "spend", "send", "delete"] as const;

export type ApprovalAction = (typeof approvalActions)[number];

export interface ApprovalRecord {
  action: ApprovalAction;
  by: "owner";
}

/** Send and delete do not run until the owner has said yes. */
export function requireOwnerYes(action: "send" | "delete", approval: ApprovalRecord | undefined): void {
  if (approval === undefined || approval.action !== action || approval.by !== "owner") {
    throw new Error(`Fix: ${action} needs the owner's yes before it runs.`);
  }
}
