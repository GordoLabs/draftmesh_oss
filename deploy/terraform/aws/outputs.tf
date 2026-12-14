output "public_ip" {
  description = "The server's address. Point an A record for var.domain at it (unless route53_zone_id did)."
  value       = aws_eip.this.public_ip
}

output "url" {
  description = "The address people open, once DNS points at public_ip."
  value       = module.bootstrap.url
}

output "ssh" {
  description = "Sign in to the server."
  value       = "ssh ubuntu@${aws_eip.this.public_ip}"
}

output "setup_link_command" {
  description = "Prints the one-time setup link from the server's log. Open the link to create the owner account."
  value       = "ssh ubuntu@${aws_eip.this.public_ip} ${module.bootstrap.setup_link_command}"
}
