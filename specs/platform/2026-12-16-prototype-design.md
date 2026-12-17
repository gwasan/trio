# Prototype design: five teams, one chief of staff, engineer and tester each

Date: 16 December 2026
Status: draft for approval by Gaurav. Merging this pull request is the approval (rollout step a).
Source: the agent-team research page, plus decisions made on 16 December 2026.

## Summary

Build one monorepo, gwasan/trio, where five teams each change their own service interface and screen. Each team has its own chief of staff, engineer and tester agents. A deterministic gate decides what merges, and a human approves anything that cannot be undone. The goal is to prove the full loop on five teams at the lowest cost, then reuse the same design for professional work.

Cost rules for the whole prototype (decided 16 December 2026):

1. Build and test on the existing free box with Docker Compose.
2. The Amazon Web Services server runs only for demos and is stopped otherwise. One command starts it and one command stops it.
3. Models come from Amazon Bedrock. The cheapest open-weight model that passes is the default. A bigger model is used for a task only after the cheap one fails a check.
4. Agents wake only on events. They never poll.
5. Nothing is created on Amazon Web Services without Gaurav's yes.

## 1. Goal and success criteria

**Goal.** Prove that five teams can each change their own part, in isolation, through the chief of staff, engineer and tester loop, with every rule enforced by code.

**Success criteria.** The prototype is done when every check below passes. Each check is a command or a recorded run, not an opinion.

| Number | Check | How it is measured |
|---|---|---|
| S1 | The app starts with test data from a fresh clone using one command (`make start`). | All services report healthy. Target: under five minutes. The target is a proposal. |
| S2 | TypeScript strict mode is on everywhere, and a team cannot loosen it. | `tsc` passes. A fixture team file that turns strict off fails the gate. |
| S3 | Boundary lint blocks imports across team lines. | A fixture import into another team's internal file fails. An import through the other team's public entry point passes. |
| S4 | The scope check blocks cross-team changes. | A fixture pull request that touches two teams' folders fails without the second owner's approval, and passes with it. |
| S5 | Configuration is validated. | Fixtures with an unknown key, a secret value, or an overlay that changes approval rules are rejected. Valid files pass. |
| S6 | The state machine allows only the listed moves. | A unit test tries every pair of states. Only the 24 moves in section 5 succeed. In this table, S stands for success check. |
| S7 | Each team link shows only that team. | Logging in to one team's link cannot read another team's chat, work items or routines. A wrong password is refused. |
| S8 | Memory is separate per team. | A fact stored for one team is not returned when another team recalls it. |
| S9 | Agents cannot exceed their permissions. | Negative tests: the engineer cannot push to main, cannot change another team's folder or the platform area, and the tester cannot change code. |
| S10 | One real request for the first team reaches Verified. | The record shows: chat message, spec pull request, owner approval, build pull request, gate pass, tester verdict with evidence at the exact commit, owner approval, deploy, production check. |
| S11 | Teams two to five each pass S1 to S9 and one small request to Verified. | Same tests, run per team. |
| S12 | Cost rules hold. | No Amazon Web Services resource exists before approval. Monthly cost stays under the existing budget alert of 50 US dollars. |

## 2. Out of scope

- Single sign-on, Kubernetes, stronger sandboxing and more than five teams. See section 15.
- Real customer data, real payments, or any production system.
- Sending email, chat messages or posts. Agents have no send tool.
- Open-weight models run on our own graphics processors.
- Traces and dashboards (OpenLLMetry and Langfuse). Structured logs are enough for now.
- Any extra layer between agents and models. Each agent's model is set in configuration.
- Buying a domain name. See open question 4.
- Changing anything in any other repository.

## 3. Architecture and components

**Conclusion.** Five small services plus per-task sandboxes, all containers, all behind open standards, so any part can be swapped.

| Part | Choice | Licence (verified on the research page) | How it runs |
|---|---|---|---|
| Portal | Small TypeScript web app, owned by the platform group | Our code | One container. Serves the team links and the chat panel |
| Chief of staff | Google Agent Development Kit | Apache-2.0 | One container per team, idle until an event arrives |
| Memory | SQLite, behind our own three-call contract: remember, recall, forget | Our code | One file, memory.sqlite |
| Engineer | OpenHands | MIT | One throwaway sandbox container per task |
| Tester | Playwright, plus the Playwright Model Context Protocol server for exploring | Apache-2.0 | One throwaway sandbox container per task |
| Contract checks | Spectral, oasdiff, Schemathesis | Apache-2.0, Apache-2.0, MIT | Scripts in the gate |
| Configuration checks | check-jsonschema | Apache-2.0 | Script in the gate |
| Boundary lint | dependency-cruiser | MIT | Script in the gate |
| Gate | GitHub Actions | Hosted service, not open source. The runner is MIT | Workflows in the repository |
| Models | Amazon Bedrock, open-weight models | Hosted service. Models are open-weight | Called through each agent's model setting |

