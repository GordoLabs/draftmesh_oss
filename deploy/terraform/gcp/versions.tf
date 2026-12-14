terraform {
  required_version = ">= 1.5"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 5.0"
    }
  }
}

# Credentials come from the Google provider's usual sources (`gcloud auth application-default login`,
# GOOGLE_APPLICATION_CREDENTIALS, ...).
provider "google" {
  project = var.project
  region  = var.region
  zone    = var.zone
}
