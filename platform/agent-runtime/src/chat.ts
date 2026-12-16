const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The portal chat panel posts here. The reply names the team's chief of staff. */
export function acceptTeamChat(team: string, text: string): string {
  if (!TEAM_NAME.test(team)) throw new Error("Fix: the team name is not allowed.");
  const message = text.trim();
  if (message === "") throw new Error("Fix: the message is empty.");
  if (message.length > 2000) throw new Error("Fix: the message is too long.");
  return `Chief of staff (${team}): ${message}`;
}
