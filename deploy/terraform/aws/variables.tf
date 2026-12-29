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

variable "region" {
  description = "The AWS region."
  type        = string
  default     = "us-east-1"
}

variable "instance_type" {
  description = "The EC2 instance type. It must be a Nitro x86-64 type (t3, m6i, c7i, ...): the data disk is found by its NVMe id. Building the image on the server (build_from_git) wants 4 GB of memory or more."
  type        = string
  default     = "t3.small"
}

variable "data_disk_gb" {
  description = "The size of the data disk, in GB. It holds the documents, the meta database and the certificates, and outlives the instance."
  type        = number
  default     = 20
}

variable "ssh_public_key" {
  description = "The SSH public key allowed to sign in as the `ubuntu` user (the contents of a .pub file). You need SSH once, to read the setup link."
  type        = string
}

variable "ssh_allowed_cidrs" {
  description = "The address ranges allowed to reach SSH, such as [\"203.0.113.7/32\"]. An empty list closes SSH."
  type        = list(string)
}

variable "web_allowed_cidrs" {
  description = "The address ranges allowed to reach the site on ports 80 and 443. The default is everyone. Behind a proxy such as Cloudflare's, its ranges close the direct way in; Caddy also needs them to get its certificate. HTTP/3 is open only while everyone may connect."
  type        = list(string)
  default     = ["0.0.0.0/0"]

  validation {
    condition     = length(var.web_allowed_cidrs) > 0 && alltrue([for c in var.web_allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "web_allowed_cidrs must name at least one address range, such as [\"203.0.113.0/24\"]."
  }
}

variable "route53_zone_id" {
  description = "The id of a Route 53 hosted zone to create the DNS record for var.domain in. Empty leaves DNS to you."
  type        = string
  default     = ""
}
