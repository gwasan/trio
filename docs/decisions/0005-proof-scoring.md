# Proof scoring: fail-to-pass plus pass-to-pass

## Status

Accepted

## Date

2027-01-01

## Context

Proof matched tests to criteria by reading text, and a passing new journey did not show that earlier journeys still passed.

## Decision

Read the Playwright JSON reporter. A change is proven only when its tagged acceptance journeys pass and journeys that passed before still pass. A new acceptance journey must fail on the parent commit. If the parent commit cannot be checked out, built, or started, proof fails.

## Evidence

Scoring uses reporter status, not log text.

## Consequences

A change that breaks an earlier passing journey is rejected. A new journey that already passes on the parent is rejected. A parent commit that cannot be checked, built, or started is also rejected.

## Supersedes

None.
