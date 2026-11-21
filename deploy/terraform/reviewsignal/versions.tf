# Reference module for the AWS resources ReviewSignal needs (ADR 0008).
# Owned and applied by the platform team: it has no backend and no provider
# configuration, so it plugs into the existing Terraform layout. Instantiate
# it once per environment.
terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}
data "aws_partition" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.name
  partition  = data.aws_partition.current.partition
  name       = "reviewsignal-${var.environment}"
  tags = merge(var.tags, {
    app         = "reviewsignal"
    environment = var.environment
  })
}
