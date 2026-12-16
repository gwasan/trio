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

/** The send path. It does not deliver until the owner has approved send. */
export function send(message: string, approval: ApprovalRecord | undefined): string {
  requireOwnerYes("send", approval);
  const text = message.trim();
  if (text === "") throw new Error("Fix: the message is empty.");
  return text;
}

/** The delete path. It does not remove anything until the owner has approved delete. */
export function deleteRecord(id: string, approval: ApprovalRecord | undefined): string {
  requireOwnerYes("delete", approval);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Error("Fix: the id is not allowed.");
  return id;
}
