# AWS deploy

OpenTofu module for one app: a single Graviton instance in the default VPC, HTTPS on a free hostname, and one password per team. The gate runs `bash deploy/aws/check.sh`. That command does not call AWS and does not apply this module.

Nothing here is applied from the repository's automation. You apply it on your machine, with your AWS CLI profile.

## Commands

From the repository root, with a profile that can create these resources in your account:

```sh
export AWS_PROFILE=your-profile
bash deploy/aws/trio-deploy.sh deploy
bash deploy/aws/trio-deploy.sh smoke
bash deploy/aws/trio-deploy.sh destroy --yes
```

From a generated app, `pnpm exec trio deploy aws`, `pnpm exec trio deploy smoke`, and `pnpm exec trio destroy aws --yes` run the same script. State for that app is `deploy/aws-state/terraform.tfstate`.

`deploy` prints each team's HTTPS URL and a `password_commands` entry. Run that command to read one password. The deploy command leaves the password out of its output. It refuses an instance type other than `t4g.medium`, an architecture other than `arm64`, a root volume other than 30 GB, and `aws.budget_enabled: true`.

`smoke` requests `GET /<team>/health` and `GET /<team>/api/health` for every team, signs in to `GET /team/<team>/workspace`, then sends `POST /agent/round-trip`. It reads each team password with the AWS CLI, or from the JSON file that `TRIO_TEAM_PASSWORDS_FILE` names. Without a password it checks that the signed-out workspace answers HTTP 401, so a portal with no workspace route still fails. Pass `--base-url` to check a host without reading Terraform state. Each check prints `pass:` or `fail:` with its HTTP status or the reason, such as `connection refused` or `timed out`, as soon as it finishes. One request gives up after 15 seconds (`TRIO_SMOKE_REQUEST_TIMEOUT`). The command retries for up to 1200 seconds (20 minutes, 120 attempts 10 seconds apart), so a first-boot build of every team image can finish, and then stops with a summary and a `Fix:` line. `TRIO_SMOKE_ATTEMPTS`, `TRIO_SMOKE_INTERVAL`, and `TRIO_SMOKE_TIMEOUT` change that wait.

`destroy` is safe to run again. With no state file and no `backend.s3.tf`, it exits before installing OpenTofu and before calling AWS. Otherwise it asks for `--yes`, or for the word yes on a terminal, and then deletes the instance, the root disk, the elastic IP, the secrets, the log group, the SNS topic, and the stop schedule. A non-interactive run without `--yes` exits with a `Fix:` line before OpenTofu. With `aws.budget_enabled: false` the existing account budget stays. A stopped instance leaves the disk and the elastic IP billed. Destroy removes those.

`TRIO_CONFIG` or `--config` selects the YAML file. The default is `trio.config.yaml` at the repository root.

## CLI wiring

`packages/cli` runs this script. `deploy/aws/cli-wiring.txt` records the three commands. The module stays in `deploy/aws`.

## What it creates

Names start with the `app` value, so more than one app can share an account.

