data "aws_vpc" "default" {
  count   = var.subnet_id == "" ? 1 : 0
  default = true
}

data "aws_subnets" "public" {
  count = var.subnet_id == "" ? 1 : 0

  filter {
    name   = "vpc-id"
    values = data.aws_vpc.default[*].id
  }
}

data "aws_subnet" "chosen" {
  count = var.subnet_id == "" ? 0 : 1
  id    = var.subnet_id
}

locals {
  discovered_subnets = flatten(data.aws_subnets.public[*].ids)
  discovered_vpcs    = data.aws_vpc.default[*].id
  chosen_vpcs        = data.aws_subnet.chosen[*].vpc_id
  subnet_id = (
    var.subnet_id != "" ? var.subnet_id :
    length(local.discovered_subnets) > 0 ? sort(local.discovered_subnets)[0] : ""
  )
  vpc_id = (
    length(local.chosen_vpcs) > 0 ? local.chosen_vpcs[0] :
    length(local.discovered_vpcs) > 0 ? local.discovered_vpcs[0] : ""
  )
  # Ports opened to the world. SSH is a separate rule and is absent when ssh_cidr is empty.
  ingress_ports = {
    http  = 80
    https = 443
  }
}

resource "aws_security_group" "app" {
  name        = "${var.app_name}-https"
  description = "HTTP redirect and HTTPS for ${var.app_name}"
  vpc_id      = local.vpc_id

  tags = {
    Name = "${var.app_name}-https"
  }

  lifecycle {
    precondition {
      condition     = local.subnet_id != "" && local.vpc_id != ""
      error_message = "Fix: no subnet in the default VPC. Set aws.subnet_id in trio.config.yaml to a public subnet."
    }
  }
}

resource "aws_vpc_security_group_ingress_rule" "app" {
  for_each          = local.ingress_ports
  security_group_id = aws_security_group.app.id
  description       = each.key
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  count             = var.ssh_cidr == "" ? 0 : 1
  security_group_id = aws_security_group.app.id
  description       = "ssh"
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  cidr_ipv4         = var.ssh_cidr
}

resource "aws_vpc_security_group_egress_rule" "app" {
  security_group_id = aws_security_group.app.id
  description       = "outbound"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}
