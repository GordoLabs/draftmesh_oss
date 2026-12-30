# Renders one shell script that installs and starts the DraftMesh team server (DraftMesh behind
# Caddy, from files/docker-compose.yml). The same script serves as cloud-init user data on a cloud
# VM and as the script the `server` configuration runs over SSH. It creates no resources.

terraform {
  required_version = ">= 1.5"
}

locals {
  install_dir = "/opt/draftmesh"

  # Read by docker compose (interpolation) and sourced by bootstrap.sh. Every value is validated in
  # variables.tf to hold no quote, so single quotes are enough for both readers.
  dotenv = join("\n", [
    "DRAFTMESH_DOMAIN='${var.domain}'",
    "DRAFTMESH_IMAGE='${var.image}'",
    "DRAFTMESH_DATA_DIR='${var.data_dir}'",
    "DM_DATA_DEVICE='${var.data_device}'",
    "DM_BUILD_FROM_GIT='${var.build_from_git}'",
    "DM_BUILD_TARGET='${var.build_target}'",
    "",
  ])

  # The DraftMesh container's env_file. Single quotes keep compose from interpolating a `$`.
  extra_env = join("", [for k in sort(keys(var.extra_env)) : "${k}='${var.extra_env[k]}'\n"])

  files = [
    { name = "docker-compose.yml", mode = "0644", content = file("${path.module}/files/docker-compose.yml") },
    { name = "Caddyfile", mode = "0644", content = file("${path.module}/files/Caddyfile") },
    { name = "bootstrap.sh", mode = "0700", content = file("${path.module}/files/bootstrap.sh") },
    { name = ".env", mode = "0600", content = local.dotenv },
    { name = "draftmesh.env", mode = "0600", content = local.extra_env },
    # Beside .env and not in it, so that no container gets it.
    { name = "git-token", mode = "0600", content = var.git_token },
  ]

  script = join("\n", concat(
    [
      "#!/usr/bin/env bash",
      "# Written by the DraftMesh Terraform bootstrap module: unpacks ${local.install_dir} and runs bootstrap.sh.",
      "set -euo pipefail",
      "umask 077",
      "install -d -m 0755 ${local.install_dir}",
    ],
    [
      for f in local.files :
      "echo '${base64encode(f.content)}' | base64 -d > ${local.install_dir}/${f.name} && chmod ${f.mode} ${local.install_dir}/${f.name}"
    ],
    [
      "exec bash ${local.install_dir}/bootstrap.sh",
      "",
    ],
  ))
}