**Standards at each swap point.** Tools use Model Context Protocol. Agents talk to each other over Agent2Agent. Each service interface has an OpenAPI file, written first. Steps between agents are events. Memory has our own three-call contract because no open standard exists for it. The research page has the full swap table.

**Changes from the research page.**

- The portal has its own chat panel that talks to the team's chief of staff over one HTTP endpoint. LibreChat is not in the prototype. It stays a swap option. Reason: the per-team link, password and scoped view are simpler in our own small app. See open question 5.
- The page named a paid model key. The prototype uses Amazon Bedrock instead, with no separate key (section 14).

**How agents wake.** An agent wakes on one of three events and does nothing between events. No agent polls.

| Event | Source | Reaches the agent through |
|---|---|---|
| A chat message | The team's link in the portal | The chief of staff's HTTP endpoint |
| A routine's schedule | The team's routines file in configuration | A timer in the runtime that sleeps until the next due time. It makes no model call until a routine is due |
| A GitHub event | A GitHub webhook: pull request opened or merged, review given, gate finished | The runtime's event endpoint, signed with a shared secret |

Every event carries a unique identifier. Handling the same identifier twice does nothing.

**Agent to agent.** The chief of staff hands a task to the engineer and then the tester over Agent2Agent. The task contract is: task file and repository in, branch and pull request out. GitHub pull requests remain the visible record of every handoff.

Unverified: Agent2Agent exposure in the TypeScript version of Google Agent Development Kit. The research page checked the Python function `to_a2a`. A search on 16 December 2026 found an Agent2Agent guide and option types for the TypeScript version, but I did not run it. If it fails, the chief of staff runs in Python behind the same endpoint and the rest stays TypeScript.

## 4. Repository layout

**Conclusion.** One folder per team for its interface and screen, one folder per team for its specs and configuration, and shared parts owned by the platform group.

```text
trio/
  CODEOWNERS
  Makefile                       # make start, make gate TEAM=<team>, make gate-all
  apps/<team>/api/                   # team-owned: OpenAPI file, source, tests
    openapi.yaml
    src/index.ts                 # implementation entry. a nestjs stack also has src/main.ts
    src/public.ts                # the one file another team may import
    tests/
  apps/<team>/web/                # team-owned: the team's screen and its Playwright tests
    src/index.ts                 # implementation entry. a nextjs stack also has app or pages
    src/public.ts                # the one file another team may import
    tests/
  specs/
    platform/                    # shared design, platform-owned (this file lives here)
    <team>/                      # that team's work items, team-owned
  config/
    base.yaml                    # platform-owned
    schema/                      # JSON Schema files, platform-owned
    transitions.yaml             # platform-owned, must equal the table in code
    stacks/                      # one YAML profile per stack, platform-owned
    teams/<team>/                # team-owned
      team.yaml                  # overlay: stack, model ladder, extra checks, tools
      routines.yaml              # the team's routines
  platform/                      # all platform-owned
    tsconfig/                    # strict TypeScript settings
    lint/                        # boundary lint rules
    gate/                        # gate scripts
    agent-runtime/               # event endpoint, state machine, sandbox launcher
    portal/                      # the web app
  deploy/                        # platform-owned
    compose.yaml                 # one box and demo server
    demo-up and demo-down        # one command each (section 14)
  .github/workflows/             # platform-owned: one gate workflow per team, one for platform
```

The team name is the folder name everywhere. The five working team names are payments, orders, catalog, accounts and support. They are a proposal. See open question 1.

Memory and secrets are not in the repository. Memory lives in a named Docker volume. Secrets live in a local file outside the repository on the free box, and in AWS Secrets Manager on the demo server.

**Order of fixes.** When something goes wrong, fix it in this order: change the design so the mistake cannot be written, then add a deterministic check, then add a written rule only as a last resort. Example: the engineer cannot change another team's folder because its credential is limited to its own paths (design), the scope check fails if it tries (check), and a sentence in this spec only explains why.

