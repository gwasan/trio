# OpenTofu module. There is no Terraform Cloud block and no remote backend
# in this file. State stays in deploy/aws/terraform.tfstate unless the owner
# copies backend.s3.tf.example to backend.s3.tf.
terraform {
  required_version = "1.13.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.1"
    }
  }
}
