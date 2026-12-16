resource "aws_iam_role" "scheduler" {
  count = var.auto_stop == "" ? 0 : 1
  name  = "${var.app_name}-auto-stop"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "scheduler_stop" {
  count = var.auto_stop == "" ? 0 : 1
  name  = "${var.app_name}-auto-stop"
  role  = aws_iam_role.scheduler[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ec2:StopInstances"]
      Resource = aws_instance.app.arn
    }]
  })
}

resource "aws_scheduler_schedule" "stop" {
  count                        = var.auto_stop == "" ? 0 : 1
  name                         = "${var.app_name}-auto-stop"
  schedule_expression          = var.auto_stop
  schedule_expression_timezone = "UTC"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:ec2:stopInstances"
    role_arn = aws_iam_role.scheduler[0].arn
    input = jsonencode({
      InstanceIds = [aws_instance.app.id]
    })
  }

  depends_on = [aws_iam_role_policy.scheduler_stop]
}
