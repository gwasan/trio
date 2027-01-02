# One gate shared by the builder and the evaluator

## Status

Accepted

## Date

2027-01-01

## Context

The builder's self-check and the evaluator's gate diverged, so work was handed in that later failed.

## Decision

The builder and the evaluator call the same gate script. An in-loop hook runs that gate when the builder stops, and it sends a gate failure back into the builder session. The pinned builder runtime cannot block stopping, and the run exits when the session goes idle, so the outer retry loop and the delivery-stamp check stay as the backstop.

Playwright and axe are Trio's own gate tools. Trio links them from the injectable checker source root, whose default is `/opt/playwright/node_modules`. When a product already has its own installed copy, that copy wins. Trio never writes those dependencies into a product `package.json`. The gate fails closed when the checker source is empty and the product has no installed copy.

## Evidence

The delivery stamp must match the tree that is handed in. A hand-in without a passing stamp is refused.

## Consequences

The hook is a best-effort in-loop run. It does not replace the outer loop or the stamp until a replay shows the hook catching failures by itself.

## Supersedes

None.
