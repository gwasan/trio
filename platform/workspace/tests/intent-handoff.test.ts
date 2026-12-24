import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyIntent } from "../src/intent.ts";

const teams = ["lookup", "verification", "alerts", "operations", "architecture", "compliance-sre"] as const;

test("a feature brief that mentions a later handoff stays a feature for the current team", () => {
  const intent = classifyIntent(
    "for the lookup team itself to build a contact search, also raise a handoff later",
    teams,
  );
  assert.equal(intent.kind, "feature");
  if (intent.kind === "feature") {
    assert.match(intent.request, /lookup team itself to build/i);
  }
});

test("an explicit handoff names only a configured team", () => {
  const intent = classifyIntent("Need a cross-team handoff to verification for the lookup contract", teams);
  assert.equal(intent.kind, "handoff");
  if (intent.kind === "handoff") assert.equal(intent.targetTeam, "verification");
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
  const verification = classifyIntent("Need a written handoff to the verification team for the lookup contract", teams);
  assert.equal(verification.kind, "handoff");
  if (verification.kind === "handoff") assert.equal(verification.targetTeam, "verification");

  const alerts = classifyIntent("Write a cross-team handoff for the alerts squad", teams);
  assert.equal(alerts.kind, "handoff");
  if (alerts.kind === "handoff") assert.equal(alerts.targetTeam, "alerts");
});

test("a long product brief that mentions a written cross-team handoff stays a feature", () => {
  const intent = classifyIntent(
    "Build a mobile-first contact lookup web app for customers. Customers search by phone or email and see verified contact cards. When identity checks are required, the lookup team should use a written cross-team handoff to verification. Include a Dockerfile, automated tests, and a health endpoint.",
    teams,
  );
  assert.equal(intent.kind, "feature");
  if (intent.kind === "feature") assert.match(intent.request, /contact lookup web app/i);
});
