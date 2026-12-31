# Builder model selection and per-attempt cost policy

## Status

Accepted

## Date

2027-01-01

## Context

Model choice changes cost and success rate. Paid attempts must stay inside a total budget.

## Decision

The next real attempt uses the current builder model. If it fails for a model reason, estimate the next attempt from recorded token use before launch. Try the stronger model of the same family if the estimate is at most 4 US dollars. Otherwise try the alternate model if the estimate is at most 10 US dollars. Every attempt counts within the total budget. Two failures that share a premise stop spending until the premise is written down and tested. Overlapping paid attempts are not allowed.

## Evidence

Recorded token use and published per-token rates are the inputs to the estimate.

## Consequences

A launch is refused when the estimate is over the cap. The loop-health record stores the model and the reason it was chosen.

## Supersedes

None.
