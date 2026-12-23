# Fixture ids below are not an account. The mock provider must hand the
# AWS provider values that pass its plan-time checks.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "000000000000"
    }
  }

  mock_data "aws_ssm_parameter" {
    defaults = {
      insecure_value = "ami-0abc1234def567890"
      value          = "ami-0abc1234def567890"
    }
  }

  mock_data "aws_subnet" {
    defaults = {
      vpc_id = "vpc-0abc1234def567890"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::000000000000:role/trio"
    }
  }

  mock_resource "aws_instance" {
    defaults = {
      id  = "i-0abc1234def567890"
      arn = "arn:aws:ec2:ap-southeast-2:000000000000:instance/i-0abc1234def567890"
    }
  }

  mock_resource "aws_eip" {
    defaults = {
      id            = "eipalloc-0abc1234def567890"
      allocation_id = "eipalloc-0abc1234def567890"
      public_ip     = "203.0.113.10"
    }
  }

  mock_resource "aws_security_group" {
    defaults = {
      id = "sg-0abc1234def567890"
    }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:ap-southeast-2:000000000000:log-group:trio"
    }
  }

  mock_resource "aws_ssm_parameter" {
    defaults = {
      arn = "arn:aws:ssm:ap-southeast-2:000000000000:parameter/trio/team/payments/password"
    }
  }
}

mock_provider "aws" {
  alias = "use1"

  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-east-1:000000000000:trio-budget"
    }
  }
}

run "custom_hostname" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments", "orders", "catalog", "accounts", "support"]
    model_ids        = ["openai.gpt-oss-20b-1:0", "qwen.qwen3-coder-30b-a3b-v1:0", "openai.gpt-oss-120b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "dns"
    hostname         = "demo.example.com"
    budget_enabled   = true
    budget_usd       = 50
    auto_stop        = ""
    acme_email       = ""
  }

  assert {
    condition     = aws_instance.app.instance_type == "t4g.medium"
    error_message = "instance type must be t4g.medium"
  }

  assert {
    condition     = aws_instance.app.metadata_options[0].http_tokens == "required"
    error_message = "IMDSv2 must be required"
  }

  assert {
    condition     = aws_instance.app.metadata_options[0].http_put_response_hop_limit == 2
    error_message = "containers need hop limit 2 to read the instance role"
  }

  assert {
    condition     = aws_instance.app.root_block_device[0].volume_size == 30 && aws_instance.app.root_block_device[0].volume_type == "gp3" && aws_instance.app.root_block_device[0].encrypted == true && aws_instance.app.root_block_device[0].delete_on_termination == true
    error_message = "root volume must be encrypted gp3, 30 GB, deleted with the instance"
  }

  assert {
    condition     = toset(values(local.ingress_ports)) == toset([80, 443])
    error_message = "only ports 80 and 443 may be opened to the world"
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ssh) == 0
    error_message = "SSH stays closed when ssh_cidr is empty"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.app["https"].from_port == 443 && aws_vpc_security_group_ingress_rule.app["http"].from_port == 80
    error_message = "https and http rules must match"
  }

  assert {
    condition     = aws_ssm_parameter.team["payments"].name == "/trio/team/payments/password" && aws_ssm_parameter.team["payments"].type == "SecureString" && aws_ssm_parameter.team["payments"].tier == "Standard"
    error_message = "each team password is a standard SecureString parameter /<app>/team/<team>/password"
  }

  assert {
    condition     = strcontains(aws_iam_role_policy.bedrock.policy, "foundation-model/*") && strcontains(aws_iam_role_policy.bedrock.policy, "inference-profile/*") && strcontains(aws_iam_role_policy.bedrock.policy, "bedrock:InvokeModel") && strcontains(aws_iam_role_policy.bedrock.policy, "bedrock:InvokeModelWithResponseStream")
    error_message = "Bedrock invoke must allow foundation models and inference profiles"
  }

  assert {
    condition     = strcontains(aws_iam_role_policy.secrets.policy, "ssm:GetParameter") && strcontains(aws_iam_role_policy.secrets.policy, "ssm:GetParametersByPath") && strcontains(aws_iam_role_policy.secrets.policy, "parameter/trio/*")
    error_message = "the instance role must read /<app>/* from Parameter Store"
  }

  assert {
    condition     = tonumber(aws_budgets_budget.monthly[0].limit_amount) == 50 && length(aws_scheduler_schedule.stop) == 0
    error_message = "the budget defaults to 50 USD and an empty auto_stop disables the nightly stop"
  }

  assert {
    condition     = aws_budgets_budget.monthly[0].name == "trio-monthly-50usd" && output.auto_stop == ""
    error_message = "the budget is named trio-monthly-50usd and an empty auto_stop disables the nightly stop"
  }

  assert {
    condition = length([
      for note in aws_budgets_budget.monthly[0].notification : note
      if note.notification_type == "ACTUAL" && tonumber(note.threshold) == 80 && length(note.subscriber_email_addresses) == 0
      ]) == 1 && length([
      for note in aws_budgets_budget.monthly[0].notification : note
      if note.notification_type == "FORECASTED" && tonumber(note.threshold) == 100 && length(note.subscriber_email_addresses) == 0
    ]) == 1
    error_message = "the default budget warns at 80 percent actual and 100 percent forecast with no email address"
  }

  assert {
    condition     = output.team_urls["payments"] == "https://demo.example.com/team/payments" && strcontains(output.password_commands["payments"], "/trio/team/payments/password") && strcontains(output.password_commands["payments"], "ssm get-parameter") && !strcontains(output.password_commands["payments"], "secret_string")
    error_message = "outputs must be team URLs and a command to read a password"
  }
}

