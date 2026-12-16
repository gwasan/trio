resource "random_password" "team" {
  for_each = toset(var.teams)
  length   = 32
  special  = false
}

resource "aws_secretsmanager_secret" "team" {
  for_each                = toset(var.teams)
  name                    = "${var.app_name}/team/${each.key}/password"
  recovery_window_in_days = 0
  description             = "Portal password for /team/${each.key}"
}

resource "aws_secretsmanager_secret_version" "team" {
  for_each      = toset(var.teams)
  secret_id     = aws_secretsmanager_secret.team[each.key].id
  secret_string = random_password.team[each.key].result
}
