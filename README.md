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

With Docker installed, `make start` builds and starts the same portal with Compose and waits until `/health` succeeds. `make stop` shuts it down. Nothing in this step calls a paid service. The portal does not call a model. The runtime spike does, and only when you point it at a provider.

## Model providers

The runtime does not depend on, bundle, or require a gateway. A ladder rung's `provider` selects an adapter. Built-ins are `bedrock` and `openai-compatible`. A module path in `providers.<name>.adapter` that exports `createProvider` is a third adapter, with no core change. `openai-compatible` is plain Chat Completions: `base_url`, an optional `path`, an `api_key` that is an `env:NAME` reference, and a `headers` map whose values can be env references. The model id is sent unchanged. `bedrock.mode: fake` stays on the scripted client. `aws` or `TRIO_BEDROCK_MODE=aws` uses the registry. Usage from every adapter is priced per million tokens and stopped at `bedrock.spend_cap_usd`.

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
        name: openai.gpt-oss-20b-1:0
        max_tokens: 8192
        input_per_million: 0.0721
        output_per_million: 0.309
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

`deploy/aws/` is an OpenTofu module for one app. The gate checks it and does not call AWS. Deploy and destroy run on your machine with your AWS CLI profile:

```sh
export AWS_PROFILE=your-profile
bash deploy/aws/trio-deploy.sh deploy
bash deploy/aws/trio-deploy.sh destroy
```

`deploy` prints each team's HTTPS URL and a command that reads that team's password. It does not print the password. `destroy` deletes the instance, disk, address, secrets, logs, budget, and schedule. Settings come from `trio.config.yaml`. The S3 state option and the note for wiring `trio deploy aws` are in `deploy/aws/README.md`.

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

Runtime and gate dependencies are open source: Node.js, TypeScript (Apache-2.0), pnpm (MIT), dependency-cruiser (MIT), Playwright (Apache-2.0), the `yaml` package (ISC), `@types/node` (MIT), check-jsonschema (Apache-2.0), OpenTofu 1.13.11 (MPL-2.0), tflint 0.66.0 (MPL-2.0), tflint-ruleset-aws 0.50.0 (MPL-2.0), the AWS provider 6.75.0 (MPL-2.0), the random provider 3.9.1 (MPL-2.0), Caddy 2.11.9 (Apache-2.0), and Docker Compose 5.8.1 (Apache-2.0). The AWS module check downloads OpenTofu and tflint. It does not call AWS.

These are not open-source dependencies of the running app, and this pull request does not call them:

- GitHub Actions, the hosted service that runs `.github/workflows/gate.yml`, is not open source. The spec names it as the gate. `actions/checkout`, `actions/setup-node`, `actions/setup-java`, `actions/cache`, and `pnpm/action-setup` are MIT. The Actions runner is MIT.
- The gate downloads TLA+ tools (`tla2tools.jar`, MIT) at the pinned release v1.8.0 and runs TLC on Eclipse Temurin (GPLv2 with the Classpath Exception). Those are check tools, not runtime dependencies.
- Amazon Bedrock is named in configuration as the later model host. It is a hosted service. The model ids are data. No model call is made here.
