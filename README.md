# trio

Open-source framework for a team of agents: chief of staff, engineer, and tester. Configuration stays in YAML. This repository is the framework. Application teams live in a repository created with `create-trio`.

## Install

Node.js 22.18 or newer and pnpm 10.33.4.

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
pnpm add https://github.com/gwasan/trio/releases/download/v0.1.0/trio-0.1.0.tgz
```

Or from the tag, after that tag exists:

```sh
pnpm add github:gwasan/trio#v0.1.0
```

`@trio/runtime` and `@trio/gate` are attached to the same release as `trio-runtime-0.1.0.tgz` and `trio-gate-0.1.0.tgz`. The release job builds `dist/` and the runtime tarball. `dist/` is not committed. The runtime tarball contains the state machine, the agent runtime, and `deploy/aws`. The `trio` tarball also contains `deploy/aws`. This workflow does not publish to npm.

## New application

```sh
pnpm exec create-trio ../trio-demo
cd ../trio-demo
pnpm install
pnpm exec trio add team payments
pnpm gate
pnpm dev
```

`trio new <dir>` is the same generator. The template writes `trio.config.yaml` (`extends: trio/defaults`), empty `apis/`, `screens/`, `specs/`, and `config/teams/`, `CODEOWNERS`, Docker Compose, Helm values, and `.github/workflows/gate.yml`. That workflow calls `gwasan/trio/.github/workflows/gate-reusable.yml` pinned to the trio version. An application cannot replace the gate steps.

The portal chat panel posts to that team's chief of staff. The reply comes from the chief of staff agent. The portal uses the fake provider and does not call a paid model.

`trio add team <name>` creates the four team folders, the CODEOWNERS lines, the portal link, and `secret://team-<name>-password`. The password is stored in AWS Secrets Manager at deploy time. Helm values store the secret id only. Nothing in git is the password.

`trio check` runs the same checks CI runs. `trio upgrade [version]` moves the pin and applies files in `migrations/`.

Require the `gate` status check on `main`. On this repository the check name is `gate`. A generated app calls the reusable workflow, so GitHub reports that app's check as `gate / gate`. See `template/app/BRANCH_PROTECTION.md`.

Team names come from `config/teams/*/team.yaml` or the `teams` list in `trio.config.yaml`. There is no hard-coded team list. `region` is configuration. The default is `ap-southeast-2` (Sydney).

## Framework gate

```sh
pnpm install
python3 -m venv .venv
.venv/bin/pip install -r platform/gate/requirements.txt
pnpm exec playwright install chromium
pnpm gate
```

`pnpm gate` and `trio check` run one step list (`packages/cli/src/gate-steps.ts`): lint, the dynamic-import check, typecheck, boundaries, tests, the configuration secret check, ownership, evidence, the timer check, the runtime spike, the payments screen smoke test, the AWS module check, and the work-item model with TLC. On a pull request the same command then runs the cross-team scope check. Pushing this repository's `main` branch does not run scope. CI runs `pnpm gate`, so it cannot drift from `trio check`.

The payments, orders, catalog, accounts, and support trees are fixtures under `template/fixtures/demo/` so the framework tests still have a complete team. They are not application code on `main`.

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

Inside an application:

```sh
trio add team billing
```

That writes `apis/billing`, `screens/billing`, `specs/billing`, `config/teams/billing`, four CODEOWNERS lines, a portal link, and the secret reference.

## Licences

Runtime and gate dependencies are open source: Node.js, TypeScript (Apache-2.0), pnpm (MIT), dependency-cruiser (MIT), Playwright (Apache-2.0), the `yaml` package (ISC), `@types/node` (MIT), check-jsonschema (Apache-2.0), OpenTofu 1.13.11 (MPL-2.0), tflint 0.66.0 (MPL-2.0), tflint-ruleset-aws 0.50.0 (MPL-2.0), the AWS provider 6.75.0 (MPL-2.0), the random provider 3.9.1 (MPL-2.0), Caddy 2.11.9 (Apache-2.0), and Docker Compose 5.8.1 (Apache-2.0). This repository is MIT. The AWS module check downloads OpenTofu and tflint. It does not call AWS.

These are not open-source libraries, and this repository does not call them:

- GitHub Actions, the hosted service that runs the workflows, is not open source. `actions/checkout`, `actions/setup-node`, `actions/setup-java`, `actions/cache`, and `pnpm/action-setup` are MIT. The Actions runner is MIT.
- The gate downloads TLA+ tools (`tla2tools.jar`, MIT) at the pinned release v1.8.0 and runs TLC on Eclipse Temurin (GPLv2 with the Classpath Exception). Those are check tools, not runtime dependencies.
- Amazon Bedrock is named in configuration as the later model host. It is a hosted service. The model ids are data. No model call is made here.
- AWS Secrets Manager is the deploy-time store for a team's portal password. Helm and Compose record a secret id. The released runtime package declares `@aws-sdk/client-bedrock-runtime` for the agent runtime. The gate does not call Bedrock or Secrets Manager.
