output "public_ip" {
  description = "The server's address. Point an A record for var.domain at it (unless dns_zone did)."
  value       = digitalocean_reserved_ip.this.ip_address
}

output "url" {
  description = "The address people open, once DNS points at public_ip."
  value       = module.bootstrap.url
}

output "ssh" {
  description = "Sign in to the server."
  value       = "ssh root@${digitalocean_reserved_ip.this.ip_address}"
}

output "setup_link_command" {
  description = "Prints the one-time setup link from the server's log. Open the link to create the owner account."
  value       = "ssh root@${digitalocean_reserved_ip.this.ip_address} ${module.bootstrap.setup_link_command}"
}
