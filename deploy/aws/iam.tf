data "aws_caller_identity" "current" {}

locals {
  instance_assume = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
  bedrock_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "InvokeConfiguredModels"
      Effect = "Allow"
      Action = [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
      ]
      Resource = concat(
        [for id in var.model_ids : "arn:aws:bedrock:${var.region}::foundation-model/${id}"],
        [
          "arn:aws:bedrock:*::foundation-model/*",
          "arn:aws:bedrock:*:*:inference-profile/*",
        ],
      )
    }]
  })
  secrets_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadAppParameters"
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath",
        ]
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/${var.app_name}/*"
      },
      {
        Sid      = "DecryptAppParameters"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = "*"
        Condition = {
          StringEquals = {
            "kms:ViaService" = "ssm.${var.region}.amazonaws.com"
          }
        }
      },
    ]
  })
  logs_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "WriteAppLogs"
      Effect = "Allow"
      Action = [
        "logs:CreateLogStream",
        "logs:PutLogEvents",
        "logs:DescribeLogStreams",
      ]
      Resource = "${aws_cloudwatch_log_group.app.arn}:*"
    }]
  })
}

resource "aws_iam_role" "instance" {
  name               = "${var.app_name}-instance"
  assume_role_policy = local.instance_assume
}

resource "aws_iam_role_policy" "bedrock" {
  name   = "${var.app_name}-bedrock"
  role   = aws_iam_role.instance.id
  policy = local.bedrock_policy
}

resource "aws_iam_role_policy" "secrets" {
  name   = "${var.app_name}-secrets"
  role   = aws_iam_role.instance.id
  policy = local.secrets_policy
}

resource "aws_iam_role_policy" "logs" {
  name   = "${var.app_name}-logs"
  role   = aws_iam_role.instance.id
  policy = local.logs_policy
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "app" {
  name = "${var.app_name}-instance"
  role = aws_iam_role.instance.name
}