## 5. The work state machine

**Conclusion.** One work item moves through 11 states. Code decides every move. A typed state field allows only the moves below, and the gate refuses a pull request that makes any other move. Every team uses the same machine. The team is a field on the work item.

The chart below is generated from `config/transitions.yaml`. The label on each arrow is that move's `when`. The gate rejects a hand edit.

```mermaid
stateDiagram-v2
    [*] --> Requested
    Requested --> SpecDrafted: always
    Requested --> Cancelled: always
    SpecDrafted --> WaitingOwnerYes: always
    SpecDrafted --> Cancelled: always
    WaitingOwnerYes --> Building: always
    WaitingOwnerYes --> SpecDrafted: always
    WaitingOwnerYes --> Cancelled: always
    Building --> GateChecks: always
    Building --> Cancelled: always
    GateChecks --> Testing: always
    GateChecks --> Building: retries-left
    GateChecks --> Escalated: retry-limit-reached
    GateChecks --> Cancelled: always
    Testing --> WaitingDeployYes: always
    Testing --> Building: retries-left
    Testing --> Escalated: retry-limit-reached
    Testing --> Cancelled: always
    WaitingDeployYes --> Deployed: always
    WaitingDeployYes --> Building: owner-no
    WaitingDeployYes --> Cancelled: always
    Deployed --> Verified: always
    Deployed --> Escalated: production-fail
    Escalated --> Building: reset-retries
    Escalated --> Cancelled: always
    Verified --> [*]
    Cancelled --> [*]
```

**The 11 states and every allowed move.** There are 24 moves: 17 forward, back and escalation moves, plus 7 cancellations. Any other move is refused.

| State | Owner | Allowed next states | What triggers each move |
|---|---|---|---|
| Requested | Chief of staff | Spec drafted. Cancelled | A request arrives: chat message, routine, another team's issue, or a problem found in production. The chief of staff picks it up. The owner can cancel |
| Spec drafted | Chief of staff | Waiting for owner's yes. Cancelled | The chief of staff opens a spec pull request. The spec check passes: every acceptance check has a stated test. The owner can cancel |
| Waiting for owner's yes | Team owner | Building. Spec drafted. Cancelled | The owner merges the spec pull request (yes). The owner requests changes (back to Spec drafted). The owner cancels |
| Building | Engineer | Gate checks. Cancelled | The engineer opens a build pull request. The owner can cancel |
| Gate checks | The gate | Testing. Building. Escalated. Cancelled | The gate passes. The gate fails with retries left. The gate fails with no retries left. The owner can cancel |
| Testing | Tester | Waiting for deploy yes. Building. Escalated. Cancelled | The tester passes the exact commit. The tester fails it with retries left. The tester fails it with no retries left. The owner can cancel |
| Waiting for deploy yes | Team owner | Deployed. Building. Cancelled | The owner merges the build pull request (yes). The owner requests changes (back to Building). The owner cancels |
| Deployed | Deploy workflow | Verified. Escalated | The production check passes. The production check fails, and the deploy rolls back to the previous version |
| Verified | None (final) | None | None |
| Escalated | Team owner | Building. Cancelled | The owner sends it back with the retry count reset to 0. The owner cancels |
| Cancelled | None (final) | None | None |

Count of moves: Requested 2, Spec drafted 2, Waiting for owner's yes 3, Building 2, Gate checks 4, Testing 4, Waiting for deploy yes 3, Deployed 2, Escalated 2. The total is 24. Seven are cancellations, from every state before Deployed, and Escalated has its own cancel among the 17.

**Retry rules.**

- The retry limit is 2. It is set in configuration (`state_machine.retry_limit`) and the schema allows 0 to 3.
- One counter per work item. Each gate failure and each tester failure adds 1. A failure while the counter is already 2 sends the item to Escalated instead of Building.
- The owner saying no at Waiting for deploy yes does not add to the counter.
- A failed production check goes straight to Escalated. There is no retry.
- Sending an item back from Escalated resets the counter to 0.

**Enforcement in code.**

