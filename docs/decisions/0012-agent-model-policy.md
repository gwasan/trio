# Every engineering commit traces to a run on an approved model

## Status

Accepted

## Date

2027-01-01

## Context

Engineering cloud agents are meant to run on an approved model. The choice was kept in chat and in memory. On 2027-01-01 a launch on the approved model was refused, and four agents then started on another model. No refusal of a later switch to the approved model was recorded, and nothing in the repository showed the difference. Checking only the latest run on a branch would hide that earlier work once an approved model took over.

## Decision

Every cloud-agent run has one line in docs/agent-runs.jsonl, and config/schema/agent-runs.schema.json defines the fields. Records are appended in order. A field that is not known is the string unknown. A refused attempt is its own line with the exact refusal text and no commits.

Each record lists the full hashes of the commits that run pushed. A commit belongs to at most one record. When the run that pushed a commit is not clear, the commit goes in a record with the event unknown and the model unknown.

On every pull request, whatever the head branch is named, every commit from base to head must trace to a compliant run. The check reads the range from the pull request and does not skip a branch by its name. A compliant run used claude-opus-5-6 or grok-5. A run on another model is compliant only when a launch refusal and a switch refusal of claude-opus-5-6 both cover it. A refusal is account-wide. It covers a run that starts after the refusal and before the next successful claude-opus or grok-5 run in the record. A run or a refusal with an unknown start time is not covered. A launch refused before an agent exists has a null agentId.

The only other way through is a later record with the event adopt, written by a compliant run. It names the full hash of each commit that run reviewed, with a one-line verdict for each. Commits that change only docs/ or recorded fixtures are exempt, by the same rule as decision 0010. A commit named by a dated Attribution override is allowed by the same list the attribution check reads.

A steering message that cannot change the model is a limit of steering. It is a note, not a refusal.

## Evidence

The record is backfilled with the runs of 2027-01-01. All their start times are approximate. They come from the operator's log, except where a note says otherwise. Commits are matched to runs by commit time, branch, and author where those are clear. Before any adopt record, the range bdbe463..4b61d5b fails and names f27f6bf and f6a5cdd, which trace to runs on grok-4.7.

## Consequences

The attribution job in CI and the local gate both run platform/gate/src/check-agent-runs.ts. Without a configured base, the local gate uses the nearest release branch. A commit cannot contain its own hash, so a run records its code commits in a later commit that changes only docs/. Rebasing or cherry-picking changes the hash, and the new commit needs its own record. A merge commit that brings in code is a commit like any other. The record is written by the people and agents it describes, so review still has to compare it with the run itself.

## Supersedes

None.
