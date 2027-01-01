# Builder model selection and per-attempt cost policy

## Status

Accepted

## Date

2027-01-01

## Context

Model choice changes cost and success rate. Paid attempts must stay inside a total budget. A weaker earlier candidate is no longer used.

## Decision

Estimate the next paid attempt from recorded token use before launch. Use the first Bedrock candidate when that estimate is under 4 US dollars. Otherwise use the fallback candidate when the estimate is 10 US dollars or less. Both stay inside the 42 US dollar total. After a model failure of the first candidate, use the fallback under the same caps. Two failures that share a premise stop spending until the premise is written down and tested. Overlapping paid attempts are not allowed. Every model role resolves to one pinned model id. The pin is model-agnostic: the check fails when a role resolves to a different id or to an unpinned id.

## Evidence

Published coding-benchmark results and recorded token use with published per-token rates are the inputs to the order and the estimate.

## Consequences

A launch is refused when the estimate is over the cap or the remaining total. The loop-health record stores the model and the reason it was chosen. A config check fails when any role is unpinned or disagrees with the single pinned id.

## Supersedes

The earlier order that started with the weaker candidate of the same family.