- The work item is a file, `specs/<team>/<identifier>.md`, named from the work item id and not from a slug, with a typed `state` field in its header. Only the agent runtime writes that field, one commit per move, with the message `move <identifier>: <from> -> <to>`. A second spec with the same work item id fails the gate.
- The transition table is one typed constant in `platform/agent-runtime`. The gate script rejects any change to the state field that is not in the table, or whose conditions do not hold. Example: Building needs a merged spec pull request.
- `config/transitions.yaml` is the list of states and moves. A test checks that it equals the table in code. The Mermaid block in this file is generated from that file. A check fails with a diff if that block, the TLA+ `Next` actions, and the yaml file do not list the same states and moves.
- After the spec pull request merges, the acceptance check text is locked. A build pull request that edits it fails the gate. Changing a check needs a new spec pull request.
- Model check: on 16 December 2026 I model-checked this machine with TLA+ (TLC), retry limit 2, with these invariants: types are valid, building needs approval, testing needs a passed gate, waiting for deploy needs a passed test, deployed needs a deploy, and retries stay within the limit. TLC found no error (71 distinct states). I also made one deliberate bug (owner says no skips approval) and TLC caught it. The model checks the allowed paths, not the code. It was run at retry limit 2 only. Rerun it if the limit or the moves change. The model files are `specs/platform/model/WorkItem.tla` and `WorkItem.cfg`. The gate downloads pinned TLA+ tools and runs TLC. State names in the model are the names in `config/transitions.yaml`. Terminal states stutter, so a deadlock is a failure unless that state is declared with `\* INTENDED_DEADLOCK`.
- Stalled work. If an agent step fails for outside reasons, the item stays in its state with a stalled marker and the owner is told on the team's page (section 11). Stalled is a marker, not a twelfth state.

## 6. Agent permissions

**Conclusion.** Each agent can do the least it needs. Agents never hold keys for deploying, sending or spending, and no agent can merge.

| Actor | Can | Cannot |
|---|---|---|
| Chief of staff (one per team) | Read the repository. Open spec pull requests that change only `specs/<team>/` and `config/teams/<team>/`. Read and write its own team's memory. Hand tasks to the engineer and tester over Agent2Agent. Answer chat | Change code. Touch another team's folders or memory. Merge. Deploy. Send anything. Change platform files or approval rules |
| Engineer (sandbox per task) | Change only `apps/<team>/api/` and `apps/<team>/web/`. Push to branches named `work/<team>/<identifier>`. Open a build pull request. Run commands inside its sandbox | Push to main. Merge. Change another team's folder, the platform area or CODEOWNERS. Hold deploy or production credentials. Reach production data |
| Tester (sandbox per task) | Read the repository. Start the app at one exact commit with test data. Run the acceptance checks and explore with Playwright. Post a verdict and evidence on that commit | Change code. Merge. Deploy. Hold production credentials |
| Team owner (Gaurav in the prototype) | Approve or merge the spec and build pull requests. Approve cross-team changes for that team's folders. Cancel or send back | Nothing is blocked, but each action is recorded |
| Platform group (Gaurav in the prototype) | Change platform-owned files. Approve cross-team changes in them | Teams cannot loosen what the platform group owns |
| Gate (GitHub Actions) | Run checks. Report pass or fail. Run the deploy workflow on main only | Skip a check |
| Portal | Show a team its own data. Receive chat messages | Approve anything. Merge. Hold agent credentials |

How the limits are enforced: the engineer's credential is a GitHub credential that can write branches only, so it cannot push to main (relies on branch protection, see section 8). The scope check in the gate rejects any build pull request whose changed files fall outside the engineer's team folders. Memory calls carry the team from the service credential, never from the request body. Tests S4, S8 and S9 prove each limit.

## 7. Configuration

**Conclusion.** Every runtime setting lives in versioned files that a schema checks. Changing how a team runs is a pull request, not a code change.

- Files are YAML or JSON. One JSON Schema file per kind of file lists the allowed keys and values. The gate runs check-jsonschema.
- `config/base.yaml` holds shared settings. Each team has an overlay in `config/teams/<team>/`. The gate merges the base and the overlay, then checks the result.
- The overlay may set only: model ladder, extra checks (it can add checks, never remove them), tools, and routines. The schema rejects an overlay that touches approval rules, the state machine or the platform checks.
- Secrets appear only as references, for example `secret://team-payments-password`. The `secret://` prefix is our own naming, not a standard. A check rejects anything that looks like a key or password value.
- What lives in configuration: models, agents and roles, tools and Model Context Protocol servers, memory backend, the retry limit, gates per team, team ownership (must match CODEOWNERS), approval rules, routines and schedules, limits, and environment.

Example (illustrative format):

