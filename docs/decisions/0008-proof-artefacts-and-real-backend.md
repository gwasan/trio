# Proof artefacts and the real backend

## Status

Accepted

## Date

2027-01-01

## Context

A reviewer needs to see the running product, and a mocked network can hide a broken backend.

## Decision

Proof journeys record video, a screenshot at each acceptance point, and a trace at 1280 and 390 widths. Merge is refused if those artefacts are missing. Proof journeys must not mock network routes.

## Evidence

Proof already stores screenshots, a recording, and a trace, and checks them before merge.

## Consequences

A proof journey that intercepts the network fails lint. Missing artefacts block merge.

## Supersedes

None.
