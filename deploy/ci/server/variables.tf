variable "domain" {
  description = "The CI server's public host name, such as ci.example.com."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a lower-case DNS name such as ci.example.com, with no scheme, port or path."
  }
}

variable "forge" {
  description = "Your code host: github, gitlab, forgejo or gitea."
  type        = string

  validation {
    condition     = contains(["github", "gitlab", "forgejo", "gitea"], var.forge)
    error_message = "forge must be github, gitlab, forgejo or gitea."
  }
}

variable "forge_url" {
  description = "The code host's address, such as https://git.example.com. Empty means github.com or gitlab.com; forgejo and gitea need it."
  type        = string
  default     = ""

  validation {
    condition     = var.forge_url == "" || can(regex("^https?://[A-Za-z0-9._~/:-]+$", var.forge_url))
    error_message = "forge_url must be empty or a web address such as https://git.example.com."
  }
}

variable "oauth_client_id" {
  description = "The id of the OAuth application you registered on the code host, with the callback https://<domain>/authorize."
  type        = string

  validation {
    condition     = can(regex("^[^'\\s]+$", var.oauth_client_id))
    error_message = "oauth_client_id may not be empty or contain a space or a single quote."
  }
}

variable "oauth_client_secret" {
  description = "The secret of that OAuth application."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[^'\\s]+$", var.oauth_client_secret))
    error_message = "oauth_client_secret may not be empty or contain a space or a single quote."
  }
}

variable "admins" {
  description = "The user names, on the code host, of the people who run the CI server. Nobody else can sign in until one of them adds them. The list only grants: to remove somebody, take the name off it and delete the user in Woodpecker."
  type        = list(string)

  validation {
    condition     = length(var.admins) > 0 && alltrue([for a in var.admins : can(regex("^[A-Za-z0-9][A-Za-z0-9._-]*$", a))])
    error_message = "admins must name at least one user of the code host."
  }
}

variable "max_workflows" {
  description = "Pipelines at once. Allow about 4 GB of memory for each."
  type        = number
  default     = 2

  validation {
    condition     = var.max_workflows >= 1 && floor(var.max_workflows) == var.max_workflows
    error_message = "max_workflows must be a whole number, 1 or more."
  }
}

variable "approval_mode" {
  description = "Which pull requests wait for a maintainer's approval in repositories added from now on: forks, or pull_requests for every one."
  type        = string
  default     = "forks"

  validation {
    condition     = contains(["forks", "pull_requests"], var.approval_mode)
    error_message = "approval_mode must be forks or pull_requests."
  }
}

variable "host" {
  description = "The machine's address or host name, for SSH. Never a machine that runs DraftMesh."
  type        = string
}

variable "ssh_user" {
  description = "The user to sign in as: root, or a user who can run sudo without a password."
  type        = string
  default     = "root"
}

variable "ssh_port" {
  description = "The machine's SSH port."
  type        = number
  default     = 22
}

variable "ssh_private_key_path" {
  description = "The private key file to sign in with. Empty uses your SSH agent."
  type        = string
  default     = ""
}
