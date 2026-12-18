locals {
  compose_version = "5.8.1"
  compose_sha_arm = "e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce"
  compose_sha_amd = "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359"
  buildx_version  = "0.39.1"
  buildx_sha_arm  = "05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8"
  buildx_sha_amd  = "903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4"
  ami_parameter = (
    var.architecture == "arm64"
    ? "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
    : "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
  )
  hostname = (
    var.hostname != "" ? var.hostname :
    var.hostname_service == "nip.io"
    ? "${aws_eip.app.public_ip}.nip.io"
    : "${replace(aws_eip.app.public_ip, ".", "-")}.${var.hostname_service}"
  )
}

data "aws_ssm_parameter" "ami" {
  name = local.ami_parameter
}

resource "aws_eip" "app" {
  domain = "vpc"

  tags = {
    Name = var.app_name
  }
}

resource "aws_instance" "app" {
  ami                         = data.aws_ssm_parameter.ami.insecure_value
  instance_type               = var.instance_type
  subnet_id                   = local.subnet_id
  vpc_security_group_ids      = [aws_security_group.app.id]
  iam_instance_profile        = aws_iam_instance_profile.app.name
  associate_public_ip_address = true
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    app_name        = var.app_name
    region          = var.region
    git_url         = var.git_url
    git_ref         = var.git_ref
    teams_csv       = join(",", var.teams)
    eip             = aws_eip.app.public_ip
    hostname        = local.hostname
    acme_email      = var.acme_email
    compose_version = local.compose_version
    compose_sha_arm = local.compose_sha_arm
    compose_sha_amd = local.compose_sha_amd
    buildx_version  = local.buildx_version
    buildx_sha_arm  = local.buildx_sha_arm
    buildx_sha_amd  = local.buildx_sha_amd
  })

  # Hop limit 2 so containers can read the instance role through IMDSv2.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_size           = var.root_volume_gb
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true

    tags = {
      Name = "${var.app_name}-root"
    }
  }

  dynamic "credit_specification" {
    for_each = startswith(var.instance_type, "t") ? [1] : []
    content {
      cpu_credits = "standard"
    }
  }

  tags = {
    Name = var.app_name
  }

  depends_on = [
    aws_cloudwatch_log_group.app,
    aws_secretsmanager_secret_version.team,
  ]
}

resource "aws_eip_association" "app" {
  instance_id   = aws_instance.app.id
  allocation_id = aws_eip.app.id
}

resource "aws_cloudwatch_log_group" "app" {
  name              = var.app_name
  retention_in_days = 7
}