- One Amazon Linux 2023 instance. The one-command deploy keeps `t4g.medium` and `arm64` in `ap-southeast-2`, in a public subnet of the default VPC. Set `aws.subnet_id` to choose the subnet. OpenTofu still accepts another instance type and architecture for a plan you run yourself. `trio deploy aws` refuses those values.
- IMDSv2 required, hop limit 2. No SSH key. Port 22 is absent when `aws.ssh_cidr` is empty, and opens only to that CIDR otherwise. `0.0.0.0/0` is rejected. World inbound traffic is 443 and 80 (the HTTP redirect).
- Encrypted gp3 root volume, 30 GB, deleted with the instance. The command refuses a larger disk. There is no load balancer, NAT gateway, extra volume, or database.
- An elastic IP. Session Manager is attached through the instance role (the SSM managed policy).
- Docker and a pinned Compose plugin. User-data checks out `git.url` at `git.ref`. A repository that contains `deploy/render-stack.mjs` renders one Next.js web and one NestJS api for each team that has an `apps/<team>/` folder, plus the portal, a small agent, and Caddy, and starts that compose file. The portal container installs the workspace's own `trio` pin and runs the same team workspace server as `trio dev`. A `--target-repo` team has no folder, so it gets only its `/team/<team>` workspace. When `/<app>/github/token` holds a token, an approved build clones the team's target repository into `/var/lib/trio/teams/<team>/checkout`, then pushes a branch and opens an issue and a pull request there. The token needs write access to that repository's contents, issues, and pull requests. This repository has no such file, so user-data starts `deploy/aws/compose.yaml`: the portal, the memory service, and the three idle agent services.
- Caddy on ports 80 and 443, image pinned by digest on the public ECR mirror. With `aws.hostname` empty, the hostname is derived from the elastic IP: dashed `sslip.io` (default) or dotted `nip.io` when `aws.hostname_service` is `nip.io`. Set `aws.hostname` to a name you already control and point its A record at the elastic IP printed after deploy. `aws.hostname_service: dns` requires that name. On a generated app, Caddy sends `/<team>/api` to that team's api and `/<team>` to that team's web.
- One Parameter Store `SecureString` per team, `/<app>/team/<team>/password`, standard tier, generated at apply time. User-data writes them to `/var/lib/trio/passwords.json` on the instance. The portal reads that file and asks for the password on `/team/<team>` and `/v1/payments`. Health stays open. The portal container that `deploy/render-stack.mjs` starts exits with a `Fix:` line when the password file is missing or a team has no password. A signed-out browser `GET /team/<team>` returns the login form with HTTP 200. Unauthenticated API and Basic Auth requests stay HTTP 401.
- Instance role: `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on foundation models and inference profiles, `ssm:GetParameter`, `ssm:GetParameters`, and `ssm:GetParametersByPath` on `/<app>/*`, `kms:Decrypt` only through SSM, and log writes only on this app's log group. The generated-app agent calls Bedrock with that role. Its environment has the region and the model id. Compose health checks stay on `/health` and do not call Bedrock. The framework portal uses the same instance role.
- A monthly cost budget named `<app>-monthly-<usd>usd` when `aws.budget_enabled` is true, notifying an SNS topic `<app>-budget` in us-east-1 at 80 percent actual spend and at 100 percent forecast spend. Set `aws.budget_email` to also email that address. Leave it empty in the repository. The budget watches the whole account. It warns. It does not stop spending. Checked-in configs set `aws.budget_enabled: false` because the account already has `trio-monthly-50usd`. `trio deploy aws` refuses to turn the flag on.
- `aws.auto_stop` defaults to `cron(0 13 * * ? *)`, a nightly stop at 13:00 UTC. `deploy` prints that schedule. Set it to empty to leave the instance running, or to another UTC `cron(...)` or `rate(...)` expression. The disk and elastic IP remain until you destroy.

Burstable instance types (`t…`) use standard CPU credits.

The memory service is a SQLite file opened with `node:sqlite`. It stores `remember`, `recall`, and `forget`, filtered by team. It does not call a hosted model.

## State

The default state file is `deploy/aws/terraform.tfstate`. It is gitignored. It contains the generated passwords. Do not commit it. After a successful destroy, the script deletes `terraform.tfstate.backup`, which would otherwise keep those passwords.

For remote state, copy `backend.s3.tf.example` to `backend.s3.tf` and follow the comments in that file. The example uses an S3 lock file (`use_lockfile`), so there is no DynamoDB table. Create the bucket yourself. This module does not create it, and destroy does not delete it.

## Checks

`bash deploy/aws/check.sh` installs pinned OpenTofu 1.13.11 and tflint 0.66.0 (checksums in `versions.env`), then runs the config tests, `tofu fmt -check`, `tofu init -backend=false`, `tofu validate`, tflint with the AWS ruleset 0.50.0, and `tofu test` using a mocked AWS provider. It unsets AWS credentials before the plan so the test cannot apply against an account.

## Upgrade the portal with automatic rollback

Run this on the host after placing the new release files in the workspace:

```sh
node deploy/aws/post-deploy-smoke.mjs --upgrade --compose /opt/trio/deploy/stack.compose.yaml --config /opt/trio/trio.config.yaml --base-url https://portal.example.com
```

The command backs up the current portal image and configuration, builds and starts the new portal, and checks portal health, every team's signed-in workspace, and one no-write dry-run chat per team. If any check fails, it restores the backup and exits with an error. Backups are kept outside the workspace, or in the folder given by --backup-dir.
