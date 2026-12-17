# Named evidence

A work item spec lists the evidence the tester returns. The gate checks each item for the head commit. Screenshot and trace files are not produced here. The capture tool writes them at the path below.

```markdown
---
identifier: payments-20261217-01
team: payments
checks:
  - { number: 1, says: "The refund screen shows the refused message", test: "apps/payments/api/tests/refund.test.ts" }
evidence:
  - { kind: test, ref: "apps/payments/api/tests/refund.test.ts" }
  - { kind: screenshot, ref: "payments/refund.png" }
  - { kind: trace, ref: "payments/trace.zip" }
  - { kind: file, ref: "payments/notes.txt" }
---
```

`kind` is `test`, `screenshot`, `trace`, or `file`.

- `test`: `ref` is a test file in the head commit that the gate runs.
- `screenshot`, `trace`, and `file`: `ref` is a relative path. The file is `evidence/<commit>/<ref>` on disk or in that commit. `<commit>` is the full head sha. A screenshot begins with the PNG signature. A trace begins with the zip signature.
