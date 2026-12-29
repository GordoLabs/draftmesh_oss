variable "domain" {
  description = "The public host name people open, such as docs.example.com."
  type        = string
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

variable "host" {
  description = "The server's address or host name, for SSH."
  type        = string
}

variable "ssh_user" {
  description = "The user to sign in as: root, or a user who can run sudo without a password."
  type        = string
  default     = "root"
}

variable "ssh_port" {
  description = "The server's SSH port."
  type        = number
  default     = 22
}

variable "ssh_private_key_path" {
  description = "The private key file to sign in with. Empty uses your SSH agent."
  type        = string
  default     = ""
}

variable "data_dir" {
  description = "The folder on the server that holds the documents, the meta database and the certificates. Back this folder up."
  type        = string
  default     = "/var/lib/draftmesh"
}

variable "data_device" {
  description = "A dedicated, empty or previously used data disk to mount at var.data_dir, such as /dev/sdb. An empty disk is formatted. Leave empty to keep the data on the server's own disk."
  type        = string
  default     = ""
}
