provider "aws" {
  region = var.region

  default_tags {
    tags = {
      App       = var.app_name
      ManagedBy = "trio"
    }
  }
}

# Budgets and their SNS topic are created in us-east-1. The API lives there.
provider "aws" {
  alias  = "use1"
  region = "us-east-1"

  default_tags {
    tags = {
      App       = var.app_name
      ManagedBy = "trio"
    }
  }
}
