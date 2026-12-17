# AWS deploy

OpenTofu module for one app: a single Graviton instance in the default VPC, HTTPS on a free hostname, and one password per team. The gate runs `bash deploy/aws/check.sh`. That command does not call AWS and does not apply this module.

Nothing here is applied from the repository's automation. You apply it on your machine, with your AWS CLI profile.

## Commands

From the repository root, with a profile that can create these resources in your account:

```sh
export AWS_PROFILE=your-profile
bash deploy/aws/trio-deploy.sh deploy
bash deploy/aws/trio-deploy.sh destroy
```

`deploy` prints each team's `https://…/team/<team>` URL and a `password_commands` entry. Run that command to read one password. The deploy command does not print the password.

`destroy` is safe to run again. With no state file and no `backend.s3.tf`, it exits before installing OpenTofu and before calling AWS. Otherwise it deletes the instance, the root disk, the elastic IP, the secrets, the log group, the budget, the SNS topic, and the stop schedule. A stopped instance is not enough: the disk and the elastic IP would still be billed. Destroy is what leaves nothing billable.

`TRIO_CONFIG` or `--config` selects the YAML file. The default is `trio.config.yaml` at the repository root.

## CLI wiring

The `trio` CLI package is not in this repository yet. `deploy/aws/cli-wiring.txt` is the contract: `trio deploy aws` runs `deploy/aws/trio-deploy.sh deploy`, and `trio destroy aws` runs `deploy/aws/trio-deploy.sh destroy`.

## What it creates

Names start with the `app` value, so more than one app can share an account.

- One Amazon Linux 2023 instance, default `t4g.medium` in `ap-southeast-2`, in a public subnet of the default VPC. Set `aws.subnet_id` to choose the subnet. Set `aws.instance_type` and `aws.architecture` together (`arm64` or `x86_64`).
- IMDSv2 required. No SSH key and no inbound port 22. Inbound traffic is 443 and 80 (the HTTP redirect).
- Encrypted gp3 root volume, 30 GB, deleted with the instance.
- An elastic IP. Session Manager is attached through the instance role (the SSM managed policy). No port 22.
- Docker and a pinned Compose plugin. User-data checks out `git.url` at `git.ref` and runs `docker compose up -d --build` for the portal, the memory service, and the three idle agent services (chief of staff, engineer, tester).
- Caddy on ports 80 and 443. With `aws.hostname` empty, the hostname is derived from the elastic IP: dashed `sslip.io` (default) or dotted `nip.io` when `aws.hostname_service` is `nip.io`. Set `aws.hostname` to a name you already control and point its A record at the elastic IP printed after deploy. `aws.hostname_service: dns` requires that name.
- One Secrets Manager secret per team, `<app>/team/<team>/password`, generated at apply time, recovery window 0 so the name can be created again after destroy. User-data writes them to `/var/lib/trio/passwords.json` on the instance. The portal reads that file and asks for the password on `/team/<team>` and `/v1/payments`. Health stays open.
- Instance role: `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` only for the model ids in `models`, `secretsmanager:GetSecretValue` and `DescribeSecret` only on `<app>/*`, and log writes only on this app's log group. The agent containers start idle and do not call a model. The role is there for when they do.
- A monthly cost budget named `<app>-monthly-<usd>usd` (`trio-monthly-50usd` at the default), notifying an SNS topic `<app>-budget` in us-east-1 at 80 percent actual spend and at 100 percent forecast spend. Set `aws.budget_email` to also email that address. Leave it empty in the repository. The budget watches the whole account. It warns. It does not stop spending. Set `aws.budget_enabled: false` to skip it.
- `aws.auto_stop` defaults to `cron(0 13 * * ? *)`, a nightly stop at 13:00 UTC. `deploy` prints that schedule. Set it to empty to leave the instance running, or to another UTC `cron(...)` or `rate(...)` expression. The disk and elastic IP remain until you destroy.

Burstable instance types (`t…`) use standard CPU credits.

The memory service is a SQLite file opened with `node:sqlite`. It stores `remember`, `recall`, and `forget`, filtered by team. It does not call a hosted model.

## State

The default state file is `deploy/aws/terraform.tfstate`. It is gitignored. It contains the generated passwords. Do not commit it. After a successful destroy, the script deletes `terraform.tfstate.backup`, which would otherwise keep those passwords.

For remote state, copy `backend.s3.tf.example` to `backend.s3.tf` and follow the comments in that file. The example uses an S3 lock file (`use_lockfile`), so there is no DynamoDB table. Create the bucket yourself. This module does not create it, and destroy does not delete it.

## Checks

`bash deploy/aws/check.sh` installs pinned OpenTofu 1.13.11 and tflint 0.66.0 (checksums in `versions.env`), then runs the config tests, `tofu fmt -check`, `tofu init -backend=false`, `tofu validate`, tflint with the AWS ruleset 0.50.0, and `tofu test` using a mocked AWS provider. It unsets AWS credentials before the plan so the test cannot apply against an account.
