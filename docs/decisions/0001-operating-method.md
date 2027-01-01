# Operating method

## Status

Accepted

## Date

2027-01-01

## Context

Agent work needs a deterministic loop: a written rule is weaker than a check, and a check is weaker than a design that makes the mistake impossible.

## Decision

Follow the loop rule: fix the design, then add a check, then write a rule. Move from low trust to high trust only on recorded evidence. Adopt a proven pattern before inventing one. Engine development may use cloud coding agents; product building may not.

## Evidence

The repository instructions require deterministic checks and evidence before a change is called done.

## Consequences

Later changes add a check when a mistake repeats. A repeated failure on the same premise stops further attempts until the premise is tested.

## Supersedes

None.
