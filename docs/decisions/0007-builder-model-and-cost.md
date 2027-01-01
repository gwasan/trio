# Builder model selection and per-attempt cost policy

## Status

Accepted

## Date

2027-01-01

## Context

Model choice changes cost and success rate. Paid attempts must stay inside a total budget. A weaker earlier candidate is no longer used.

## Decision

Estimate the next paid attempt from recorded token use before launch. Use the first Bedrock candidate when that estimate is under 4 US dollars. Otherwise use the fallback candidate when the estimate is 10 US dollars or less. Both stay inside the 42 US dollar total. After a model failure of the first candidate, use the fallback under the same caps. Two failures that share a premise stop spending until the premise is written down and tested. Overlapping paid attempts are not allowed. Every model role resolves to one pinned model id. The pin is model-agnostic: the check fails when a role resolves to a different id or to an unpinned id.

Configuration holds only the single pinned id: one entry in the model list and one rung for each role. The schemas reject a second rung and a configured fallback, and a team overlay cannot name another model. The fallback candidate lives only in the model policy code. The policy applies it as an override for one attempt and records the reason. It is never written to configuration, so the next attempt starts again from the pinned id unless the policy selects the override again.

The pinned model stays `global.zai.glm-5.3` for v0.5.11. Its end of life is 2027-01-30, from the AWS Bedrock GLM 5.3 model card at https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-zai-glm-5-3.html. `config/base.yaml` records that date and that source. The pinned-model check warns from 30 days before end of life, starting 2026-12-31, and fails from 14 days before end of life, starting 2027-01-16. The failure names the re-pin and issue #311.

## Evidence

Published coding-benchmark results and recorded token use with published per-token rates are the inputs to the order and the estimate.

## Consequences

A launch is refused when the estimate is over the cap or the remaining total. The attempt cap comes from the selected model: 4 US dollars for the pinned model and 10 US dollars for the fallback, bounded by the remaining total. A budget file cannot keep a fallback attempt at the pinned model's cap. The loop-health record stores the model and the reason it was chosen. A config check fails when any role is unpinned or disagrees with the single pinned id. From 2026-12-31 the pinned-model check warns that the pin must be replaced. From 2027-01-16 it fails until the model is re-pinned. Issue #311 tracks that re-pin.

## Supersedes

The earlier order that started with the weaker candidate of the same family.
