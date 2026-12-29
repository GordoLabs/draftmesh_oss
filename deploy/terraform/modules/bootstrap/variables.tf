variable "domain" {
  description = "The public host name people open, such as docs.example.com. Its DNS record must point at the server before Caddy can get a certificate."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a lower-case DNS name such as docs.example.com, with no scheme, port or path."
  }
}

variable "image" {
  description = "The DraftMesh container image to run."
  type        = string
  default     = "ghcr.io/gordolabs/draftmesh_oss:latest"

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._/:@-]*$", var.image))
    error_message = "image must be a container image reference such as ghcr.io/gordolabs/draftmesh_oss:1.2.3."
  }
}

variable "build_from_git" {
  description = "Build the image on the server instead of pulling it: an https git URL, with an optional #ref (https://github.com/GordoLabs/draftmesh_oss.git#main). The result is tagged as var.image. Empty pulls var.image."
  type        = string
  default     = ""

  validation {
    condition     = var.build_from_git == "" || can(regex("^https://[A-Za-z0-9._~/:#-]+$", var.build_from_git))
    error_message = "build_from_git must be empty or an https git URL, optionally ending in #<ref>."
  }
}

variable "build_target" {
  description = "The Dockerfile stage to build from var.build_from_git. Empty builds the last one, the DraftMesh server."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^[a-z0-9_-]*$", var.build_target))
    error_message = "build_target must be the name of a Dockerfile stage."
  }
}

variable "git_token" {
  description = "An access token that may read a private var.build_from_git, sent as GitHub expects it and only to that host. Empty for a public repository."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = can(regex("^[!-~]*$", var.git_token))
    error_message = "git_token may not contain spaces or line breaks."
  }
}

variable "data_device" {
  description = "The block device of a dedicated data disk, mounted at var.data_dir (and formatted as ext4 when it is empty). Empty keeps the data in var.data_dir on the machine's own disk."
  type        = string
  default     = ""

  validation {
    condition     = var.data_device == "" || can(regex("^/dev/[A-Za-z0-9._/-]+$", var.data_device))
    error_message = "data_device must be empty or a path under /dev."
  }
}

variable "data_dir" {
  description = "The folder on the server that holds the documents, the meta database and Caddy's certificates."
  type        = string
  default     = "/var/lib/draftmesh"

  validation {
    condition     = can(regex("^/[A-Za-z0-9._/-]+$", var.data_dir))
    error_message = "data_dir must be an absolute path of letters, digits, dots, dashes, underscores and slashes."
  }
}

variable "extra_env" {
  description = "Extra DRAFTMESH_* settings (and credentials a store needs, such as AWS_ACCESS_KEY_ID) for the DraftMesh container, as documented in docs/configuration.md."
  type        = map(string)
  default     = {}
  sensitive   = true

  validation {
    condition     = alltrue([for k in keys(var.extra_env) : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", k))])
    error_message = "extra_env names must be environment variable names."
  }
  validation {
    condition = length(setintersection(keys(var.extra_env), [
      "DRAFTMESH_BIND", "DRAFTMESH_PORT", "DRAFTMESH_PUBLIC_ORIGIN", "DRAFTMESH_TRUSTED_PROXY",
    ])) == 0
    error_message = "extra_env may not set DRAFTMESH_BIND, DRAFTMESH_PORT, DRAFTMESH_PUBLIC_ORIGIN or DRAFTMESH_TRUSTED_PROXY: the deployment sets them."
  }
  validation {
    condition     = alltrue([for v in values(var.extra_env) : !can(regex("['\\r\\n]", v))])
    error_message = "extra_env values may not contain a single quote or a line break."
  }
}

variable "product" {
  description = "Another product to install instead of DraftMesh, from var.build_from_git: its id, the compose file in that repository, the service and port Caddy passes requests to, a script to run before building (may be empty) and the secrets to generate on the server. docs/deployer-products.md describes the format the Deployer reads it from."
  type = object({
    id      = string
    compose = string
    service = string
    port    = number
    prepare = string
    secrets = list(string)
  })
  default = null

  validation {
    condition     = var.product == null ? true : can(regex("^[a-z][a-z0-9-]{0,29}$", var.product.id)) && can(regex("^[a-z0-9][a-z0-9_-]*$", var.product.service)) && var.product.service != "caddy"
    error_message = "product.id and product.service must be small letters, digits and dashes, and the service may not be caddy."
  }
  validation {
    condition     = var.product == null ? true : alltrue([for f in [var.product.compose, var.product.prepare] : can(regex("^([A-Za-z0-9_.][A-Za-z0-9_./-]*)?$", f)) && !strcontains(f, "..")]) && var.product.compose != ""
    error_message = "product.compose and product.prepare must be files inside the repository."
  }
  validation {
    condition     = var.product == null ? true : alltrue([for s in var.product.secrets : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", s))])
    error_message = "product.secrets must be environment variable names."
  }
}
