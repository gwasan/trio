import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyIntent } from "../src/intent.ts";

const teams = ["team-a", "team-b", "team-c", "operations", "architecture", "platform-team"] as const;

test("a feature brief that mentions a later handoff stays a feature for the current team", () => {
  const intent = classifyIntent(
    "for the team-a team itself to build a contact search, also raise a handoff later",
    teams,
  );
  assert.equal(intent.kind, "feature");
  if (intent.kind === "feature") {
    assert.match(intent.request, /team-a team itself to build/i);
  }
});

test("an explicit handoff names only a configured team", () => {
  const intent = classifyIntent("Need a cross-team handoff to team-b for the lookup contract", teams);
  assert.equal(intent.kind, "handoff");
  if (intent.kind === "handoff") assert.equal(intent.targetTeam, "team-b");
});

test("handoff detection never fabricates a team name such as build", () => {
  const intent = classifyIntent("Write a cross-team handoff to build the contact search", teams);
  assert.equal(intent.kind, "handoff");
  if (intent.kind === "handoff") assert.equal(intent.targetTeam, undefined);
});

test("the scripted gate handoff request still targets the named peer", () => {
  const intent = classifyIntent("Write a cross-team handoff to orders.", ["payments", "orders"]);
  assert.equal(intent.kind, "handoff");
  if (intent.kind === "handoff") assert.equal(intent.targetTeam, "orders");
});

test("handoff parser matches configured teams named as a team or squad", () => {
  const verification = classifyIntent("Need a written handoff to the team-b team for the lookup contract", teams);
  assert.equal(verification.kind, "handoff");
  if (verification.kind === "handoff") assert.equal(verification.targetTeam, "team-b");

  const alerts = classifyIntent("Write a cross-team handoff for the team-c squad", teams);
  assert.equal(alerts.kind, "handoff");
  if (alerts.kind === "handoff") assert.equal(alerts.targetTeam, "team-c");
});

test("a long product brief that mentions a written cross-team handoff stays a feature", () => {
  const intent = classifyIntent(
    "Build a mobile-first catalog search web app for customers. Customers search by phone or email and see verified result cards. When identity checks are required, the team-a team should use a written cross-team handoff to team-b. Include a Dockerfile, automated tests, and a health endpoint.",
    teams,
  );
  assert.equal(intent.kind, "feature");
  if (intent.kind === "feature") assert.match(intent.request, /catalog search web app/i);
});
