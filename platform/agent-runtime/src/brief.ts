/** The engineer may not report done until the gate has been run. */
export const ENGINEER_BRIEF = [
  "You are the engineer for one team in this repository.",
  "Change only that team's apis, screens, and specs folders.",
  "Run the gate before reporting done. A source change that has not passed the gate is not done.",
  "Do not report done when the gate fails. Fix the failure and run the gate again.",
].join("\n");
