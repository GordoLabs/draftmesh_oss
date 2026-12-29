# DraftMesh on a Linux server you already have (any provider, or your own hardware): Terraform
# signs in over SSH and runs the bootstrap script, which installs Docker when it is missing and
# starts DraftMesh behind Caddy. It creates nothing outside that server.
#
# The server needs a public address with ports 80 and 443 open, systemd, and a DNS record for
# var.domain pointing at it.

module "bootstrap" {
  source = "../modules/bootstrap"

  domain         = var.domain
  image          = var.image
  build_from_git = var.build_from_git
  build_target   = var.build_target
  product        = var.product
  git_token      = var.git_token
  extra_env      = var.extra_env
  data_dir       = var.data_dir
  data_device    = var.data_device
}

resource "terraform_data" "deploy" {
  # A changed image or setting changes the script, which runs it again on the same server.
  triggers_replace = [sha256(module.bootstrap.script), var.host]

  connection {
    type        = "ssh"
    host        = var.host
    port        = var.ssh_port
    user        = var.ssh_user
    private_key = var.ssh_private_key_path == "" ? null : file(pathexpand(var.ssh_private_key_path))
    agent       = var.ssh_private_key_path == ""
  }

  # The script carries var.extra_env, so it goes into a folder only this user can read.
  provisioner "remote-exec" {
    inline = ["install -d -m 700 \"$HOME/.draftmesh-deploy\""]
  }

  provisioner "file" {
    content     = module.bootstrap.script
    destination = ".draftmesh-deploy/install.sh"
  }

  provisioner "remote-exec" {
    inline = [
      "cd \"$HOME/.draftmesh-deploy\" && if [ \"$(id -u)\" = 0 ]; then bash install.sh; else sudo bash install.sh; fi; status=$?; rm -rf \"$HOME/.draftmesh-deploy\"; exit $status",
    ]
  }
}
