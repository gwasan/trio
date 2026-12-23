resource "random_password" "team" {
  for_each = toset(var.teams)
  length   = 32
  special  = false
}

resource "aws_ssm_parameter" "team" {
  for_each    = toset(var.teams)
  name        = "/${var.app_name}/team/${each.key}/password"
  description = "Portal password for /team/${each.key}"
  type        = "SecureString"
  tier        = "Standard"
  value       = random_password.team[each.key].result
}
