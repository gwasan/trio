# One shared monorepo target per workspace

## Status

Accepted

## Date

2027-01-01

## Context

A workspace delivers into one product repository. Separate targets split ownership and make overlap checks unreliable.

## Decision

Each workspace has one shared monorepo target. Teams own paths inside that repository.

## Evidence

Delivery overlap is recorded against the shared target and its pull requests.

## Consequences

A second delivery of the same goal is refused while an earlier pull request is still open, unless that pull request is closed with a recorded reason.

## Supersedes

None.
