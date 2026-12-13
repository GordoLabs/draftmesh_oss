terraform {
  required_version = ">= 1.5"

  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = ">= 2.30"
    }
  }
}

# The API token comes from the DIGITALOCEAN_TOKEN environment variable.
provider "digitalocean" {}
