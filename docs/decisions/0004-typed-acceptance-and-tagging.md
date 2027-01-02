# Typed acceptance criteria and mechanical tagging

## Status

Accepted

## Date

2027-01-01

## Context

Plain-English goals left acceptance criteria as prose. Journeys without acceptance-criterion tags passed a gate and failed proof.

## Decision

The planner writes one typed acceptance-criteria file. Each criterion has an id, a user outcome, given, when, then, a route, viewports, and the expected visible result. The builder brief, tag lint, coverage check, and proof read that file. A journey maps to a criterion only through an @ACn tag on the test or an enclosing describe. A title prefix is not accepted.

## Evidence

Recorded replays show an untagged journey fails and a describe tagged with the criterion id passes.

## Consequences

Incomplete criteria are rejected before a builder model call. Lint allows only the criterion ids in the recorded file.

## Supersedes

None.
