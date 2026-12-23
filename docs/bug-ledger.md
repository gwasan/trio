# Bug ledger

Each row is a bug that was fixed on `main`. The property test generates many inputs with fast-check, seed `20261216`. The pre-fix column is the counterexample fast-check shrinks to when the same property is run against the behaviour from before that fix. The gate runs these tests.

| Bug | Origin | Property test | Pre-fix counterexample |
| --- | --- | --- | --- |
| Retries can climb past the limit | PR 2 | `bug: PR2 retries stay within the bound` | 3 failures. The old counter becomes 3, which is past the limit of 2. |
| A team tsconfig can restate `strict` | PR 3 | `bug: PR3 team tsconfig cannot turn strict off` | A team file sets `compilerOptions.strict` to false. |
| An extra CODEOWNERS line such as `*` | PR 4 | `bug: PR4 extra CODEOWNERS line` | The pattern `*`. |
| The same CODEOWNERS pattern twice | PR 4 | `bug: PR4 repeated CODEOWNERS line` | `/platform/` listed twice. |
| An approval of an older commit counts | PR 4 | `bug: PR4 stale approval` | Head `aaaa1`, approval recorded on `bbbb1`. |
| The author's review covers a team they do not own | PR 4 | `bug: PR4 author approval does not cover another team` | Author `ada` approves, and `ada` does not own orders. Input `a`. |
| A password key holds a raw value | PR 4 | `bug: PR4 secret value in config` | `password: value1000`. |
| A token-shaped string is committed | PR 4 | `bug: PR4 raw token in config` | `AKIA0000000000000000`. |
| An overlay reorders the model ladder | PR 4 | `bug: PR4 model ladder order` | qwen, then gpt-oss-20b, then gpt-oss-120b. |
| An overlay sets approval rules | PR 4 | `bug: PR4 overlay cannot set approvals` | A team file sets `approvals`. |
| `createRequire` loads another team's file | PR 4 | `bug: PR4 createRequire cannot cross a team` | `import { createRequire } from "node:module"`. A local function named `createRequire` is not that binding and is not a finding. |
| `test.only` focuses a run | PR 4 | `bug: PR4 test.only fails the gate` | A file that calls `test.only`. |
| `test.skip` is allowed | PR 4 | `bug: PR4 skipped node test` | A file that calls `test.skip`. |
| `test.todo` is allowed | PR 5 | `bug: PR5 test.todo fails the gate` | A file that calls `test.todo`. |
| Playwright `retries` is greater than 0 | PR 5 | `bug: PR5 Playwright retries stay at 0` | `retries: 1`. |
| A skipped Playwright test still passes the run | PR 5 | `bug: PR5 Playwright skip fails the run` | One skipped test, status `passed`. |
| `.github/CODEOWNERS` shadows the root file | PR 5 | `bug: PR5 shadow CODEOWNERS file` | The file `.github/CODEOWNERS`. |
| A hidden folder sits under a team root | PR 5 | `bug: PR5 dot folder under a team root` | `apps/.hidden`. |
| A path contains `..` | PR 5 | `bug: PR5 path with dotdot` | `apps/payments/api/../orders/src/index.ts`. |
| A cast hides `process` | PR 5 | `bug: PR5 cast still bans process` | `(process as any).binding("fs")`. |
| A team file is not TypeScript | PR 5 | `bug: PR5 team file must be TypeScript` | `apps/payments/api/src/leak.cjs`. |
| `import()` is built by concatenation | PR 5 | `bug: PR5 computed import` | `import("node:" + "fs")`. |
| Two specs share one work item id | PR 7 | `bug: PR7 duplicate spec ids` | Id `a` under payments and orders. |
| Team source changes with no test | PR 7 | `bug: PR7 team source without a test` | `apps/payments/api/src/a.ts` and no test file. |
| A TLA action is not in the yaml | PR 9 | `bug: PR9 TLA move outside the yaml list` | The model moves `requested` to `building`. |
| TLC is told to ignore deadlock | PR 9 | `bug: PR9 deadlock check stays on` | `CHECK_DEADLOCK FALSE` with one space. |
| Destroy with no state still installs tools | PR 10 | `bug: PR10 destroy with no state` | Destroy output would contain `pw100000`. The current script exits before tofu. |
| Generated passwords appear in Terraform outputs | PR 10 | `bug: PR10 outputs do not print a password` | An output whose value is `random_password`. |
| The spike state table can drift from the yaml | issue #11, PR 12 | `bug: PR12 spike list matches transitions.yaml` | Spike `Cancelled` also lists `Requested`. |
| The local gate skips TLC | issue #11, PR 12 | `bug: PR12 local gate runs TLC` | A gate script with the `--tlc` flag removed. |
| The workflow grants `actions: write` | issue #11, PR 12 | `bug: PR12 workflow has no actions write` | A permissions block with two spaces then `actions: write`. |
| Deleting a test counts as changing a test | PR 13 | `bug: PR13 deleted test does not count` | Source change plus deleted `apps/payments/api/tests/a.test.ts`. |
| A comment-only file counts as a test | PR 13 | `bug: PR13 comment-only test file` | A comment and a string that contains `test(`. |
| A pure rename counts as a new test | PR 13 | `bug: PR13 plain rename is not a changed test` | Git status `R100` of `a.test.ts`. |
| `.MD` and specs outside a team folder hide a duplicate id | PR 13 | `bug: PR13 MD and specs root duplicates` | Id `a` also in `specs/payments/a-upper.MD`. |
| `writeSpec` leaves a same-id copy in another team | PR 13 | `bug: PR13 writeSpec removes cross-team copies` | Id `a` also at `specs/orders/a-copy.md`. |
| An aliased `test` import counts as a real call | PR 13 | `bug: PR13 aliased test import is a real call` | Alias `check`. The pre-fix check returned false for `import { test as check }` and then `check()`. |
| An aliased `test` import should count | PR 13 QA | `bug: aliased test import should count` | Alias `check`. The same pre-fix check ignored the alias. |
| A rename plus a comment or trailing whitespace still counts as a changed test (`R099`) | PR 13 QA | `bug: R099 rename still counts as a test` | Name `a`, a comment added above the test, git status `R099`. The destination is not rename-only. It counts only when the file adds an assertion the base does not have. A comment or trailing whitespace does not. |
| The spike team scan misses a constructor hidden in a variable or built by joining strings | issue #8 | `bug: issue 8 computed constructor` | `const k = "constructor"; f[k]`. The scan now reports that key, and `f["con" + "structor"]`, because the key folds. A literal `f["constructor"]` was already reported. The imports check uses this same scan. |
| A constructor read through destructuring or a reassigned let is missed | follow-up | `bug: constructor destructure or reassigned key` | `const { constructor: c } = obj`. The scan reports that binding, and `let k = "safe"; k = "constructor"; f[k]`. The imports check reports the same hit. |
| A copied test file that only adds a comment counts as a new test | follow-up | `bug: comment-only copy is not a new test` | Name `a` with a comment added, git status `C099`. The copy counts only when it adds an assertion the source file does not have. |
| Dropping a spike guard leaves the from/to diff empty | PR 16 | `bug: PR16 spike guard is compared` | Delete `"tester_fail", `. The from/to table is unchanged, and the guard on `testing -> building` becomes `missing`. |
| Widening the spike retry bound leaves the diff empty | PR 16 | `bug: PR16 spike retry bound is compared` | `retryLimit > 4`. The pre-fix diff has no `retry-bound` line. |
| A mutated tree still exits 0 | PR 16 QA | `bug: PR16 mutated tree exits 1` | Delete `"tester_fail", ` and run the work-item command. The pre-fix command prints `work-item: ok` and exits 0. |
| Spend can fall, and nothing stops a call at the cap | PR 15 | `bug: PR15 spend never decreases` | Cap 1 and 1 token, with no meter file. A present meter that does not charge fails the property instead of reusing the old `missing` outcome. |
| `envValue` is declared twice, so the scheduler module does not load | PR 15 merge | `bug: envValue is declared once and hides an empty value` | Token `a`. An empty environment value is returned as empty, and the source contains two `export function envValue` declarations. |
| An unknown configuration key is printed back, including a secret-like value | PR 15 merge | `bug: unknown config key stays structural` | Token `a`. The pre-fix message is `Unknown keys: qqa` and contains the key. |
| A routine error repeats the routine name | PR 19 merge | `bug: a routine error does not repeat the entry` | Token `a`. The pre-fix message is `Routine a needs a cron schedule`. |
| The packed spike compile cannot see the runtime package | PR 19 merge | `bug: the packed spike compile can see the runtime package` | Token `a`. The scratch kept the spike's `../../platform/agent-runtime` path. |
| The payments screen check still looks for the disconnected-agent sentence | PR 19 merge | `bug: the payments screen check matches the chat panel` | Token `a`. The old panel says `No agent is connected in this step.` |
| A provider header can store a credential as a literal | issue #56 | `bug: a credential header must be an env reference` | Token `a`. The value `qaasecret` is not an `env:` reference. |
| `bin/trio.mjs` runs a shorter step list than `trio check` | issue #56 | `bug: the unused trio bin is not a second step list` | Token `a`. The old file is still in the tree. |
| Docker Hub HTTP 429 fails the local stack on the first try | PR 19 CI | `bug: a registry rate limit is retried` | Token `a`. The check did not mention `429 Too Many Requests`, and the images were `FROM node:22-bookworm-slim`. |
| Rebuilding dist deletes the constructor scanner mid-import | PR 19 CI | `bug: the constructor scanner is not deleted with dist` | Token `a`. The scanner path still sits under `dist/spikes`. |
| A pinned image digest is rejected as an email address | PR 19 CI | `bug: an image digest is not an email` | A `name:tag@sha256:` reference. The old check treated every `@` as an email. |
| A git tag install is blocked on pnpm 12 when allowBuilds names trio | issue #69 | `bug: issue 69 a git tag prepare is approved` | pnpm `12.29.0`, commit `0000000000000000000000000000000000000000`, form `clone`. The name-only allowBuilds does not approve that git prepare. The repository URL key does, on pnpm 12, for a clone and for a codeload tarball. pnpm 10.33.4 still approves the package name. |
| `pnpm dev` crashes because the portal imports `@trio/runtime` at load | issue #71 | `bug: issue 71 the portal starts without the runtime package` | Team `a`, path kind `health`. A top-level import of `@trio/runtime` stops the portal before `/health`. |
| The runtime release tarball depends on itself through a file path | issue #72 | `bug: issue 72 the runtime tarball does not depend on itself` | Dependency `yaml` at `^2.8.1`, self spec `file:../../platform/agent-runtime`. The spike manifest keeps that self link. The release packing script's tarball does not. |
| The README new-application block skips the install | issue #76 | `bug: issue 76 a new app starts from an empty folder` | Dropping the `trio-<version>.tgz` install. The old block starts at `create-trio`, does not export `PORT`, and leaves the dev process running. The fixed block is run with pnpm and curl. |
| The first install fails on pnpm 12 because `@trio/gate` depends on the `@trio/runtime` tarball URL | issue #107 | `bug: issue 107 a packed trio package does not depend on a tarball url` | Field `dependencies`, package `@trio/runtime`, spec `https://github.com/gwasan/trio/releases/download/v0.0.0/trio-runtime-0.0.0.tgz`. That URL is a peer. The app installs the tarball itself. The README runner also names `esbuild` under `allowBuilds`. A runner with only `package.json` fails pnpm 12 with `ERR_PNPM_IGNORED_BUILDS`. |
| Memory accepts a backend other than sqlite | issue #49 | `bug: issue 49 memory is sqlite` | Backend `mem0`, teams `a` and `a`, text `a`. The schema const is `sqlite`, and the service keeps one team's fact after the other team forgets it. |
| The model ladder accepts only Bedrock | issue #57 | `bug: issue 57 provider comes from the registry` | A config whose provider is not registered is rejected, and a config that names a module adapter is accepted and that adapter's `converse` is called. The shrunk pre-fix input is provider `openai-compatible` with no extra `providers` entry. The runtime load-and-call property is `spikes/runtime/tests/provider.property.test.ts`. |
| A provider outage retries the same model and never a backup | issue #55 | `spikes/runtime/tests/fallback.property.test.ts` | `attempts` 1, `dead` 1, `onOutage` stay, secret `sk-a`. The old call stopped on the first provider. |
| A new app copies the framework author's git url and login | issue #87 | `bug: issue 87 a new app keeps the caller's git url and owner` | Directory `a`, no `--repo` and no `--owner`. The old writer stored app `trio-app`, `https://github.com/gwasan/trio-demo.git`, and login `gwasan`. |
| The generated README's add-team line is a bare `trio` command | issue #88 | `bug: issue 88 the generated README add command creates the team` | Team `a`. The old line is not on `PATH`, so the team directory is never created. |
| The release install approves an optional native build and a name that matches nothing | issue #89 | `bug: issue 89 a release tarball install does not build cpu-features` | Token `a` (length 1) selects `ssh2`. The old allowBuilds sets `ssh2: true` and `cpu-features: true`. pnpm runs ssh2's node-gyp build, which prints `gyp ERR` when `make` is missing. |
| The gate installs a GitHub tag that is not published yet | issue #92 | `bug: issue 92 the gate installs the commit tarball` | Version `0.0.0`. The old pin is `github:gwasan/trio#v0.0.0`. The gate packs this commit. |
| `trio add team` records next and nest and leaves them uninstalled on pnpm 10.33.4 | issue #112 | `bug: issue 112 add team installs declared dependencies` | pnpm `10.33.4`, team `a`, stack `nextjs`. The old command was `pnpm install --lockfile-only`, so `apps/a/web/node_modules` was missing. pnpm 12.29.0 installed those packages on the next command. |
| A stalled Bedrock run hides the provider error and leaves a Requested spec | issue #82 | `spikes/runtime/tests/run-work.property.test.ts` | A client that throws `ValidationException: the model refused a`. The old run prints only `The spec file was not written.` and leaves `specs/payments/<id>.md` with `state: Requested`. |
| A `.py` check is called "no test path", gpt-oss is sent `outputConfig.effort`, and a failed spec does not climb the ladder | issue #82 | `spikes/runtime/tests/spec-draft.property.test.ts` | Check 1, path `apps/payments/api/tests/a.py`. The old message is `Acceptance check 1 has no test path`. Model id `openai.gpt-oss-a` was sent with `outputConfig.effort` `low`. `run-work.test.ts` steps `openai.gpt-oss-20b-1:0` to `qwen.qwen3-coder-30b-a3b-v1:0` when the first model gives up, and a spend cap of 0 does not call the next model. |
| `next dev` writes `apps/<team>/web/AGENTS.md` | issue #114 | `bug: issue 114 next dev does not write AGENTS.md` | Team `ta`, base path empty. The old config is `{ reactStrictMode: true }`. Next 16.5 writes `AGENTS.md` when `agentRules` or `experimental.agentUpgrade` is not false. A `.md` file in the team web package is still rejected. |
| Stopping `pnpm dev` while `nest start` is compiling leaves an API server listening | issue #117 | `bug: issue 117 stopping dev leaves no server` | pnpm `10.33.4`, area `api`. The old parent sends SIGTERM only to that child and exits a second later. A server the child spawns on that signal stays up. The same stop on pnpm `12.29.0`, and for a web dev script, does too. |
| `trio run` writes spec front matter the schema rejects | issue #118 | `spikes/runtime/tests/spec-file.property.test.ts` | State `Requested`, stem `a`, says `a`, retry 0, stalled false, checks locked false, screen false, see `a`, commit `a`. The old front matter is `state: Requested` with `retry_count`, `stalled`, and `checks_locked`, and the check has no `screen`. |
| Deploy provisions AWS from a placeholder or unreachable `git.url` | issue #119 | `bug: issue 119 a placeholder git url is refused before tofu` | `https://example.invalid/a.git`, reachable false. The old deploy called tofu. A reserved test domain (`.invalid`, `.example`, `.test`, `example.com`, `example.org`, `example.net`) is refused before `git ls-remote`. Any other url is refused when `git ls-remote` cannot read it. |
| `pnpm gate` rejects documented `run.spend_cap_usd` | issue #124 | `bug: issue 124 a spend cap passes the app schema` | 1 cent (`spend_cap_usd: 0.01`). The old app schema has no `run`, so that key is an unknown key. A positive cap passes. Zero, a negative number, a non-number, and an unknown key under `run` each fail with a `Fix:` line. |
| Live AWS deploy fails because Amazon Linux 2023 ships docker buildx 0.12.2, and Docker Compose 5.8.1 needs buildx 0.17.0 or later to build | issue #126 | `bug: issue 126 live deploy installs buildx 0.17.0 or later` | arm64 (`aarch64`), `docker buildx v0.0.0 abc`, stock buildx 0.12.2. The old user-data installed only the pinned Compose plugin, so `docker buildx version` stayed at the stock 0.12.2 and `docker compose up -d --build` failed with `compose build requires buildx 0.17.0 or later`. User-data now installs pinned buildx 0.39.1 from the official docker/buildx release, checks its sha256 for arm64 and amd64, puts it ahead of the stock plugin, and refuses any buildx older than 0.17.0 before each `up -d --build`. |
| `trio deploy smoke` buffers all output until it exits, hiding progress and losing check results on timeout | issue #127 | `bug: issue 127 smoke streams each check result` | Check index 0 (`GET /payments/health`), HTTP 500. The old script sent each attempt to a log file and printed it only after the last attempt, so a held round trip showed no `fail:` line. Each check now prints `pass:` or `fail:` with its HTTP status or reason as it finishes. One request gives up after 15 seconds, and the whole command stops after `TRIO_SMOKE_TIMEOUT` seconds (540 by default) with a summary and a `Fix:` line. |
| Live AWS deploy crashes the agent container with `EACCES` on `/srv/agent.mjs` because user-data sets `umask 077` | issue #132 | `bug: issue 132 a umask 077 checkout stays readable by containers` | Files `a` and `deploy/aws/keep.txt`, render umask 022. The old user-data checked out `/opt/trio` under `umask 077`, so every file was mode 0600 and every folder 0700, and `USER node` in the agent image could not read `/srv/agent.mjs`. User-data now runs `chmod -R a+rX /opt/trio` after checkout and after rendering the stack, and makes the fallback `Caddyfile` 0644, while `passwords.json` and `runtime.env` stay 0600. Every Dockerfile that switches to a non-root `USER` copies its files with `--chmod=644`. |
| Agent round trip fails because the Bedrock SigV4 canonical request uses the single-encoded path and has no blank line before the signed headers | issue #136 | `bug: issue 136 Bedrock signature double-encodes the canonical path` | Model `openai.gpt-oss-20b-1:0`, empty text, 0 seconds. The old signer put `/model/openai.gpt-oss-20b-1%3A0/converse` in `CanonicalURI` and joined the signed headers straight after the canonical headers, so Bedrock returned 403 `SignatureDoesNotMatch`. The canonical path is now encoded a second time (`%253A`), and a blank line separates the canonical headers from the signed headers. The request URL stays single-encoded (`%3A`). |

