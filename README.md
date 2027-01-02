# trio

Open-source framework for a team of agents: chief of staff, engineer, and tester. Configuration stays in YAML. This repository is the framework. Application teams live in a repository created with `create-trio`.

## What trio requires today

An organisation that adopts trio accepts the conditions below. Each one is marked **hard limit** (fixed by the code or the gate), **default you can change** (set in configuration), or **not built yet** (a gap).

- **Language: TypeScript, with a stack profile. Hard limit.** The default stack is `plain`. Each team owns `apps/<team>/api`, `apps/<team>/web`, and `config/teams/<team>`. Those folders hold only `.ts` and `.tsx` source files, plus `.json` and `.yaml` data files, unless the stack profile adds extensions. A team sets `stack` in `config/teams/<team>/team.yaml` to one profile under `config/stacks`, or to a `web` profile and an `api` profile. `nextjs` applies to `apps/<team>/web` and also allows `.js` and `.mjs` at that package root, plus `.css`, `.module.css`, `.svg`, `.png`, `.ico` and `.woff2`. `nestjs` applies to `apps/<team>/api` and adds no extensions. An extension the profile does not list still fails the gate. A folder named apis or screens is the old layout and fails the gate. The gate type-checks TypeScript, checks team boundaries with dependency-cruiser, bans comments in team code except a license header or a tool directive, and runs that profile's test command (`node:test` for the profiles shipped here) and Playwright. The engineer is configured to use OpenHands, but code in another language, such as Java, cannot pass the gate. Configurable per-language gate commands are not built yet ([issue 51](https://github.com/gwasan/trio/issues/51)).
- **Screens. Hard limit.** Each team must have `apps/<team>/web`. Every package, on every stack, exposes one public file: `apps/<team>/web/src/public.ts` for a screen and `apps/<team>/api/src/public.ts` for an API. The app directory, the pages directory, and every other file stay internal. Another team imports only that public file.
- **Repository: one repository per app. Hard limit.** Each app is one repository made with `create-trio`. Teams are folders inside it: `apps/<team>/api/`, `apps/<team>/web/`, `specs/<team>/` and `config/teams/<team>/`. `stack` is a field in that same repository, not a second repository. Teams in separate repositories are not supported ([issue 52](https://github.com/gwasan/trio/issues/52)).
- **Turborepo monorepo. Default you can change.** Turborepo monorepos are supported. A generated app is a pnpm workspace: each `apps/<team>/api` and `apps/<team>/web` stays a package. `create-trio` and `trio add team` write a root `turbo.json` with `build`, `test`, `lint`, and `typecheck`, and leave an existing `turbo.json` in place. Each package's scripts are generated from its stack profile. A hand edit of those scripts fails the gate. A hand edit of the root turbo.json, pnpm-workspace.yaml, or a vendored config/stacks fails the gate with a Fix message. When `turbo.json` is present, the gate runs those four tasks through Turborepo with telemetry off. On a pull request the run is filtered to the teams whose files changed and to packages that depend on them. The cache is local. An app with no `turbo.json` still runs its test command directly. Structural, boundary, and comment checks always cover the whole repository. The root `turbo.json`, `pnpm-workspace.yaml`, and `config/stacks` are platform-owned.
- **GitHub and GitHub Actions. Hard limit.** The gate runs as a GitHub Actions workflow that the app cannot replace. The cross-team check reads pull request reviews through the GitHub command line tool. Branch protection on `main` should require the `gate` check.
- **Operating system and tools.** Use Node.js 22.18 or newer and pnpm 10.x (>= 10.33.4) or pnpm 12.x. The gate also needs Python 3 for check-jsonschema. The GitHub checks run on Ubuntu Linux. The framework gate also needs Java 21 for TLC (the TLA+ model checker) and Docker with Compose, and its secrets scan runs only on Linux x64.
- **Docker for the engineer. Hard limit.** The engineer runs OpenHands headless (`docker run ... --headless`) after the owner approves the spec. `trio run` stops at WaitingOwnerYes and does not call `docker info`. Install Docker and start the daemon before that later engineer step.
- **Workflow and approvals are fixed. Hard limit.** `config/transitions.yaml` is the only list of states and moves: eleven states and twenty-four moves, with a retry limit of 2. An app cannot ship its own copy or change approvals, the state machine, the checks or the model ladder. Approving a spec, a deploy, a cross-team change and spending is always done by an owner.
- **Teams. Default you can change.** Team names are not fixed. They come from `config/teams/*/team.yaml` or the `teams` list in `trio.config.yaml`. A name is lowercase letters, digits and hyphens, up to 32 characters. There is no fixed number of teams.
- **Owners. Hard limit.** Ownership follows the path. A pull request that changes `apps/<team>/`, `specs/<team>/`, or `config/teams/<team>/` needs an approval from an owner of that team. The author's own review does not count. The login is an identity in configuration. This repository's CODEOWNERS names `@gwasan`. A new app names `@app-owner` until you pass `--owner`. Root turbo.json, pnpm-workspace.yaml, and config/stacks are platform-owned.
- **Specs are files. Hard limit.** Each work item's spec is a Markdown file in `specs/<team>/` with front matter (the settings block at the top) that must match `config/schema/spec.schema.json`. Every acceptance check must name a test that the gate runs. A build pull request cannot change the acceptance checks of an existing spec.
- **Evidence at merge. Hard limit.** A change to a team's source must add or change a test for that team. Evidence named in a spec must exist as a file for the head commit. A screen-facing acceptance check needs a passing result plus a screenshot, a trace and a snapshot for that commit.
- **APIs are OpenAPI files. Hard limit.** Each team must have `apps/<team>/api/openapi.yaml`. The gate lints it with Spectral and fails on a breaking change found by oasdiff. Any backend that serves that contract fits. The `plain` stack keeps `apps/<team>/api/src/index.ts` as the implementation entry. The `nestjs` stack also requires `apps/<team>/api/src/main.ts` (`config/stacks/nestjs/src/main.ts` is the shipped file). That file starts the server and stays internal. Other teams import `apps/<team>/api/src/public.ts`.
- **Secrets by reference only. Hard limit.** Team passwords are `secret://` references, and Model Context Protocol server settings use `env:NAME` references. The gitleaks scan checks the pull request diff for leaked secrets.
- **Models.** Each ladder rung names a provider registered in the adapter registry. The built-in adapters are `bedrock` and `openai-compatible`. A `providers` entry or a module path registers another, and `config/schema/base.schema.json` takes its adapter enum from that registry. Every role uses one pinned Bedrock model id, `global.zai.glm-5.3`. A paid builder attempt may use the fallback model for that attempt only, and the reason is recorded. The fallback is not written to configuration. `model_retry` in `config/base.yaml` is the retry policy. With one rung, `on_outage: next_rung` retries that rung. The saved rung does not change. The saved rung does not change. Spend is metered for every attempt. There is no model gateway. An app cannot replace this ladder. At run time `TRIO_PROVIDER` can still select `bedrock`, or an OpenAI-compatible endpoint such as LiteLLM or Portkey. The AWS deploy calls Bedrock with the instance role. The instance environment holds the region and the model id.
- **AWS deploy prerequisites.** Before `trio deploy aws`, set `AWS_PROFILE` to an AWS CLI profile with credentials. Enable Bedrock model access in ap-southeast-2 for the configured models. Generate the app, install it, and give it teams. Push the app to `git.url` at `git.ref`.
- **Deploy. Default you can change.** `trio deploy aws` deploys a generated app as one t4g.medium (arm64) in `ap-southeast-2` with a 30 GB disk. The security group opens 80 and 443. SSH stays closed unless `aws.ssh_cidr` names one CIDR. Caddy serves HTTPS on an sslip.io name. The command refuses a larger instance, a larger disk, and `aws.budget_enabled: true`. Teardown is `trio destroy aws --yes`. The Helm chart remains for a cluster you already run.
- **Region. Default you can change.** The default is `ap-southeast-2` (Sydney). Any AWS region name is accepted.
- **AWS budget. Default you can change.** The account already has the budget `trio-monthly-50usd`. Checked-in `aws.budget_enabled` is false, so this deploy leaves that budget in place. The amount can be a whole number from 1 to 1000 when an OpenTofu plan sets the flag in an account that still needs a budget. `trio deploy aws` refuses `aws.budget_enabled: true`.
- **Install from GitHub. Hard limit.** trio is installed from a GitHub release tarball or a GitHub tag. It is not published to npm.
- **Memory: SQLite. Hard limit.** `config/base.yaml` sets the memory backend to `sqlite`, and `config/schema/base.schema.json` accepts only `sqlite`. The agent runtime and the memory service both open that store with `node:sqlite`.
- **Limits. Not built yet.** The defaults allow 3 open work items per team and 30 sandbox minutes. An app cannot change them, and no code enforces them yet ([issue 53](https://github.com/gwasan/trio/issues/53)).
- **Portal chat. Hard limit.** The portal chat panel posts a message to that team's chief of staff. The reply is that agent's turn. The default model is the fake provider, so the portal does not call a paid model. `trio run <team> "<request>"` runs one work item on the configured model ladder through the adapter registry, meters spend, writes `specs/<team>/<id>.md`, prints that spend, and stops at WaitingOwnerYes. It does not start the OpenHands engineer. `TRIO_BEDROCK_MODE=aws` uses the real Bedrock client. `fake` is the scripted client. A model that claims the spec was written when the file is missing is a failure: the runtime retries the next ladder rung, then escalates. It is not success. Merging the spec pull request on GitHub is the owner's approval.
- **Local dev servers. Default you can change.** In a generated app, `pnpm dev` starts the portal and every team package that has a `dev` script. Ports come from `config/dev-ports.yaml`. Next.js reads `PORT`. The NestJS API reads `PORT` from its env module. `PORT` overrides the portal port. This repository's `pnpm dev` starts only the portal for the browser check.
- **Local team pages. Hard limit.** A team page needs `TRIO_DEV_SECRETS=1` and `TRIO_SECRETS_FILE` pointing at a file in the test-results directory or outside the repository. The team page password is the `team-<name>-password` value in that file. The 401 page names a missing variable. It does not print the value.

## Install

Node.js 22.18 or newer and pnpm 10.x (>= 10.33.4) or pnpm 12.x.

## How a product gets built

Each feature moves from a short human chat through shared workspace memory, a GitHub issue, a grounded Chief of Staff plan, deterministic product gates, and empirical QA verification before merging:

```mermaid
flowchart TD
    A["Short human chat with Chief of Staff<br/>(plain language, ask for suggestions & research)"] --> B["Workspace Charter & Shared Memory<br/>(SQLite /var/lib/trio/workspace-memory.sqlite)<br/>Chief reads repo + existing contracts/rules"]
    B --> C["GitHub Issue created first<br/>(plain-English goal + acceptance criteria)"]
    C --> D["Chief of Staff grounded plan card<br/>(exact repo files, frontend/backend scope, research backing)"]
    D --> E["Human approves or nudges in short reply"]
    E --> F["Engineer builds on feature branch<br/>(backend Data APIs repo or frontend repo)"]
    F --> G["Deterministic Product Gate<br/>(typecheck, lint, build, unit/API tests, Playwright 360/390/1280 + axe, Docker build)"]
    G --> H{"Gate passes?"}
    H -- "No" --> F
    H -- "Yes" --> I["Pull Request opened linked to Issue<br/>(backend updates ApiContract in shared memory)"]
    I --> J["QA Agent verifies live behavior<br/>(empirical evidence + verdict at commit SHA)"]
    J --> K{"QA PASS?"}
    K -- "No" --> F
    K -- "Yes" --> L["PR merged & Issue closed<br/>(frontend squad automatically reads new ApiContract)"]
    L --> M["Next short human chat -> Next Issue"]
```

## How work moves

A work item starts in the first state in `config/transitions.yaml` and stops in a state with no way out. That file is the only list of states and moves. This chart is generated from it. The TLA+ model in `specs/platform/model/` lists the same states and moves. The gate prints a diff when they disagree, then runs TLC. TLC fails the gate on an invariant violation or a deadlock the model has not declared.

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

There are eleven states and twenty-four moves. The retry limit is 2. A failed gate or test sends the item back to building until that limit, then to escalated. The owner can cancel before deployed. Verified and cancelled are finished.

## Run

From a GitHub release tarball (no npm publish):

```sh
pnpm add https://github.com/gwasan/trio/releases/download/v0.5.11/trio-0.5.11.tgz
```

Or from the tag, after that tag exists. pnpm runs a git dependency's prepare script only when `pnpm-workspace.yaml` allows that artifact. pnpm 10.33.4 allows the package name `trio`. pnpm 12 allows the repository URL `trio@git+https://github.com/gwasan/trio.git`, which also covers a `github:` tarball from codeload. pnpm 10.33.4 rejects that URL key (`ERR_PNPM_INVALID_VERSION_UNION`), so one file cannot list both. pnpm 12 also requires `esbuild: true` because esbuild ships an install script. The command writes the block for the pnpm that is running, then installs the tag. Any other pnpm version stops before the install and names the supported versions.

```sh
pnpm_version=$(pnpm -v)
dots=$(printf '%s' "$pnpm_version" | tr -cd '.')
pnpm_ok=0
case "$pnpm_version" in
  *[!0-9.]*)
    ;;
  10.*)
    if [ "$dots" = ".." ]; then
      pnpm_minor=${pnpm_version#10.}
      pnpm_minor=${pnpm_minor%%.*}
      pnpm_patch=${pnpm_version##*.}
      if [ "$pnpm_minor" -gt 33 ] || { [ "$pnpm_minor" -eq 33 ] && [ "$pnpm_patch" -ge 4 ]; }; then
        cat > pnpm-workspace.yaml << 'EOF'
allowBuilds:
  trio: true
  esbuild: true
EOF
        pnpm_ok=1
      fi
    fi
    ;;
  12.[0-9]*.[0-9]*)
    if [ "$dots" = ".." ]; then
      cat > pnpm-workspace.yaml << 'EOF'
allowBuilds:
  "trio@git+https://github.com/gwasan/trio.git": true
  esbuild: true
EOF
      pnpm_ok=1
    fi
    ;;
esac
if [ "$pnpm_ok" -ne 1 ]; then
  echo "Fix: trio needs pnpm 10.x (>= 10.33.4) or pnpm 12.x. This pnpm is ${pnpm_version}." >&2
  exit 1
fi
pnpm add github:gwasan/trio#v0.5.11
```

Pushing the tag `v0.5.11` runs `.github/workflows/release.yml`. That job verifies the tagged commit is on `main` with a green `gate` check, packs the tarballs, boots containers from those tarballs, and publishes three GitHub Release assets. It does not re-run `pnpm gate` and does not publish to npm. `dist/` is not committed. Tag `v0.2.0` was pushed, but that release was not published: the gate failed because the install tests tried to create a tag the checkout already had.

Apps install the `trio` package for the CLI, the starter, and `deploy/aws`. The `trio` package does not include the agent runtime. The agent runtime is `@trio/runtime`, attached to the same release as `trio-runtime-0.5.11.tgz`, and it also contains the state machine. Install that tarball only when the app runs agents. `@trio/gate` is `trio-gate-0.5.11.tgz` on the same release.

## New application

Install the release tarballs into an empty folder, then generate the app. The portal chat loads `@trio/runtime`, so the block installs that tarball with `trio`. `pnpm dev` answers `/health` once the portal is up. The block adds payments with `--web-stack nextjs --api-stack nestjs`, one profile per area. `--stack nextjs` copies the Next.js profile onto the team's web package and leaves api plain. `--stack nestjs` copies the NestJS profile onto the team's api package. The default stack is `plain`.

`create-trio <dir> --repo <url> --owner <login>` writes that url and login into `trio.config.yaml`. `TRIO_GIT_URL` and `TRIO_OWNER` do the same when the flags are omitted. The directory name is the app name. With neither a flag nor the variable, the url is `https://example.invalid/<app>.git` and the login is `app-owner`.

The tarballs are already built, so this block does not approve a `trio` prepare script. Approving the name `trio` matches a git install only, and pnpm then warns that the permission matched no dependency. `ssh2` builds an optional native crypto binding and falls back to JavaScript when that binding is absent. `cpu-features` is that binding's optional module. The block sets `ssh2: false` and `cpu-features: false`, so pnpm does not run node-gyp. `@trio/gate` lists `@trio/runtime` as a peer, and this block installs that tarball directly. pnpm 10.33.4 reports that URL peer unmet when version 0.5.11 is installed. The workspace allows that exact version. A missing runtime, or any other version, still warns.

```sh
set -eu
mkdir -p runner
cd runner
cat > pnpm-workspace.yaml << 'EOF'
overrides:
  "@trio/runtime": "https://github.com/gwasan/trio/releases/download/v0.5.11/trio-runtime-0.5.11.tgz"
peerDependencyRules:
  allowedVersions:
    "@trio/runtime": "0.5.11"
allowBuilds:
  esbuild: true
  "@google/genai": true
  cpu-features: false
  protobufjs: true
  ssh2: false
EOF
pnpm add \
  https://github.com/gwasan/trio/releases/download/v0.5.11/trio-0.5.11.tgz \
  https://github.com/gwasan/trio/releases/download/v0.5.11/trio-runtime-0.5.11.tgz \
  https://github.com/gwasan/trio/releases/download/v0.5.11/trio-gate-0.5.11.tgz
pnpm exec create-trio ../example-app
cd ../example-app
# create-trio points trio at the tarball above, so this initial install updates that one lockfile entry.
pnpm install --config.frozen-lockfile=false
pnpm add -w https://github.com/gwasan/trio/releases/download/v0.5.11/trio-runtime-0.5.11.tgz
pnpm exec trio add team payments --web-stack nextjs --api-stack nestjs
# One area only: pnpm exec trio add team ledger --stack nextjs
# Corepack's pnpm 12 file has no shebang. Turbo execs pnpm, so the app launcher has to come first.
export PATH="$PWD/bin:$PATH"
pnpm exec turbo run build --cache=local:rw
pnpm gate
export PORT="${PORT:-18080}"
pidfile=$(mktemp)
export TRIO_DEV_PID_FILE="$pidfile"
export TRIO_DEV_SECRETS=1
export TRIO_SECRETS_FILE="${PWD}/test-results/portal.secret"
setsid pnpm dev &
pid=$!
code=0
curl --retry 30 --retry-delay 1 --retry-connrefused --retry-all-errors -fsS "http://127.0.0.1:${PORT}/health" || code=$?
# pnpm prints ELIFECYCLE when this signal hits pnpm itself. Stop the portal, let pnpm exit 0, then clean up.
if [ -s "$pidfile" ]; then
  kill -TERM "$(cat "$pidfile")" 2>/dev/null || true
fi
wait "$pid" 2>/dev/null || true
kill -- -"$pid" 2>/dev/null || true
rm -f "$pidfile"
exit "$code"
```

`trio new <dir>` is the same generator. The template writes `trio.config.yaml` with `extends` set to the platform defaults, empty `specs/` and `config/teams/`, `CODEOWNERS`, Docker Compose, Helm values, and `.github/workflows/gate.yml`. Team packages are added under `apps/<team>/`. That workflow calls `gwasan/trio/.github/workflows/gate-reusable.yml` pinned to the trio version. An application cannot replace the gate steps.

`trio init <dir> --teams <list> --target-repo <owner/repo>` writes a workspace whose teams point at external repositories and creates no `apps/` tree. `--target-repo` accepts `owner/repo` or `name=owner/repo:branch`, and it is repeatable or comma-separated. `--region`, `--models`, `--git-url`, and `--app` fill `trio.config.yaml`. `--tgz-dir <dir>` copies `trio-<version>.tgz` and any sibling `trio-*.tgz` files into `<dir>/tgz` and pins those local tarballs, so `pnpm install` can run offline. Without `--tgz-dir`, the generated `package.json` keeps `github:gwasan/trio#v<version>` and matches `pnpm-lock.yaml`. `trio add-team <name> --target-repo <repo>` adds a team to that workspace. On a workspace with no `apps/` directory, `trio add-team` inherits the existing teams' `targetRepos`. `trio gate` runs `trio check`. In a workspace with no `apps/` directory, that check also boots the local portal, loads each `/team/<team>`, and runs one scripted chat turn: a remembered line, a handoff request that must return a ranked option card, and the written handoff issue, which a stand-in `gh` records. No model is called and no issue is opened.

The portal chat panel posts to that team's chief of staff. The reply comes from the chief of staff agent. The portal uses the fake provider and does not call a paid model.

In `example-app`, the app that block created, these three commands use the release just installed: [trio-0.5.11.tgz](https://github.com/gwasan/trio/releases/download/v0.5.11/trio-0.5.11.tgz), [trio-runtime-0.5.11.tgz](https://github.com/gwasan/trio/releases/download/v0.5.11/trio-runtime-0.5.11.tgz), and [trio-gate-0.5.11.tgz](https://github.com/gwasan/trio/releases/download/v0.5.11/trio-gate-0.5.11.tgz). `pnpm exec trio` is that CLI.

Start the portal, the payments web app, and the payments API, and leave them running. Ports are in `config/dev-ports.yaml`. `trio add team` fills `teams.payments.web` and `teams.payments.api`. Next.js and the NestJS API read `PORT`.

```sh
export PATH="$PWD/bin:$PATH"
export TRIO_DEV_SECRETS=1
export TRIO_SECRETS_FILE="${PWD}/test-results/portal.secret"
pnpm dev
```

The payments page password is the `team-payments-password` value in that secrets file. The 401 names a missing variable and does not print the value. This prints the key name and not the value:

```sh
printf '%s\n' 'team-payments-password'
```

Run one work item on the real Bedrock model. Docker is not required for this command. `TRIO_BEDROCK_MODE=aws` uses the real Bedrock client and `AWS_PROFILE` (or `bedrock.profile` when that variable is unset). gpt-oss is called at low reasoning effort so the tool call fits in the configured `max_tokens`. `fake` is the only mode that uses the scripted client. The command prints `spent $0.0000` with the measured spend, then stops at WaitingOwnerYes. Merge the spec pull request to approve it. There is no local approve command. A Bedrock error prints one Fix line with the provider's message and does not leave a Requested spec behind. `run.spend_cap_usd` in `trio.config.yaml` is the spend cap. When that key is omitted, the cap is the runtime default of 5. Bedrock calls do not send `outputConfig.effort`. A model that does not write a valid spec, and a model that says it wrote a spec when `specs/<team>/<id>.md` is not there, is retried on the next ladder rung and then the run stops. The next rung is not called once the spend cap is reached.

```sh
export PATH="$PWD/bin:$PATH"
export AWS_PROFILE=your-profile
TRIO_PROVIDER=bedrock TRIO_BEDROCK_MODE=aws pnpm exec trio run payments "add GET /refunds/:id"
```

`trio add team <name>` creates the four team folders, the CODEOWNERS lines, the portal link, and `secret://team-<name>-password`. The password is stored in AWS Systems Manager Parameter Store at deploy time. Helm values store the secret id only. Nothing in git is the password.

`trio check` runs the same checks CI runs. `trio upgrade [version]` moves the pin and applies files in `migrations/`.

Require the `gate` and `playwright-mcp` status checks on `main`. On this repository those check names are `gate` and `playwright-mcp`. A generated app calls the reusable workflow and does not run the MCP job, so GitHub reports that app's check as `gate / gate`. See `template/app/BRANCH_PROTECTION.md`. Apply this repository's checks with `scripts/required-status-checks.sh`. The gate does not call that script.

Team names come from `config/teams/*/team.yaml` or the `teams` list in `trio.config.yaml`. There is no hard-coded team list. `region` is configuration. The default is `ap-southeast-2` (Sydney).

## Framework gate

```sh
pnpm install
python3 -m venv .venv
.venv/bin/pip install -r platform/gate/requirements.txt
pnpm exec playwright install chromium
pnpm gate
```

`pnpm gate` and `trio check` run one step list (`packages/cli/src/gate-steps.ts`): lint, the dynamic-import check, typecheck, boundaries, tests, the configuration secret check, the OpenAPI check, ownership, evidence, acceptance checks, named evidence, the gitleaks scan of the pull request diff, the timer check, the runtime spike, the payments screen smoke test, the browser evidence check, the spec front matter check, the AWS module check, the Helm chart, the image pin check, the local stack, and the work-item model with TLC. The OpenAPI check lints every `apps/<team>/api/openapi.yaml` with Spectral and compares it to the base commit with oasdiff. On a pull request the same command then runs the cross-team scope check. Pushing this repository's `main` branch does not run scope. CI runs `pnpm gate`, so it cannot drift from `trio check`.

`browser.driver` in `config/base.yaml` is `playwright` by default. The browser evidence step reads that setting. `playwright` runs Playwright Test. `playwright-mcp` runs the same acceptance check through `@playwright/mcp` (Apache-2.0, pinned exactly) and still writes the id-and-sha png, a trace zip, and an mcp snapshot beside that trace. The assertions come from the acceptance spec. A screen-facing acceptance check fails the gate without a passing result named with its id, plus those files for the head commit. The GitHub gate uploads the test-results directory and runs a separate `playwright-mcp` job that checks the mcp snapshot.

The payments, orders, catalog, accounts, and support trees are fixtures under `template/fixtures/demo/` so the framework tests still have a complete team. They are not application code on `main`. `docker compose -f deploy/compose.yaml --profile otel up` starts the optional OpenTelemetry collector. Traces stay off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

With Docker installed, `make start` builds and starts the portal, the memory service, and the chief of staff, engineer, and tester. It waits until every `/health` endpoint succeeds. `make stop` shuts them down and removes the memory volume. The default provider is `fake`, so this does not call a paid model. The model id is the first rung in `config/base.yaml` unless you set `TRIO_MODEL`. Set `TRIO_PROVIDER` to `bedrock`, `openai-compatible`, `litellm`, or `portkey`. A shaped provider also needs `TRIO_BASE_URL` and `TRIO_API_KEY` (or `TRIO_API_KEY_ENV`). LiteLLM and Portkey are OpenAI-compatible endpoints. This repository does not install them. Image names are `TRIO_PORTAL_IMAGE`, `TRIO_MEMORY_IMAGE`, and `TRIO_RUNTIME_IMAGE`. `TRIO_RUNTIME_IMAGE` replaces the chief, engineer, and tester images together. The portal chat posts to the chief of staff unless `ui.graphical_answers` is true in the application's `trio.config.yaml`. The flag is off when that key is omitted. That flag answers with A2UI JSON on `POST /team/<team>/chat` through the provider registry (`TRIO_PROVIDER`, Bedrock included, spend metered). A model reply that fails the catalog schema is plain text and is not rendered. Components are declared only in `platform/graphical-answers/catalog/components.yaml`. The recipe for a new component is `platform/graphical-answers/ADDING_A_COMPONENT.md`. The portal does not use Agent2Agent for this trial. The first live graphical call from a fresh checkout installs the runtime spike dependencies with `npm ci --prefix spikes/runtime` and compiles that spike when those dependencies or the compiled output are missing, or when the spike sources are newer than the compiled output. The bar for graphical answers is the one pinned model.

## Model providers

The runtime does not depend on, bundle, or require a gateway. A failed call retries on the same rung for `model_retry.attempts`. The ladder holds one pinned model id, so there is no later rung. The error names every provider that was tried. Every attempt is one ledger entry for its work item: provider, model, outcome, tokens when the reply included them, and cost, which is zero when the reply had no usage. A reply with no usage is a failed attempt and follows the same retry and fallback. A model with no configured price stops the call. A final reply that is empty, `{}`, or raw tool JSON is not used. The adapter retries that reply at most twice with the failing path. Each attempt is metered. A ladder rung's `provider` selects an adapter. Built-ins are `bedrock` and `openai-compatible`. A module path in `providers.<name>.adapter` that exports `createProvider` is a third adapter, with no core change. `openai-compatible` is plain Chat Completions: `base_url`, an optional `path`, an `api_key` that is an `env:NAME` reference, and a `headers` map whose values can be env references. The model id is sent unchanged. `bedrock.mode: fake` stays on the scripted client. `aws` or `TRIO_BEDROCK_MODE=aws` uses the registry. Usage from every adapter is priced per million tokens and stopped at `bedrock.spend_cap_usd`.

| Provider | Adapter | What you set |
| --- | --- | --- |
| Bedrock | `bedrock` | model id, `max_tokens`, prices |
| OpenAI | `openai-compatible` | `base_url`, `api_key` |
| Ollama | `openai-compatible` | `base_url` only |
| LiteLLM proxy | `openai-compatible` | `base_url`, `path`, `api_key`, model id unchanged |
| Portkey | `openai-compatible` | `base_url`, `headers` whose values are env refs |

Bedrock:

```yaml
agents:
  engineer:
    model_ladder:
      - provider: bedrock
        name: global.zai.glm-5.3
        max_tokens: 8192
        input_per_million: 1.68
        output_per_million: 5.28
```

OpenAI:

```yaml
providers:
  openai:
    adapter: openai-compatible
    base_url: https://api.openai.com/v1
    api_key: env:TRIO_OPENAI_API_KEY
agents:
  engineer:
    model_ladder:
      - provider: openai
        name: gpt-4o-mini
        max_tokens: 2048
        input_per_million: 0.15
        output_per_million: 0.60
```

Ollama:

```yaml
providers:
  ollama:
    adapter: openai-compatible
    base_url: http://127.0.0.1:11434/v1
agents:
  engineer:
    model_ladder:
      - provider: ollama
        name: llama3.2
        max_tokens: 2048
        input_per_million: 0
        output_per_million: 0
```

LiteLLM proxy:

```yaml
providers:
  litellm:
    adapter: openai-compatible
    base_url: http://127.0.0.1:4000
    api_key: env:TRIO_LITELLM_API_KEY
    path: /v1/chat/completions
agents:
  engineer:
    model_ladder:
      - provider: litellm
        name: anthropic/claude-sonnet-4
        max_tokens: 4096
        input_per_million: 3
        output_per_million: 15
```

Portkey:

```yaml
providers:
  portkey:
    adapter: openai-compatible
    base_url: https://api.portkey.ai/v1
    api_key: env:TRIO_PORTKEY_API_KEY
    headers:
      x-portkey-api-key: env:TRIO_PORTKEY_API_KEY
      x-portkey-provider: anthropic
agents:
  engineer:
    model_ladder:
      - provider: portkey
        name: claude-sonnet-4
        max_tokens: 4096
        input_per_million: 3
        output_per_million: 15
```

`spikes/runtime/README.md` has the same table and the module-path adapter. Run the spike tests with `npm test` in `spikes/runtime`. They use local stub servers, not a live provider.

## Deploy to AWS

`deploy/aws/` is an OpenTofu module for one app. `bash deploy/aws/check.sh` checks it with `tofu validate` and a mocked `tofu test`. That check does not call AWS. Apply runs on your machine, with your AWS CLI profile, after the app is on the git URL in `trio.config.yaml`.

Generate the five-team app, install it, and push `git.url` at `git.ref`:

```sh
pnpm exec trio new example-app
cd example-app
pnpm install
pnpm exec trio add team payments --web-stack nextjs --api-stack nestjs
pnpm exec trio add team orders --web-stack nextjs --api-stack nestjs
pnpm exec trio add team catalog --web-stack nextjs --api-stack nestjs
pnpm exec trio add team accounts --web-stack nextjs --api-stack nestjs
pnpm exec trio add team support --web-stack nextjs --api-stack nestjs
```

From that app:

```sh
export AWS_PROFILE=your-profile
pnpm exec trio deploy aws
pnpm exec trio deploy smoke
pnpm exec trio destroy aws --yes
```

The same three actions through the script, with state kept in the app:

```sh
export AWS_PROFILE=your-profile
export TRIO_CONFIG="$PWD/trio.config.yaml"
export TRIO_STATE_FILE="$PWD/deploy/aws-state/terraform.tfstate"
root=$(pnpm root)
bash "$root"/trio/deploy/aws/trio-deploy.sh deploy
bash "$root"/trio/deploy/aws/trio-deploy.sh smoke
bash "$root"/trio/deploy/aws/trio-deploy.sh destroy --yes
```

From this framework repository the script still deploys the portal stack and stores state in the gitignored terraform state file inside `deploy/aws`:

```sh
export AWS_PROFILE=your-profile
bash deploy/aws/trio-deploy.sh deploy
bash deploy/aws/trio-deploy.sh smoke
bash deploy/aws/trio-deploy.sh destroy --yes
```

`deploy` prints each team's HTTPS URL, a command that reads that team's password, and the UTC auto-stop schedule. It leaves the password out of the output. The framework schedule is `cron(0 13 * * ? *)` (13:00 UTC). A generated app leaves `aws.auto_stop` empty, so the instance keeps running until destroy. `aws.ssh_cidr` empty means port 22 has no rule. Set it to one CIDR, such as 203.0.113.4 with prefix 32, to open SSH to that address. A prefix of 0 on 0.0.0.0 is rejected.

`smoke` checks, over HTTPS on the sslip.io hostname:

- `GET /<team>/health` for every team's Next.js web
- `GET /<team>/api/health` for every team's NestJS api
- `GET /team/<team>/workspace` signed in, which a login-only portal cannot answer. Smoke reads each team password with the AWS CLI, or from `TRIO_TEAM_PASSWORDS_FILE`, and without one expects HTTP 401
- `POST /agent/round-trip` for one Bedrock reply through the instance role

Compose health checks call `/health` and do not call Bedrock. The round trip is the one `Converse` request, with `maxTokens` 32. A failure prints `Fix:` and leaves secret values out of the message.

`destroy` deletes the instance, the 30 GB disk, the elastic IP, the team secrets, the log group, and the stop schedule. Pass `--yes`, or type yes when the terminal asks. A non-interactive run without `--yes` exits with a `Fix:` line before OpenTofu. With `aws.budget_enabled: false` it leaves the existing account budget `trio-monthly-50usd` in place. A destroy with no state file exits before installing OpenTofu. The account budget `trio-monthly-50usd` already exists, so the command refuses to create another one. Settings come from `trio.config.yaml`. Remote state is described in `deploy/aws/README.md`.

## Kubernetes

`deploy/helm/trio` is the same services as local Compose: the portal, memory, and one chief of staff, engineer, and tester for each team in `trio.config.yaml`. `environment` is `kubernetes`. Image names are `images.portal`, `images.runtime`, and `images.memory`. The gate runs `bash deploy/helm/check.sh` with a pinned Helm binary. That command lints the chart and renders it for 5 teams and for 50. It does not install a cluster.

## Add a team

Inside an application:

```sh
pnpm exec trio add team billing
pnpm exec trio add team ledger --stack nextjs
pnpm exec trio add-team billing --stack nestjs
pnpm exec trio add team payments --web-stack nextjs --api-stack nestjs
```

`trio add team <name>` and `trio add-team <name>` write `apps/<team>/api/`, `apps/<team>/web/`, `specs/<team>/`, and `config/teams/<team>/`, CODEOWNERS lines for that team folder, the spec, and the team config, a portal link, and the secret reference. `--stack` defaults to `plain`. `nextjs` copies `config/stacks/nextjs` onto `apps/<team>/web`. `nestjs` copies `config/stacks/nestjs` onto `apps/<team>/api`. The other package stays the plain scaffold. `--web-stack` and `--api-stack` set one profile per area, so one team can use both. Passing `--stack` more than once is an error. When the new package.json files declare dependencies, `trio add team` installs them and records them in `pnpm-lock.yaml`. A later CI install can stay frozen. `--target-repo` writes `config/teams/<team>/team.yaml` with those repositories and skips `apps/<team>/`.

## Add a stack

A new stack is one YAML file, `config/stacks/<id>.yaml`, validated by `config/schema/stack.schema.json`. The gate loads every file in `config/stacks`. No TypeScript edit is required for a profile whose rules fit that schema. Set `stack: <id>` on the team, or `stack: { web: <id>, api: <id> }`, or pass `--stack <id>` or `--web-stack <id> --api-stack <id>` to `trio add team`.

The file names the area (`api`, `web`, or `both`), source, data, asset, and root extensions, `build_output` paths relative to that package root, required entry files, the public entries other teams may import, import prefixes, built-ins and the files that may use them, extra TypeScript compiler options, and the `test`, `lint`, `typecheck`, and `build` commands. The gate skips a `build_output` path only under `apps/<team>/<area>/` for the profile that area uses. A source folder with the same name is still scanned. `trio add team` writes those commands into each package's scripts. A later edit of those scripts fails the gate. `config/stacks/plain.yaml` is today's rules. `config/stacks/nextjs.yaml` and `config/stacks/nestjs.yaml` are the other shipped profiles. The gate runs `build`, `lint`, and `typecheck` as `tsc --noEmit`. The Next.js scaffold also keeps a `build:framework` script (`next build`), and the NestJS scaffold keeps `nest build`, for a full framework build after those packages are installed. The gate does not run `build:framework`. The Next.js profile also keeps `dev` (`next dev`) and `start` (`next start`). The NestJS profile keeps `dev` (`nest start`) and `start` (the compiled server). Both read `PORT`. `trio dev` sets `PORT` from `config/dev-ports.yaml`. `process.env` is allowed only in the boundary file the profile lists (`config/stacks/nextjs/src/env.ts` for the Next.js screen). Timers stay banned in team code, including that boundary file: the shipped Next.js and NestJS scaffolds do not call them. `Reflect` metadata is allowed only where the profile lists it, and only in a file that imports `reflect-metadata`.

`trio add team <name> --stack <id>` copies `config/stacks/<id>` onto the area the profile names when that directory exists. The copy is a starting point. The structural checks still apply: cross-team imports, dynamic import, constructor escapes, dependency-cruiser, secrets, evidence, and one OpenAPI file per team. Another team imports only `apps/<team>/api/src/public.ts` or `apps/<team>/web/src/public.ts`. The app directory (`config/stacks/nextjs/app`), the pages directory, `config/stacks/nestjs/src/main.ts`, and the module file stay internal.

Add an adapter only when a rule cannot be data. Register one adapter in `platform/gate/src/stack-adapters.ts` and set `adapter` in the YAML. The shipped profiles do not set it. The gate fails if the YAML names an adapter that is not registered.

## Branch protection

The gate workflow's job is named `gate` (`.github/workflows/gate.yml`). Branch protection on main should require the status checks `gate` and `tester`. If GitHub lists the job as `gate / gate`, select that one. `tester` is a commit status the tester posts through the GitHub statuses API, using the token the runtime already has (`GH_TOKEN`, otherwise `GITHUB_TOKEN`). The gate workflow does not post that status and does not grant `statuses: write`. This file does not change branch protection.

## Licences

Runtime and gate dependencies are open source: Node.js, TypeScript (Apache-2.0), pnpm (MIT), Turborepo 2.11.16 (MIT), dependency-cruiser (MIT), Playwright (Apache-2.0), the `yaml` package (ISC), fast-check 4.11.0 (MIT), `@types/node` (MIT), check-jsonschema (Apache-2.0), Spectral 6.15.0 (Apache-2.0), oasdiff 1.45.0 (Apache-2.0), `@playwright/mcp` 0.0.87 (Apache-2.0), `@modelcontextprotocol/sdk` (MIT), `@opentelemetry/api`, `@opentelemetry/sdk-trace` and `@opentelemetry/exporter-trace-otlp-http` (Apache-2.0), the OpenTelemetry collector 0.167.0 (Apache-2.0), OpenTofu 1.13.11 (MPL-2.0), tflint 0.66.0 (MPL-2.0), tflint-ruleset-aws 0.50.0 (MPL-2.0), the AWS provider 6.75.0 (MPL-2.0), the random provider 3.9.1 (MPL-2.0), Caddy 2.11.9 (Apache-2.0), Docker Compose 5.8.1 (Apache-2.0), and Helm 3.19.4 (Apache-2.0). This repository is MIT. The AWS module check downloads OpenTofu and tflint. The OpenAPI check downloads oasdiff. The Helm check downloads Helm. None of these checks call a paid service or install a cluster.

The `nextjs` scaffold declares Next.js 16.5.2, React 19.3.1, and react-dom 19.3.1 (MIT), plus `@types/react` 19.3.4 and `@types/react-dom` 19.3.0 (MIT). The `nestjs` scaffold declares `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` 12.7.0 and `@nestjs/cli` 12.0.15 (MIT), reflect-metadata 0.2.2 (Apache-2.0), and rxjs 7.8.2 (Apache-2.0). Direct dependencies of those packages are MIT, Apache-2.0, ISC, BSD, BlueOak-1.0.0, or CC-BY-4.0. None are AGPL or closed source. The framework does not install them. The gate type-checks the scaffold with small declaration shims so a team can pass before it installs those packages.

These are not open-source libraries, and this repository does not call them:

- GitHub Actions, the hosted service that runs the workflows, is not open source. `actions/checkout@v4`, `actions/setup-node@v4`, `actions/setup-java@v4`, `actions/cache@v4`, and `pnpm/action-setup@v4` are MIT. The Actions runner is MIT.
- The gate runs TLC from the vendored TLA+ tools (`platform/gate/vendor/tla2tools-1.8.0.jar`, MIT) on Eclipse Temurin (GPLv2 with the Classpath Exception). The jar is pinned by SHA-256 because the v1.8.0 GitHub asset is rebuilt from master. Those are check tools, not runtime dependencies.
- The gate downloads gitleaks 8.30.1 (MIT) as a pinned linux x64 archive, checks its SHA-256, and scans the pull request diff. It is a check tool, not a runtime dependency.
- Amazon Bedrock is named in configuration as the later model host. It is a hosted service. The model ids are data. The generated app signs one `Converse` request with Node's `node:crypto` (the Node.js licence). That signer is in this repository. It adds no package. The gate does not call Bedrock.
- AWS Systems Manager Parameter Store (standard-tier `SecureString`) is the deploy-time store for a team's portal password. Helm and Compose record a secret id. The released runtime package declares `@aws-sdk/client-bedrock-runtime` for the agent runtime. The instance agent does not use that package. The gate does not call Parameter Store.

## Releasing without GitHub Actions

Pack the release into a folder, then run the local release gate:

```sh
pnpm release:gate <pack-folder> <evidence-folder> <previous-release-pack-folder>
```

To tag and publish after the release commit is merged, run pnpm release:publish <pack-folder> <previous-release-pack-folder>. It runs the same gate first and creates no tag and publishes nothing if the gate fails. On success it pushes the tag and creates the GitHub Release with the tarballs and both evidence files attached.
