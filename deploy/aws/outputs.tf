output "hostname" {
  description = "HTTPS hostname. A derived sslip.io or nip.io name, or the hostname from configuration."
  value       = local.hostname
}

output "elastic_ip" {
  description = "Elastic IP. Point a custom hostname's A record here when you set one."
  value       = aws_eip.app.public_ip
}

output "team_urls" {
  description = "Per-team portal URLs. Passwords are not included."
  value = {
    for team in var.teams : team => "https://${local.hostname}/team/${team}"
  }
}

output "password_commands" {
  description = "Shell commands that print one team's password. The password is not in this output."
  value = {
    for team in var.teams : team => "aws ssm get-parameter --region ${var.region} --name /${var.app_name}/team/${team}/password --with-decryption --query Parameter.Value --output text"
  }
}

output "instance_id" {
  description = "EC2 instance id."
  value       = aws_instance.app.id
}

output "auto_stop" {
  description = "UTC schedule that stops the instance. Empty means auto-stop is disabled."
  value       = var.auto_stop
}
