variable "domain" {
  description = "The public host name people open, such as docs.example.com."
  type        = string
}

variable "name" {
  description = "The name given to the resources this configuration creates."
  type        = string
  default     = "draftmesh"
}

variable "image" {
  description = "The DraftMesh container image to run. Pin a version tag for a server you keep."
  type        = string
  default     = "ghcr.io/gordolabs/draftmesh_oss:latest"
}

variable "build_from_git" {
  description = "Build the image on the server instead of pulling it: an https git URL with an optional #ref. Empty pulls var.image."
  type        = string
  default     = ""
}

variable "build_target" {
  description = "With build_from_git: the Dockerfile stage to build. Empty builds the DraftMesh server; \"deployer\" builds the Deployer as a server."
  type        = string
  default     = ""
}

variable "product" {
  description = "Another product to install instead of DraftMesh, from the repository in build_from_git. The Deployer fills this in from the product's deployer.json (docs/deployer-products.md)."
  type = object({
    id      = string
    compose = string
    service = string
    port    = number
    prepare = string
    secrets = list(string)
  })
  default = null
}

variable "git_token" {
  description = "With build_from_git: an access token that may read a private repository. It is stored on the server, readable by root only."
  type        = string
  default     = ""
  sensitive   = true
}

variable "extra_env" {
  description = "Extra DRAFTMESH_* settings for the server, as documented in docs/configuration.md (for example the oidc sign-in settings)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "project" {
  description = "The Google Cloud project id. The Compute Engine API must be enabled in it."
  type        = string
}

variable "region" {
  description = "The region for the static address."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "The zone for the VM and its data disk; it must be in var.region."
  type        = string
  default     = "us-central1-a"
}

variable "machine_type" {
  description = "The VM's machine type. Building the image on the server (build_from_git) wants 4 GB of memory or more."
  type        = string
  default     = "e2-small"
}

variable "data_disk_gb" {
  description = "The size of the data disk, in GB. It holds the documents, the meta database and the certificates, and outlives the VM."
  type        = number
  default     = 20
}

variable "network" {
  description = "The VPC network the VM joins."
  type        = string
  default     = "default"
}

variable "ssh_public_key" {
  description = "An SSH public key (the contents of a .pub file) allowed to sign in as the `draftmesh` user, who can run sudo; it turns OS Login off for this VM. Empty leaves sign-in to `gcloud compute ssh`."
  type        = string
  default     = ""
}

variable "ssh_allowed_cidrs" {
  description = "The address ranges allowed to reach SSH. The default is Google's Identity-Aware Proxy range, which is what `gcloud compute ssh --tunnel-through-iap` comes from. An empty list closes SSH."
  type        = list(string)
  default     = ["35.235.240.0/20"]
}

variable "web_allowed_cidrs" {
  description = "The address ranges allowed to reach the site on ports 80 and 443. The default is everyone. Behind a proxy such as Cloudflare's, its ranges close the direct way in; Caddy also needs them to get its certificate. HTTP/3 is open only while everyone may connect. Any other value also refuses the rest, whatever the network's own rules allow."
  type        = list(string)
  default     = ["0.0.0.0/0"]

  validation {
    condition     = length(var.web_allowed_cidrs) > 0 && alltrue([for c in var.web_allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "web_allowed_cidrs must name at least one address range, such as [\"203.0.113.0/24\"]."
  }
}

variable "close_other_ssh" {
  description = "Refuse SSH to this VM from everywhere but var.ssh_allowed_cidrs, also when another rule of the network allows it, as the default-allow-ssh rule of Google's `default` network does. False leaves the network's own rules in force."
  type        = bool
  default     = false
}

variable "dns_managed_zone" {
  description = "The name of a Cloud DNS managed zone to create the DNS record for var.domain in. Empty leaves DNS to you."
  type        = string
  default     = ""
}
