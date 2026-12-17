---
identifier: payments-week-old
team: payments
state: cancelled
size: small
checks:
  - { number: 1, says: "The old fare was cancelled", test: "old", screen: false }
moves:
  - { at: "2026-12-01", from: requested, to: cancelled }
---

# An old cancelled fare
