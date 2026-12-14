output "url" {
  description = "The address people open, once DNS points at the server."
  value       = module.bootstrap.url
}

output "setup_link_command" {
  description = "Prints the one-time setup link from the server's log. Open the link to create the owner account."
  value       = "ssh -p ${var.ssh_port} ${var.ssh_user}@${var.host} ${module.bootstrap.setup_link_command}"
}