```yaml
# config/base.yaml
version: 1
environment: free-box          # free-box, demo-server, or kubernetes
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:              # cheapest first; every agent uses this ladder
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
      - { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0 }
      - { provider: bedrock, name: openai.gpt-oss-120b-1:0 }
    step_up_after_failures: 1   # first failure moves to the next model
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
      - { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0 }
      - { provider: bedrock, name: openai.gpt-oss-120b-1:0 }
    step_up_after_failures: 1
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
      - { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0 }
      - { provider: bedrock, name: openai.gpt-oss-120b-1:0 }
memory: { backend: sqlite, file: memory.sqlite }
state_machine: { retry_limit: 2, transitions_file: config/transitions.yaml }
approvals: { spec: owner, deploy: owner, cross_team: owner, spend: owner, send: owner, delete: owner }
limits: { max_open_work_items_per_team: 3, sandbox_minutes: 30 }

# config/teams/payments/team.yaml
team: payments
extra_checks: []
```

The numbers under `limits` are proposals. Every agent uses the approved ladder: `openai.gpt-oss-20b-1:0`, then `qwen.qwen3-coder-30b-a3b-v1:0`, then `openai.gpt-oss-120b-1:0`. `qwen.qwen3-coder-480b-a35b-v1:0` is allowed only as an overlay. The model identifiers appear in the Bedrock model list for the Sydney region (see section 14).

## 8. Checks and gates

**Conclusion.** One gate script runs the same checks on a laptop, on the free box and in GitHub Actions. Each team has its own path-filtered workflow, and any platform change runs every team's checks.

| Check | Tool | Fails when |
|---|---|---|
| Configuration | check-jsonschema | A file breaks its schema, contains a secret value, or the overlay changes forbidden keys |
| Types | TypeScript strict mode | Any type error, or a team file loosens platform settings |
| Boundaries | dependency-cruiser | An import crosses team lines other than through a public entry point |
| Contracts | Spectral, oasdiff, Schemathesis | The OpenAPI file is invalid, has an unapproved breaking change, or the running service differs from it |
| Tests | Team unit tests and Playwright tests | Any test fails, or an acceptance check has no test |
| Scope | Our script | Changed files fall outside the author's team folders, without that owner's approval |
| Ownership | Our script | CODEOWNERS and the team list in configuration disagree |
| State machine | Our script | A work item file makes a move not in the table, or a locked check text changed |
| Drift | Our test | The transition table, `config/transitions.yaml` and the Mermaid block in this file differ |

**Merge rules.** Branch protection on main requires: the gate, a tester verdict on the current commit, and a review from the code owners of the changed folders. A new commit makes the old verdict invalid. Code owner protection holds today only because CODEOWNERS gives @gwasan every path and admins can bypass branch protection.

**Deploy.** The deploy workflow runs only on main, after the owner merges. The owner's merge is the deploy yes.

**Approval sources.** Approvals happen in GitHub, by the owner's own account. The team password never approves anything.

Unverified: whether GitHub's free plan for private repositories supports branch protection and required code owner review. Check in rollout step b before relying on it. If it does not, the options are upgrading the plan (needs Gaurav's yes) or a different enforcement. Also unverified: CODEOWNERS on a personal repository accepts individual accounts only, not teams, so the prototype lists Gaurav as every owner. Because the author of a pull request cannot approve their own, agents open pull requests under a separate identity (open question 3).

## 9. Demo interface

**Conclusion.** One web app. Each team has its own link and password, and sees only its own agents and routines.

| Link | Shows |
|---|---|
| `/team/<team>` | Login with that team's password |
| `/team/<team>/chat` | Chat with the team's chief of staff |
| `/team/<team>/work` | The team's work items, their state, and links to the spec, pull request, verdict and evidence |
| `/team/<team>/routines` | The team's routines and next run time. Creating one is a request to the chief of staff, which opens a pull request on the team's configuration |

Rules:

- Passwords are checked on the server. The team comes from the login session, never from the request. Failed logins are rate limited.
- A team sees its own chief of staff, engineer, tester and routines. It sees nothing of other teams.
- Approvals are not in the portal. The portal shows a link to the pull request in GitHub. Anyone with the team password can chat and look, but only the owner can approve.
- Demo viewers can start work by chatting, which costs money. The limit `max_open_work_items_per_team` and the budget alert cap that exposure.
- Teams either set routines or talk to their chief of staff, which hands the work to the engineer and tester.
- Single sign-on replaces passwords later (section 15).

