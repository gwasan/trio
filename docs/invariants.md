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
| The spike team scan refuses every constructor escape | COUNTEREXAMPLE FOUND | `bug: issue 8 computed constructor`, 4 runs, seed `20261216`. The shrunk input is `const k = "constructor"; f[k]`. `f["con" + "structor"]` is also missed. A literal `f["constructor"]` is still reported, so the scanner itself is running. The structural gate pull request is the fix. [Issue #8](https://github.com/gwasan/trio/issues/8). |
| A rename that only changes whitespace or a comment does not count as a new test | COUNTEREXAMPLE FOUND | `bug: R099 rename still counts as a test`, 6 runs, seed `20261216`. The shrunk input is name `a` with a comment added, git status `R099`. That destination is not rename-only, so a payments source change looks tested. The structural gate pull request is the fix. |
| An aliased `test` import counts as a real test call | COUNTEREXAMPLE FOUND | `bug: aliased test import should count`, 6 runs, seed `20261216`. The shrunk input is the alias `check`. `import { test as check }` and then `check()` is not a real call. No pull request is open for this fix. The property `bug: PR13 aliased test import is not a real call` locks today's rejection until this one is required. |

Counts: 4 proved, 3 hold under property testing, 4 counterexamples.

The counterexamples are left as they are. The rename check needs a whitespace-and-comment comparison. The spike team scan needs to see a constructor stored in a variable or built by joining strings, without refusing ordinary `items[i]`. The aliased import needs to count as `test()`. The spend meter is open pull request 15. A Playwright spec that spreads `{ retries: 2 }` into `configure` is not named by the source scan, and the gate still fails that run because the Playwright report shows a retry above 0. The known-counterexample tests are not skipped. Each one fails the gate when its property starts to hold, which is the signal to require it in the fix pull request.
