# Invariants

Implicit rules the code relies on. State and concurrency rules are in `specs/platform/model/WorkItem.tla` and were checked with TLC (tla2tools 1.8.0, SHA-256 `b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7`). TLC generated 140 states and found 71 distinct states. No invariant failed. Property rows use fast-check seed `20261216`.

| Invariant | Status | Evidence |
| --- | --- | --- |
| A work item is in one state | PROVED | TLC invariant `OneState`. `st` is one variable, and every reached state is in the yaml list. 71 distinct states. |
| Retries never exceed the bound | PROVED | TLC invariant `RetriesBounded` (`retries <= MaxRetries`, MaxRetries is 2). The same rule holds under property testing: `bug: PR2 retries stay within the bound`, 12 runs, seed `20261216`. The shrunk pre-fix input is 3 failures. |
| Nothing ships without approval, a gate pass, and a test pass | PROVED | TLC invariant `ShippedNeedsGateAndApproval`. `deployed` and `verified` require `approved`, `okGate`, `okTest`, and `deployed`. 71 distinct states. |
| Every transition in `config/transitions.yaml` is reachable from the first state | PROVED | Exhaustive walk in `platform/gate/src/transition-graph.ts`. 24 transitions, 0 unreachable. `pnpm config:check` fails if one appears. |
| Spec ids are unique across teams, including `.MD` and files directly under `specs/` | HOLDS UNDER PROPERTY TESTING | `bug: PR7 duplicate spec ids` and `bug: PR13 MD and specs root duplicates`. 8 runs each, seed `20261216`. |
| A password field is a `secret://` reference, and a token-shaped string is refused | HOLDS UNDER PROPERTY TESTING | `bug: PR4 secret value in config` (12 runs) and `bug: PR4 raw token in config` (8 runs), seed `20261216`. |
| The author's review does not approve a team they do not own | HOLDS UNDER PROPERTY TESTING | `bug: PR4 author approval does not cover another team`. 8 runs, seed `20261216`. |
| Spend never decreases, and a cap stops further model calls | COUNTEREXAMPLE FOUND | `main` has no spend counter. `config/base.yaml` names spend as an approval, and the AWS budget only warns. Nothing records tokens or refuses a second call, so a decrease cannot be detected and a cap cannot trip. The meter is in open PR 15. |
| The spike team scan refuses every constructor escape | COUNTEREXAMPLE FOUND | `inspectTimerSource` on `apis/orders/src/index.ts` with scope `team` returns no hits for `const k = "constructor"; f[k]` and for `f["con" + "structor"]`. It does hit `f.constructor` and `f["constructor"]`. Issue #8 is still open. |
| A rename that only changes whitespace or a comment does not count as a new test | COUNTEREXAMPLE FOUND | Git status `R099` from `apis/payments/tests/a.test.ts` to `apis/payments/tests/b.test.ts` sets `renameOnly` to empty. With a payments source change, `missingTeamTestProblems` returns no problem, so the rename counts as the required test. |

Counts: 4 proved, 3 hold under property testing, 3 counterexamples.

The three counterexamples are left as they are. The rename check needs a whitespace-and-comment comparison. Banning every computed key in the spike team scan would also refuse ordinary `items[i]`. The spend meter is the open PR 15 work. A Playwright spec that spreads `{ retries: 2 }` into `configure` is not named by the source scan, and the gate still fails that run because the Playwright report shows a retry above 0.