## 10. Data and secrets

| Data | Where | Rule |
|---|---|---|
| Team passwords (stored as hashes) | Free box: a local file outside the repository. Demo server: AWS Secrets Manager | One secret per team. Never in the repository. Shared with demo viewers by Gaurav outside the repository |
| Model access | Amazon Bedrock through existing Amazon Web Services credentials | No separate model key. Credentials never in the repository |
| GitHub credentials for agents | Per agent, outside the repository, limited as in section 6 | No deploy, merge or admin right |
| Memory | One Docker volume, filtered by team. The service opens a SQLite file with node:sqlite | Never in the repository. No backup in the prototype, loss is accepted |
| Test data | In the repository, fake only | No real people or real payments |
| Evidence | GitHub Actions artifacts and verdict on the commit | Contains test data only |

Unverified: that SQLite keeps teams apart reliably. S8 tests it. If S8 fails, each team gets its own memory file, which is heavier.

## 11. Error handling and retries

**Conclusion.** Fail loudly, retry a little, then hand to a human. Nothing retries forever and nothing raises its own spending.

| Failure | What happens |
|---|---|
| Gate fails | Back to Building with the failure log, retry counter plus 1. The next attempt uses the next model in the ladder (section 14) |
| Tester fails | Same as above, with the verdict and evidence attached |
| Retry limit reached | Escalated. The owner decides: send back (counter reset) or cancel |
| Production check fails | Automatic rollback to the previous version, then Escalated |
| A model call or sandbox step fails for an outside reason | Up to 3 attempts with growing waits. Then the item stays in its state, marked stalled, and the owner sees it on the team's work page |
| Sandbox runs over `sandbox_minutes` | Sandbox is killed, counted as a failed attempt |
| Memory is down | Chat says memory is unavailable. No new work item starts |
| Budget alert or model access error | Model calls stop. Items stall. Agents never raise a limit |
| Same event arrives twice | Ignored, by the event identifier |

## 12. Testing and evidence

- Every spec lists acceptance checks. Each has a number, plain-language text, and the path of the test that proves it. The gate fails if a check has no test or a test has no check.
- Deleting or gutting an individual test is caught by required code-owner review, not by the gate.
- The dynamic-load ban applies to team folders only (apps/<team>/api, apps/<team>/web, and config/teams/), not to platform/.
- Team folders may import a relative path only when it stays inside that team's own folder, or a package named in config/allowed-imports.txt. Any node: builtin or other package that is not on that list is rejected.
- Allow-list matching is exact: a listed package does not allow a deeper path, so node:fs/promises and @playwright/test/lib/internal are rejected unless that exact path is listed.
- The plain stack accepts only .ts and .tsx source. Data files may use .json or .yaml. A stack profile in config/stacks may add extensions, and an extension it does not list is rejected. The profile id is the stack field on the team file. Omitted, the stack is plain.
- A generated app is a pnpm workspace. turbo.json at the app root lists build, test, lint, and typecheck. Each package's scripts come from its stack profile, and a hand edit fails the gate. The gate runs those scripts through Turborepo when the file is present, with telemetry off, and on a pull request limits that run to teams whose files changed plus packages that depend on them. The cache stays on the local disk. Structural, boundary, and comment checks still read the whole repository. Without turbo.json the gate runs the profile test command directly.
- The only way to bring code into a team folder is a static import or export with a string literal specifier. The gate resolves timer and I/O bindings with the TypeScript compiler, so a rename, an alias, whitespace, or a comment cannot hide them. Dynamic import(), require(), and import.meta.resolve are rejected. process, globalThis, global, module, exports, eval, and Function are rejected, including through an alias, unless the team's stack profile lists that binding and the file is one the profile allows. Reading the constructor property is rejected, including a key that folds to constructor, a binding that destructures constructor, and a let that is assigned constructor. The imports check and the timer scan use that one constructor scan. A computed element access whose key does not fold is rejected because the property cannot be resolved. A copied test file that only adds a comment does not count as a new test. The runtime spike still allows an ordinary index such as items[i], and it rejects a constructor key once that key folds. A team source change counts only when a test adds an assertion the base revision does not have. `import { test as check } from "node:test"` followed by `check()` counts as that call, and so does a const bound to the alias.
- The engineer writes the tests. When a change touches `apps/<team>/api/src` or `apps/<team>/web/src`, it must add or change a test for that team, or the gate fails. A rename, or an edit that is only comments or whitespace, does not count. The gate compares the TypeScript syntax tree with comments removed. The tester checks each acceptance check independently from the spec text, so weakened tests are caught. The engineer brief is `platform/agent-runtime/briefs/engineer.md`.
- The tester works in a throwaway sandbox at one exact commit, with test data. It posts a verdict naming that commit: pass or fail per check, plus screenshots and a Playwright trace as evidence.
- A screen-facing check, marked `screen: true`, fails the gate unless a Playwright test named with its id (AC1 for check 1) passed on the head commit and saved `<id>-<sha>.png` and a trace zip for that commit. The browser evidence step reads `browser.driver`: `playwright` runs Playwright Test, and `playwright-mcp` runs the same check through @playwright/mcp and writes the same files.
- Evidence is kept as GitHub Actions artifacts and linked from the work page. Retention length is unverified.
- Gate checks run without a model, so they cost nothing.

