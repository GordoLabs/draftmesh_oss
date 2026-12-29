# Renders one shell script that installs and starts the DraftMesh team server (DraftMesh behind
# Caddy, from files/docker-compose.yml). The same script serves as cloud-init user data on a cloud
# VM and as the script the `server` configuration runs over SSH. It creates no resources.
#
# With var.product, it installs that product from its repository instead: see files/install-product.sh.

terraform {
  required_version = ">= 1.5"
}

locals {
  product     = var.product
  install_dir = local.product == null ? "/opt/draftmesh" : "/opt/deployer/${local.product.id}"
  # A folder that was chosen stays; the default is DraftMesh's.
  data_dir = local.product == null || var.data_dir != "/var/lib/draftmesh" ? var.data_dir : "/var/lib/deployer/${local.product.id}"

  # Read by docker compose (interpolation) and sourced by bootstrap.sh. Every value is validated in
  # variables.tf to hold no quote, so single quotes are enough for both readers.
  dotenv = join("\n", [
    "DRAFTMESH_DOMAIN='${var.domain}'",
    "DRAFTMESH_IMAGE='${var.image}'",
    "DRAFTMESH_DATA_DIR='${local.data_dir}'",
    "DM_DATA_DEVICE='${var.data_device}'",
    "DM_BUILD_FROM_GIT='${var.build_from_git}'",
    "DM_BUILD_TARGET='${var.build_target}'",
    "",
  ])

  # The DraftMesh container's env_file. Single quotes keep compose from interpolating a `$`.
  extra_env = join("", [for k in sort(keys(var.extra_env)) : "${k}='${var.extra_env[k]}'\n"])

  draftmesh_files = [
    { name = "docker-compose.yml", mode = "0644", content = file("${path.module}/files/docker-compose.yml") },
    { name = "Caddyfile", mode = "0644", content = file("${path.module}/files/Caddyfile") },
    { name = "bootstrap.sh", mode = "0700", content = file("${path.module}/files/bootstrap.sh") },
    { name = ".env", mode = "0600", content = local.dotenv },
    { name = "draftmesh.env", mode = "0600", content = local.extra_env },
    # Beside .env and not in it, so that no container gets it.
    { name = "git-token", mode = "0600", content = var.git_token },
  ]

  # Everything below is for another product. The conditionals keep each part valid while there is none.
  product_dotenv = local.product == null ? "" : join("\n", [
    "DRAFTMESH_DATA_DIR='${local.data_dir}'",
    "DM_DATA_DEVICE='${var.data_device}'",
    "DM_BUILD_FROM_GIT='${var.build_from_git}'",
    "DEPLOYER_DOMAIN='${var.domain}'",
    "DEPLOYER_DATA_DIR='${local.data_dir}'",
    "DEPLOYER_PREPARE='${local.product.prepare}'",
    "DEPLOYER_SECRETS='${join(" ", local.product.secrets)}'",
    "",
  ])

  product_caddyfile = local.product == null ? "" : replace(file("${path.module}/files/Caddyfile"), "reverse_proxy draftmesh:4400", "reverse_proxy ${local.product.service}:${local.product.port}")

  # The product's own services come from its repository. Caddy is the one DraftMesh has.
  product_compose = local.product == null ? "" : yamlencode({
    name = local.product.id
    include = [{
      path     = "./source/${local.product.compose}"
      env_file = ["./.env", "./product.env", "${local.data_dir}/secrets.env"]
    }]
    services = {
      caddy = {
        image       = yamldecode(file("${path.module}/files/docker-compose.yml")).services.caddy.image
        restart     = "unless-stopped"
        depends_on  = [local.product.service]
        ports       = ["80:80", "443:443", "443:443/udp"]
        environment = { DRAFTMESH_DOMAIN = var.domain }
        # Another service or port in a new version makes Caddy start again with it.
        labels = { "deployer.caddyfile" = sha256(local.product_caddyfile) }
        volumes = [
          "./Caddyfile:/etc/caddy/Caddyfile:ro",
          "${local.data_dir}/caddy/data:/data",
          "${local.data_dir}/caddy/config:/config",
        ]
      }
    }
  })

  # The data disk and Docker are set up by the same lines as DraftMesh's.
  product_bootstrap = join("\n", [
    split("\n# 3. ", file("${path.module}/files/bootstrap.sh"))[0],
    file("${path.module}/files/install-product.sh"),
  ])

  product_files = local.product == null ? [] : [
    { name = "docker-compose.yml", mode = "0644", content = local.product_compose },
    { name = "Caddyfile", mode = "0644", content = local.product_caddyfile },
    { name = "bootstrap.sh", mode = "0700", content = local.product_bootstrap },
    { name = ".env", mode = "0600", content = local.product_dotenv },
    { name = "product.env", mode = "0600", content = local.extra_env },
    { name = "git-token", mode = "0600", content = var.git_token },
  ]

  files = local.product == null ? local.draftmesh_files : local.product_files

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
