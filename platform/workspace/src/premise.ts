export type GateFailureClass =
  | "path-ownership"
  | "cross-repo-contract"
  | "automated-tests"
  | "syntax"
  | "missing-test"
  | "dockerfile"
  | "product-gate"
  | "empty-delivery"
  | "other";

export function classifyGateFailure(output: string): GateFailureClass {
  const text = output.toLowerCase();
  if (text.includes("owned paths") || text.includes("outside team") || text.includes("path ownership")) return "path-ownership";
  if (text.includes("contract") || text.includes("no backend route") || text.includes("does not exist in")) return "cross-repo-contract";
  if (text.includes("syntax check failed")) return "syntax";
  if (text.includes("without adding or updating an automated test") || text.includes("add automated tests")) return "missing-test";
  if (text.includes("automated tests failed")) return "automated-tests";
  if (text.includes("dockerfile")) return "dockerfile";
  if (text.includes("produced no change") || text.includes("empty delivery")) return "empty-delivery";
  if (text.includes("product gate") || text.includes("trio-product-gate")) return "product-gate";
  return "other";
}

const PLAIN: Record<GateFailureClass, string> = {
  "path-ownership": "the change keeps editing files this team is not allowed to change",
  "cross-repo-contract": "the website keeps calling a data-service route or field that does not exist",
  "automated-tests": "the automated tests keep failing for the same reason",
  syntax: "the written code keeps failing the syntax check",
  "missing-test": "the change keeps landing without an automated test",
  dockerfile: "the container file keeps failing its check",
  "product-gate": "the product gate keeps rejecting the change",
  "empty-delivery": "the builder keeps finishing without changing product code",
  other: "the same gate keeps rejecting the change",
};

const ALTERNATIVES: Record<GateFailureClass, readonly string[]> = {
  "path-ownership": [
    "Limit the change to paths this team owns.",
    "Ask the owning team for the files outside this team's paths.",
  ],
  "cross-repo-contract": [
    "Build only the pages that do not call a missing route.",
    "Add the missing route and fields in the data service first, then connect the website.",
  ],
  "automated-tests": [
    "Fix the behaviour the failing test describes before changing the test.",
    "Split the goal so the failing test is covered by a smaller change.",
  ],
  syntax: ["Rewrite the failing file so it parses.", "Restore the last version that passed and apply a smaller edit."],
  "missing-test": ["Add a runtime test for the changed behaviour.", "Keep the source change and add the missing test in the same delivery."],
  dockerfile: ["Repair the container file so it builds and starts.", "Keep the existing container file and change only application code."],
  "product-gate": ["Fix the product-gate error named in the failure.", "Reduce the change to the files the product gate accepts."],
  "empty-delivery": ["Make the requested product change instead of only delivery metadata.", "Ask for a narrower goal that names the files to change."],
  other: ["Change the approach instead of repeating the same fix.", "Narrow the goal to one acceptance criterion and build that first."],
};

export function premiseReport(failureClass: GateFailureClass, failure: string): string {
  const excerpt = failure.replace(/\s+/g, " ").trim().slice(0, 280);
  const alternatives = ALTERNATIVES[failureClass].map((item, index) => String(index + 1) + ". " + item).join(" ");
  return (
    "Stopped after two attempts with the same approach failed the same gate. " +
    "Premise: " +
    PLAIN[failureClass] +
    ". " +
    (excerpt === "" ? "" : "The gate said: " + excerpt + " ") +
    "Alternatives: " +
    alternatives
  );
}

export function failureSignature(output: string): string {
  return output.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function repeatedApproach(
  previous: { readonly failureClass: GateFailureClass; readonly signature: string } | undefined,
  current: { readonly failureClass: GateFailureClass; readonly signature: string },
): boolean {
  if (previous === undefined || previous.failureClass !== current.failureClass) return false;
  if (current.failureClass === "other") return previous.signature === current.signature;
  return true;
}