Format of a work item (illustrative):

```markdown
---
identifier: payments-20261217-01
team: payments
state: spec-drafted
checks:
  - { number: 1, says: "A refund over the paid amount is refused with a clear message", test: "apps/payments/api/tests/check-1.test.ts" }
  - { number: 2, says: "The refund screen shows the refused message", test: "apps/payments/web/tests/check-2.test.ts" }
---
Why: ...
```

## 13. Rollout steps

**Conclusion.** Prove the whole loop with one team before copying it. Do not automate a sloppy inner loop.

| Step | What | Done when | Needs Gaurav's yes first |
|---|---|---|---|
| a | This spec | Gaurav merges this pull request | The merge |
| b | The platform: install Docker and Docker Compose on the free box if missing, monorepo, strict TypeScript, boundary lint, CODEOWNERS, the gate, the transition table with its tests, the model files, and `make start` with test data | S1 to S6 pass. S7 to S9 pass with a stub chief of staff, engineer and tester that make no model calls. The GitHub plan check from section 8 is answered | Installing Docker, if the box allows it. Any GitHub plan upgrade |
| c | One team end to end, the first being payments: one real request from chat to spec, build, test, owner approval and deploy | S10 passes. Deploy goes to the local Docker Compose environment on the free box | Use of Amazon Bedrock models and its cost |
| d | Teams two to five as copies | S11 passes | Nothing new |
| e | One small Amazon Web Services server running Docker Compose, in Gaurav's personal account (profile gday, region ap-southeast-2), for demos | The app answers on the server, `demo-down` stops it, and the stopped server costs only what was priced | Everything in section 14, before it is created |

## 14. Cost rules and costs needing approval

**Conclusion.** Keep cost as low as possible. The free box does all building and testing. Amazon Web Services is used only for models and for a demo server that is normally stopped.

**Rules.**

1. **Free box first.** Build and test with Docker Compose on the existing box. The box has 8 cores, 15 gigabytes of memory and 65 gigabytes free (checked 16 December 2026). Docker was not installed when I checked. Whether the box allows containers is unverified.
2. **Demo server on demand.** The server (t4g.medium, Sydney) runs only for demos. `deploy/demo-up` starts it and prints the link. `deploy/demo-down` stops it. A stopped server still pays for its disk and any reserved address. Cost is unverified, so it is priced before creation. The t4g family uses Arm processors, so every container image must be built for Arm and for the free box's x86. The server has 4 gigabytes of memory by the instance's published size (unverified), which is tight for five chief-of-staff containers plus memory, portal and sandboxes. Test it in step e and size down the number of running services if needed.
3. **Cheapest model that passes.** Models come from a provider registered in the adapter registry. The default ladder is Amazon Bedrock, with no separate model key. Credentials are the existing Amazon Web Services profile. Every agent uses one approved ladder, cheapest first: `openai.gpt-oss-20b-1:0`, then `qwen.qwen3-coder-30b-a3b-v1:0`, then `openai.gpt-oss-120b-1:0`. The next rung is used for a task only after a failed gate or tester check (`step_up_after_failures`). A provider outage follows `model_retry` and does not move that saved rung. `qwen.qwen3-coder-480b-a35b-v1:0` is allowed only as an overlay.
   - Verified 16 December 2026 with a read-only call: Bedrock in ap-southeast-2 lists openai.gpt-oss-20b-1:0, openai.gpt-oss-120b-1:0, qwen.qwen3-coder-30b-a3b-v1:0 and qwen.qwen3-coder-480b-a35b-v1:0.
   - Unverified: that model access is enabled for this account, that each model supports tool calling well enough for the agents, and each model's price.
