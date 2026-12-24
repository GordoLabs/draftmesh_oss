# A Woodpecker CI server on a Linux machine you already have: Terraform signs in over SSH, installs
# Docker when it is missing and starts ../docker-compose.yml. It creates nothing outside that machine.
#
# The machine needs a public address with ports 80 and 443 open, systemd, an x86-64 processor and a
# DNS record for var.domain pointing at it. It may not be the one DraftMesh runs on: whoever controls
# a pipeline controls it.

locals {
  install_dir = "/opt/draftmesh-ci"
  forge       = "WOODPECKER_${upper(var.forge)}"

  # Every value is validated in variables.tf to hold no quote. The agent's secret is made on the
  # machine (setup.sh), so it is not in the Terraform state.
  settings = join("\n", concat(
    [
      "CI_DOMAIN='${var.domain}'",
      "WOODPECKER_ADMIN='${join(",", var.admins)}'",
      "WOODPECKER_MAX_WORKFLOWS='${var.max_workflows}'",
      "WOODPECKER_DEFAULT_APPROVAL_MODE='${var.approval_mode}'",
      "${local.forge}='true'",
      "${local.forge}_CLIENT='${var.oauth_client_id}'",
      "${local.forge}_SECRET='${var.oauth_client_secret}'",
    ],
    var.forge_url == "" ? [] : ["${local.forge}_URL='${var.forge_url}'"],
    [""],
  ))

  files = [
    { name = "docker-compose.yml", mode = "0644", content = file("${path.module}/../docker-compose.yml") },
    { name = "setup.sh", mode = "0700", content = file("${path.module}/setup.sh") },
    { name = "settings.env", mode = "0600", content = local.settings },
  ]

  script = join("\n", concat(
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "umask 077",
      "install -d -m 0755 ${local.install_dir}",
    ],
    # Two commands for each file: after a `&&`, set -e would not stop at a disk that is full.
    flatten([
      for f in local.files : [
        "echo '${base64encode(f.content)}' | base64 -d > ${local.install_dir}/${f.name}",
        "chmod ${f.mode} ${local.install_dir}/${f.name}",
      ]
    ]),
    ["exec bash ${local.install_dir}/setup.sh", ""],
  ))
}

resource "terraform_data" "ci" {
  # A changed setting changes the script, which runs it again on the same machine. Woodpecker keeps its
  # repositories, secrets and history: they are in a Docker volume.
  triggers_replace = [sha256(local.script), var.host]

  lifecycle {
    precondition {
      condition     = var.forge_url != "" || contains(["github", "gitlab"], var.forge)
      error_message = "Set forge_url to the address of your ${var.forge} server."
    }
  }

  connection {
    type        = "ssh"
    host        = var.host
    port        = var.ssh_port
    user        = var.ssh_user
    private_key = var.ssh_private_key_path == "" ? null : file(pathexpand(var.ssh_private_key_path))
    agent       = var.ssh_private_key_path == ""
  }

  # The script carries the OAuth secret, so it goes into a folder only this user can read.
  provisioner "remote-exec" {
    inline = ["install -d -m 700 \"$HOME/.draftmesh-ci-deploy\""]
  }

  provisioner "file" {
    content     = local.script
    destination = ".draftmesh-ci-deploy/install.sh"
  }

  provisioner "remote-exec" {
    inline = [
      "cd \"$HOME/.draftmesh-ci-deploy\" && if [ \"$(id -u)\" = 0 ]; then bash install.sh; else sudo bash install.sh; fi; status=$?; rm -rf \"$HOME/.draftmesh-ci-deploy\"; exit $status",
    ]
  }
}