| Live deploy renders blank white screens because Caddy drops `/<team>`, no portal container is deployed at `/`, and smoke skips HTML checks | issue #140 | `bug: issue 140 live stack serves portal at / and routes /<team> without blank pages` | Team list `["a0"]`. Caddy only matched `/<team>/*` so Next.js's 308 redirect to `/<team>` fell through to an empty 200, `/` had no portal service, and smoke only probed `/health` JSON. Caddy now matches both `/<team>` and `/<team>/*`, deploys `portal` at `/` with `/team/<team>` password login from `/var/lib/trio/passwords.json`, and smoke requires non-empty HTML on `/` and `/<team>/`, HTTP 200 with a login form on signed-out `GET /team/<team>`, and HTTP 401 on Basic Auth to `/team/<team>`. |

77 gate properties, plus the outage row, the registered-adapter row, the stalled Bedrock row, the spec-draft row, and the spec front matter row, which run in the runtime spike. Seed `20261216`. Each property runs 100 times. The slow property files run as separate test files so the runner executes them concurrently. The CODEOWNERS and work-item properties copy only the files those checks read.

Validation round 2 adds two more properties, outside that table. Issue 83: `platform/gate/tests/app-config.property.test.ts` checks that `ui.graphical_answers` in an application's `trio.config.yaml` turns graphical answers on, that omitting it leaves them off, and that an unknown or misplaced key fails with a message that does not repeat the key or the value. The same file checks that a generated app missing any one of `trio`, `extends`, `app`, `region`, `git`, `teams`, `models`, `aws`, `identities`, or `secrets` is rejected. Issue 84: `spikes/runtime/tests/reply.test.ts` checks that `{}` and raw tool JSON are not chief answers, that an invalid reply is retried at most twice and then stepped to the next rung, and that every attempt is metered.

