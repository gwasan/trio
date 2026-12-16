---
identifier: payments-week-big
team: payments
state: escalated
size: big
checks:
  - { number: 1, says: "The large fare is recorded", test: "big", screen: false }
moves:
  - { at: "2026-12-10", from: requested, to: spec-drafted }
  - { at: "2026-12-11", from: spec-drafted, to: waiting-owner-yes }
  - { at: "2026-12-12", from: waiting-owner-yes, to: building }
  - { at: "2026-12-13", from: building, to: gate-checks }
  - { at: "2026-12-14", from: gate-checks, to: escalated }
---

# Record a large fare change
