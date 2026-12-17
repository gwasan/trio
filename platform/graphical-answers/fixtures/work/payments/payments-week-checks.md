---
identifier: payments-week-checks
team: payments
state: waiting-owner-yes
checks:
  - { number: 1, says: "The fare amount is present", test: "checks", screen: false }
  - { number: 2, says: "The fare currency is present", test: "checks", screen: false }
  - { number: 3, says: "The fare date is present", test: "checks", screen: false }
moves:
  - { at: "2026-12-11", from: requested, to: spec-drafted }
  - { at: "2026-12-13", from: spec-drafted, to: waiting-owner-yes }
---

# Three checks on a fare