## Known counterexamples

No known counterexample remains on this tree. A property that fails here is locked the same way: the test is not skipped, it locks the counterexample fast-check shrinks to, and it fails the gate if that input changes. When a fix makes the property hold, that test fails and names the pull request that should require it.

## Pending

These are not properties yet. The fixing code is not on `main`.

| Bug | Origin | Why it is pending |
| --- | --- | --- |
| Prototype design document | PR 1 | A spec file only. There is no executable behaviour to generate inputs for. Later pull requests turned the rules in that spec into the checks above. |
| Stale spec removed when the id is renamed | PR 15, gap 1 | The pull request is open. `main` does not have that writer behaviour. |
| The tester plans every team test, and the engineer brief requires the gate | PR 15, gap 2 | Not on `main`. |
| A draft that drops or renames a request, or the cents limit, is refused | PR 15, gap 3 | Not on `main`. |
| The contract server awaits an async handler | PR 15, gap 4 | Not on `main`. |
| The engineer task includes the model id and the gate-log tail | PR 15, gap 5 | Not on `main`. |
| No throwaway `Role:` model call before a handoff | PR 15, gap 6 | Not on `main`. |
| After the build pull request opens, the runtime runs `gate.command` | PR 15, gap 7 | Not on `main`. |
| `repository.url` is used for pull-request links | PR 15, gap 8 | Not on `main`. |
| `TRIO_BEDROCK_MODE` overrides `bedrock.mode` | PR 15, gap 9 | Not on `main`. |
| Each agent sends its configured `max_tokens` | PR 15, gap 10 | Not on `main`. |
| The engineer accepts the handoff and reports on `/events/agent` | PR 15, gap 11 | Not on `main`. |
