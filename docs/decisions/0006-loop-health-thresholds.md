# Loop-health thresholds and gated automation

## Status

Accepted

## Date

2027-01-01

## Context

Without per-attempt records, the loop cannot show whether it has reached high trust.

## Decision

Write one JSON record per builder attempt, including failed and aborted attempts: saved trajectory, attempt number, tokens, cost, gate result, proof result, human catches, and the merged or reverted outcome. Proposed thresholds, not taken from an external standard: high trust means at least 80 percent of agent changes merged, 1.5 or fewer attempts per accepted change, 0 human catches and 0 reverts over the window. Factory means at least 90 percent merged and 1.2 or fewer attempts. Multiple builder candidates, a browser healer, a critic, and a reviewer model stay off below high trust. Triggers, scheduled runs, merge-queue automation, and auto-merge stay off below factory. An override needs a dated decision record.

## Evidence

The thresholds are a proposal recorded here so later measurements have a fixed bar.

## Consequences

Automation stays off until the recorded loop health meets the threshold.

## Supersedes

None.
