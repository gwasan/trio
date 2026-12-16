# trio

Each team gets an always-on trio of agents: chief of staff, engineer and tester. Open source, configuration-driven monorepo prototype.

This repository is the platform foundation. Agents are not connected yet. The payments team has one small API and one screen, seeded with fake fares. The other four teams are valid empty placeholders.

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

Install dependencies, then start the portal:

```sh
pnpm install
pnpm dev
```

Open <http://127.0.0.1:8080/team/payments>. The page lists the seeded payments and shows the in-portal chat panel. No agent is connected in this step, and the composer is disabled.

`pnpm gate` runs lint, typecheck, boundary rules, tests, configuration checks, ownership, and the Playwright smoke test. The first configuration check creates `.venv` and installs `check-jsonschema` from `platform/gate/requirements.txt`. The smoke test needs Chromium:

```sh
pnpm exec playwright install chromium
```

With Docker installed, `make start` builds and starts the portal, the memory service, and the chief of staff, engineer, and tester. It waits until every `/health` endpoint succeeds. `make stop` shuts them down. The default provider is `fake`, so this does not call a paid model. The model id is the first rung in `config/base.yaml` unless you set `TRIO_MODEL`. Set `TRIO_PROVIDER` to `bedrock`, `openai-compatible`, `litellm`, or `portkey`. A shaped provider also needs `TRIO_BASE_URL` and `TRIO_API_KEY` (or `TRIO_API_KEY_ENV`). LiteLLM and Portkey are OpenAI-compatible endpoints. This repository does not install them. Image names are `TRIO_PORTAL_IMAGE`, `TRIO_MEMORY_IMAGE`, and `TRIO_RUNTIME_IMAGE`. `TRIO_RUNTIME_IMAGE` replaces the chief, engineer, and tester images together. The portal chat is still not connected to an agent.

## Deploy to AWS

`deploy/aws/` is an OpenTofu module for one app. The gate checks it and does not call AWS. Deploy and destroy run on your machine with your AWS CLI profile:

```sh
export AWS_PROFILE=your-profile
bash deploy/aws/trio-deploy.sh deploy
bash deploy/aws/trio-deploy.sh destroy
```

`deploy` prints each team's HTTPS URL, a command that reads that team's password, and the UTC auto-stop schedule. It does not print the password. The default schedule is `cron(0 13 * * ? *)` (13:00 UTC). Set `aws.auto_stop` to empty to leave the instance running. The monthly budget is named `trio-monthly-50usd`. It emails `aws.budget_email` at 80 percent of actual spend and at 100 percent of forecast spend. Leave that value empty in the repository. `destroy` deletes the instance, disk, address, secrets, logs, budget, and schedule. Settings come from `trio.config.yaml`. The S3 state option and the note for wiring `trio deploy aws` are in `deploy/aws/README.md`.

## Kubernetes

`deploy/helm/trio` is the same services as local Compose: the portal, memory, and one chief of staff, engineer, and tester for each team in `trio.config.yaml`. `environment` is `kubernetes`. Image names are `images.portal`, `images.runtime`, and `images.memory`. The gate runs `bash deploy/helm/check.sh` with a pinned Helm binary. That command lints the chart and renders it for 5 teams and for 50. It does not install a cluster.

## Add a team

Copy an existing team and add one config overlay.

1. Copy `apis/orders`, `screens/orders`, and `specs/orders` to the new team name. Set the package name and the `team` export.
2. Copy `config/teams/orders` to `config/teams/<team>/` and set `team:`.
3. Add `<team>` to `REQUIRED_TEAMS` in `platform/gate/src/teams.ts` and to `TEAMS` in `platform/portal/src/teams.ts`, in the same order.
4. Add `secrets.team_passwords.<team>: secret://team-<team>-password` to `config/base.yaml`. The value is a reference. The password stays outside the repository.
5. Add the CODEOWNERS lines the ownership check prints if you skip them: `/apis/<team>/`, `/screens/<team>/`, `/specs/<team>/`, and `/config/teams/<team>/`.

`@gwasan` is the placeholder owner. A GitHub App can be added later as a `kind: github_app` identity in `config/base.yaml`. The gate already accepts an approval from `<slug>[bot]`. Do not create the app until the owner says so.

Then run `pnpm gate`.

## Branch protection

The gate workflow's job is named `gate` (`.github/workflows/gate.yml`). Require that status check on `main`. If GitHub lists it as `gate / gate`, select that one.

This repository is public. GitHub Free includes branch protection and required code owner review on public repositories, so no plan upgrade is required for those features. Private personal repositories on the free plan do not include them. The token used from this environment could not read the current protection setting (HTTP 403), and this pull request does not change repository settings.

The cross-team check runs in that same `gate` job. A pull request that touches a second team's folders fails unless an owner of that team approves. The author's own review does not count. Someone who owns every team they touch, which is the placeholder owner today, is not blocked.

## Licences

Runtime and gate dependencies are open source: Node.js, TypeScript (Apache-2.0), pnpm (MIT), dependency-cruiser (MIT), Playwright (Apache-2.0), the `yaml` package (ISC), `@types/node` (MIT), check-jsonschema (Apache-2.0), OpenTofu 1.13.11 (MPL-2.0), tflint 0.66.0 (MPL-2.0), tflint-ruleset-aws 0.50.0 (MPL-2.0), the AWS provider 6.75.0 (MPL-2.0), the random provider 3.9.1 (MPL-2.0), Caddy 2.11.9 (Apache-2.0), Docker Compose 5.8.1 (Apache-2.0), and Helm 3.19.4 (Apache-2.0). The AWS module check downloads OpenTofu and tflint. It does not call AWS. The Helm check downloads Helm. It does not install a cluster.

These are not open-source dependencies of the running app, and this pull request does not call them:

- GitHub Actions, the hosted service that runs `.github/workflows/gate.yml`, is not open source. The spec names it as the gate. `actions/checkout`, `actions/setup-node`, `actions/setup-java`, `actions/cache`, and `pnpm/action-setup` are MIT. The Actions runner is MIT.
- The gate downloads TLA+ tools (`tla2tools.jar`, MIT) at the pinned release v1.8.0 and runs TLC on Eclipse Temurin (GPLv2 with the Classpath Exception). Those are check tools, not runtime dependencies.
- Amazon Bedrock is named in configuration as the later model host. It is a hosted service. The model ids are data. No model call is made here.
