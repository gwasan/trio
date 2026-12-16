resource "aws_sns_topic" "budget" {
  count    = var.budget_enabled ? 1 : 0
  provider = aws.use1
  name     = "${var.app_name}-budget"
}

resource "aws_sns_topic_policy" "budget" {
  count    = var.budget_enabled ? 1 : 0
  provider = aws.use1
  arn      = aws_sns_topic.budget[0].arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowBudgets"
      Effect    = "Allow"
      Principal = { Service = "budgets.amazonaws.com" }
      Action    = "SNS:Publish"
      Resource  = aws_sns_topic.budget[0].arn
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
        }
      }
    }]
  })
}

resource "aws_budgets_budget" "monthly" {
  count        = var.budget_enabled ? 1 : 0
  provider     = aws.use1
  name         = "${var.app_name}-monthly"
  budget_type  = "COST"
  limit_amount = format("%.0f", var.budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator       = "GREATER_THAN"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    notification_type         = "ACTUAL"
    subscriber_sns_topic_arns = [aws_sns_topic.budget[0].arn]
  }

  depends_on = [aws_sns_topic_policy.budget]
}