4. **Events only.** Agents never poll. Containers sit idle between events and make no model calls.
5. **Budget alert.** A monthly budget alert named trio-monthly-50usd exists (50 US dollars, checked 16 December 2026 with a read-only call). A budget alert warns. It does not stop spending, so the limits in configuration and the stalled-item rule are what actually stop it.

**Costs needing approval.** Nothing below is created or bought until Gaurav says yes to that line. No prices are quoted because I have not checked current price lists.

| Item | When needed | Status |
|---|---|---|
| Amazon Bedrock model use | Step c | Models listed. Price not checked |
| Demo server t4g.medium, its disk and any fixed address | Step e | Not priced |
| AWS Secrets Manager: one secret per team, five in total, plus any others | Step e | Not priced |
| Domain name, if HTTPS needs one | Step e | Not priced. Open question 4 |
| GitHub plan upgrade, if branch protection needs it | Step b | Unknown whether needed |
| Open-weight models on rented graphics processors | Never in the prototype | Out of scope |

## 15. Path to work scale

**Conclusion.** Moving from prototype to professional use swaps deployment and identity parts. The design does not change: the same containers, standards, gate, state machine and configuration files.

| Area | Prototype | Work scale | What stays the same |
|---|---|---|---|
| Sign-in | One password per team | Single sign-on | Team comes from the session. Pages and checks are the same |
| Where it runs | Docker Compose on the free box and a demo server | Kubernetes with Helm. One chart that matches the Compose file service for service | The same container images and configuration files |
| Sandboxes | Plain containers | gVisor or Kata Containers, managed by the Kubernetes Agent Sandbox project (Apache-2.0, per the research page) | The task contract: task file and repository in, branch and pull request out |
| Teams | Five, in one repository | Fifty or more. A team that needs its own pace can move to its own repository | Each team adds folders, a CODEOWNERS line and an overlay file |
| Owners | Gaurav for every team | Real teams in a GitHub organization, so CODEOWNERS can name teams | Same rules, same gate |
| Memory | One server filtered by team | A separate store per team if an audit asks for it | The three-call contract |
| Models | Bedrock models, cheapest first | Whatever the organization approves, set in configuration | The model setting in each agent's configuration |
| Visibility | Logs and the work page | OpenLLMetry traces into Langfuse | Events and the state machine |

## 16. Open questions for Gaurav

1. **Team names.** Are payments, orders, catalog, accounts and support the right five working names? Is payments the first team?
2. **GitHub plan.** Does the free plan for private repositories allow branch protection and required code owner review? If not, will you pay for the plan that does? I will check in step b before asking.
3. **Agent identity.** A pull request author cannot approve their own pull request. Do you agree to create a second GitHub identity for the agents (a GitHub App or a machine account), created by you or with your yes?
4. **HTTPS.** Passwords on the demo server need HTTPS, which usually needs a domain name. Will you approve buying one, or should the demo run only for short sessions over a temporary address?
5. **Chat screen.** Do you agree to replace LibreChat with the portal's own chat panel for the prototype?
6. **GitHub events on the free box.** Webhooks need an address GitHub can reach, which the free box may not have. Without polling, live GitHub events may only work on the demo server. Step c needs live events. Do you accept running step c on the demo server if the free box is not reachable?
7. **Second model rung.** Which bigger model is the step-up rung for the engineer? The list above shows candidates, and each needs a price check.
8. **Spending caps.** Is 3 open work items per team and 30 sandbox minutes right, and do you want a hard limit per month below the 50 US dollar alert?
9. **Language of the chief of staff.** Accept falling back to Python for the chief of staff only if the TypeScript version of the framework fails the Agent2Agent test?
10. **Bedrock credentials.** The free box already holds the gday profile. Do you want a narrower role for this project that can only call Bedrock models? Creating it needs your yes.

## 17. Unverified items

- Agent2Agent in the TypeScript version of Google Agent Development Kit.
- SQLite team separation, and any tool's behavior at fifty teams (see the research page).
- GitHub plan features: branch protection, required code owner review, evidence retention.
- Whether Docker runs on the free box, and whether the demo server's memory is enough.
- Bedrock model access, tool calling quality and prices.
- The proposed numbers: five minutes to start, 3 open work items, 30 sandbox minutes.
- OpenHands licences below the root folder.
