# Engineering agent model policy is checked against a run record

## Status

Accepted

## Date

2027-01-01

## Context

Engineering cloud agents are meant to run on an approved model. The choice was kept in chat and in memory. On 2027-01-01 a launch on the approved model was refused, and four agents then started on another model. No refusal of a later switch to the approved model was recorded, and nothing in the repository showed the difference.

## Decision

Every cloud-agent run has one line in docs/agent-runs.jsonl. config/schema/agent-runs.schema.json defines the fields. Records are appended in order, and a field that is not known is the string unknown. A refused attempt is its own line with the exact refusal text, and it does not count as a run.

A pull request from a branch named v*-cloud* fails when that branch has no run record, or when its latest run used a model other than claude-opus-5-6 or grok-5. An unknown model fails. The one exception needs two recorded refusals of claude-opus-5-6 before that run: one for the launch and one for the model switch on the same agent. A launch refused before an agent exists has a null agentId and counts for the branch it names.

A steering message that cannot change the model is a limit of steering. It is a note, not a refusal.

## Evidence

The record is backfilled with the runs of 2027-01-01. All their times are approximate. They come from the operator's log, except the last run, which uses the timestamp of the message that started it. Replaying the record as of 14:25 +11:00 fails all four branches, because the latest run with a known start time used grok-4.7 and no switch refusal is recorded. A replay leaves out runs whose start time is unknown. The later run on claude-opus-5-6 passes.

## Consequences

The attribution job in CI and the local gate both run platform/gate/src/check-agent-runs.ts. A new cloud-agent branch needs its run record before its pull request can pass. Only the latest run is judged, so earlier work on another model passes once an approved model has taken over the branch. The record is written by the people and agents it describes, so review still has to compare it with the run itself.

## Supersedes

None.
