output "script" {
  description = "The bootstrap script: cloud-init user data for a VM, or a script to run as root over SSH. It carries var.extra_env, so it is sensitive."
  value       = local.script
  sensitive   = true
}

output "install_dir" {
  description = "Where the compose project lives on the server."
  value       = local.install_dir
}

output "url" {
  description = "The address people open."
  value       = "https://${var.domain}"
}

output "setup_link_command" {
  description = "Run on the server to read the one-time setup link DraftMesh prints on its first start. For another product: what its service printed."
  value       = "sudo docker compose --project-directory ${local.install_dir} logs ${var.product == null ? "draftmesh" : var.product.service}"
}
