# The gate reports every static failure together

## Status

Accepted

## Date

2027-01-01

## Context

The gate stopped at the first failing check. Which message a delivery saw then depended on where each check sat in the order. Moving checks around fixed one recorded case and hid another.

## Decision

Before the product's own tests run, the gate runs the cheap independent static checks: path ownership, the rule that a product source change needs a test change, and the acceptance tag and coverage checks. It reports every failure from those checks together, then stops. The product's own tests run only after all of those checks pass. The builder feedback stays a compact summary, and the full log stays in .git/trio-gate-full.log.

## Evidence

The recorded unmarked-refactor refusal, the ownership refusals, and the recorded untagged-journey replays each still show their required message.

## Consequences

A required failure message no longer depends on check order. A delivery can see more than one fix at once.

## Supersedes

None.
