variable "app_name" {
  type        = string
  description = "Prefix on every name so many apps can share one account."

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,31}$", var.app_name))
    error_message = "app_name must be a lowercase name of at most 32 characters."
  }
}

variable "region" {
  type        = string
  description = "Region for the instance, parameters, and logs. Default in trio.config.yaml is ap-southeast-2."

  validation {
    condition     = can(regex("^[a-z]{2}-[a-z]+-[0-9]$", var.region))
    error_message = "region must look like ap-southeast-2."
  }
}

variable "git_url" {
  type        = string
  description = "HTTPS git URL of the app repository. No credentials in the URL."

  validation {
    condition     = can(regex("^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~!$&'()*+,;=%-]*)+$", var.git_url)) && !strcontains(var.git_url, "@")
    error_message = "git_url must be an https URL without credentials."
  }
}

variable "git_ref" {
  type        = string
  description = "Git branch, tag, or commit the instance checks out."

  validation {
    condition     = can(regex("^[A-Za-z0-9._/-]+$", var.git_ref)) && !strcontains(var.git_ref, "..")
    error_message = "git_ref must be a branch, tag, or commit without '..'."
  }
}

variable "teams" {
  type        = list(string)
  description = "Team names. Each one gets a Parameter Store password and a /team/<team> URL."

  validation {
    condition     = length(var.teams) > 0 && length(toset(var.teams)) == length(var.teams) && alltrue([for team in var.teams : can(regex("^[a-z][a-z0-9-]{0,31}$", team))])
    error_message = "teams must be unique lowercase names."
  }
}

variable "model_ids" {
  type        = list(string)
  description = "Bedrock model ids the instance role may invoke. No other model id is allowed."

  validation {
    condition     = length(var.model_ids) > 0 && alltrue([for id in var.model_ids : can(regex("^[a-z0-9][a-z0-9._:-]{0,127}$", id))])
    error_message = "model_ids must be Bedrock model id strings."
  }
}

variable "instance_type" {
  type        = string
  description = "EC2 instance type. The default in trio.config.yaml is t4g.medium (Graviton)."

  validation {
    condition     = can(regex("^[a-z][a-z0-9]*\\.[a-z0-9]+$", var.instance_type))
    error_message = "instance_type must look like t4g.medium."
  }
}

variable "architecture" {
  type        = string
  description = "CPU architecture of the Amazon Linux 2023 image. arm64 for Graviton, x86_64 otherwise."

  validation {
    condition     = contains(["arm64", "x86_64"], var.architecture)
    error_message = "architecture must be arm64 or x86_64."
  }
}

variable "root_volume_gb" {
  type        = number
  description = "Encrypted gp3 root volume size in GB. Default 30."

  validation {
    condition     = var.root_volume_gb >= 30 && var.root_volume_gb <= 100 && floor(var.root_volume_gb) == var.root_volume_gb
    error_message = "root_volume_gb must be a whole number from 30 to 100."
  }
}

variable "subnet_id" {
  type        = string
  description = "Public subnet id. Empty uses the first subnet of the default VPC, sorted by id."

  validation {
    condition     = var.subnet_id == "" || can(regex("^subnet-[a-z0-9]+$", var.subnet_id))
    error_message = "subnet_id must be empty or a subnet id."
  }
}

variable "hostname_service" {
  type        = string
  description = "sslip.io or nip.io when hostname is empty. dns means hostname is required."

  validation {
    condition     = contains(["sslip.io", "nip.io", "dns"], var.hostname_service)
    error_message = "hostname_service must be sslip.io, nip.io, or dns."
  }
}

variable "hostname" {
  type        = string
  description = "Exact HTTPS hostname. Empty derives a name from the elastic IP and hostname_service."

  validation {
    condition     = (var.hostname == "" && var.hostname_service != "dns") || can(regex("^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$", var.hostname))
    error_message = "Set hostname to a DNS name, or leave it empty and use sslip.io or nip.io."
  }
}

variable "budget_enabled" {
  type        = bool
  description = "Create an account-wide monthly cost budget named <app>-monthly-<usd>usd."
}

variable "budget_usd" {
  type        = number
  description = "Monthly budget amount in US dollars. Default 50."

  validation {
    condition     = var.budget_usd >= 1 && var.budget_usd <= 1000 && floor(var.budget_usd) == var.budget_usd
    error_message = "budget_usd must be a whole number from 1 to 1000."
  }
}

variable "auto_stop" {
  type        = string
  description = "EventBridge Scheduler expression that stops the instance. The default is a nightly stop at 13:00 UTC. Set to empty to leave the instance running."
  default     = "cron(0 13 * * ? *)"

  validation {
    condition     = var.auto_stop == "" || can(regex("^(cron|rate)\\([^)]+\\)$", var.auto_stop))
    error_message = "auto_stop must be empty or a cron(...) or rate(...) expression."
  }
}

variable "budget_email" {
  type        = string
  description = "Inbox for the 80 percent actual alert and the 100 percent forecast alert. Empty keeps those alerts on the SNS topic only. Do not commit an address."
  default     = ""

  validation {
    condition     = var.budget_email == "" || can(regex("^[^\\s@]+@[^\\s@]+$", var.budget_email))
    error_message = "budget_email must be empty or an email address."
  }
}

variable "ssh_cidr" {
  type        = string
  description = "CIDR allowed to reach port 22. Empty opens no SSH. 0.0.0.0/0 is rejected."
  default     = ""

  validation {
    condition     = var.ssh_cidr == "" || (var.ssh_cidr != "0.0.0.0/0" && can(cidrhost(var.ssh_cidr, 0)))
    error_message = "ssh_cidr must be empty or an IPv4 CIDR other than 0.0.0.0/0."
  }
}

variable "acme_email" {
  type        = string
  description = "Optional email for the certificate issuer. Empty omits it. Do not commit a personal address unless you mean to."

  validation {
    condition     = var.acme_email == "" || can(regex("^[^\\s@]+@[^\\s@]+$", var.acme_email))
    error_message = "acme_email must be empty or an email address."
  }
}
