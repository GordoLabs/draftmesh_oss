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

variable "route53_zone_id" {
  description = "The id of a Route 53 hosted zone to create the DNS record for var.domain in. Empty leaves DNS to you."
  type        = string
  default     = ""
}
