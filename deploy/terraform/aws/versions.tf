terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

# Credentials come from the AWS provider's usual sources (AWS_PROFILE, AWS_ACCESS_KEY_ID, SSO, ...).
provider "aws" {
  region = var.region

  default_tags {
    tags = { Application = var.name }
  }
}