run "auto_stop" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = false
    budget_usd       = 50
    auto_stop        = "cron(0 13 * * ? *)"
    acme_email       = ""
  }

  assert {
    condition     = length(aws_budgets_budget.monthly) == 0
    error_message = "the budget can be turned off"
  }

  assert {
    condition     = aws_scheduler_schedule.stop[0].schedule_expression == "cron(0 13 * * ? *)"
    error_message = "auto-stop must use the configured UTC expression"
  }

  assert {
    condition     = output.hostname == "203-0-113-10.sslip.io" && output.team_urls["payments"] == "https://203-0-113-10.sslip.io/team/payments"
    error_message = "an empty hostname on sslip.io is derived from the elastic IP"
  }
}

run "nightly_stop" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = false
    budget_usd       = 50
    acme_email       = ""
  }

  assert {
    condition     = aws_scheduler_schedule.stop[0].schedule_expression == "cron(0 13 * * ? *)" && output.auto_stop == "cron(0 13 * * ? *)"
    error_message = "the instance stops nightly at 13:00 UTC unless auto_stop is empty"
  }
}

run "budget_alerts" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = true
    budget_usd       = 50
    auto_stop        = ""
    budget_email     = "budget-alert@example.com"
    acme_email       = ""
  }

  assert {
    condition     = aws_budgets_budget.monthly[0].name == "trio-monthly-50usd"
    error_message = "the budget is named trio-monthly-50usd"
  }

  assert {
    condition = length([
      for note in aws_budgets_budget.monthly[0].notification : note
      if note.notification_type == "ACTUAL" && tonumber(note.threshold) == 80 && contains(note.subscriber_email_addresses, var.budget_email)
      ]) == 1 && length([
      for note in aws_budgets_budget.monthly[0].notification : note
      if note.notification_type == "FORECASTED" && tonumber(note.threshold) == 100 && contains(note.subscriber_email_addresses, var.budget_email)
    ]) == 1
    error_message = "the budget emails the configured address at 80 percent actual and 100 percent forecast"
  }
}

run "custom_stop" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = false
    budget_usd       = 50
    auto_stop        = "cron(15 4 * * ? *)"
    acme_email       = ""
  }

  assert {
    condition     = aws_scheduler_schedule.stop[0].schedule_expression == "cron(15 4 * * ? *)" && output.auto_stop == "cron(15 4 * * ? *)"
    error_message = "auto-stop must use the configured expression, not a hardcoded clock"
  }
}

run "ssh_cidr" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = false
    budget_usd       = 50
    auto_stop        = ""
    ssh_cidr         = "203.0.113.4/32"
    acme_email       = ""
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.ssh) == 1 && aws_vpc_security_group_ingress_rule.ssh[0].cidr_ipv4 == "203.0.113.4/32" && aws_vpc_security_group_ingress_rule.ssh[0].from_port == 22 && aws_vpc_security_group_ingress_rule.ssh[0].to_port == 22
    error_message = "SSH opens only to the configured CIDR"
  }

  assert {
    condition     = aws_instance.app.instance_type == "t4g.medium" && aws_instance.app.root_block_device[0].volume_size == 30
    error_message = "the instance stays a t4g.medium with its 30 GB disk"
  }
}

run "ssh_world_rejected" {
  command = plan

  variables {
    app_name         = "trio"
    region           = "ap-southeast-2"
    git_url          = "https://github.com/gwasan/trio.git"
    git_ref          = "main"
    teams            = ["payments"]
    model_ids        = ["openai.gpt-oss-20b-1:0"]
    instance_type    = "t4g.medium"
    architecture     = "arm64"
    root_volume_gb   = 30
    subnet_id        = "subnet-test"
    hostname_service = "sslip.io"
    hostname         = ""
    budget_enabled   = false
    budget_usd       = 50
    auto_stop        = ""
    ssh_cidr         = "0.0.0.0/0"
    acme_email       = ""
  }

  expect_failures = [var.ssh_cidr]
}
