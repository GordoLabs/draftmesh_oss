output "public_ip" {
  description = "The server's address. Point an A record for var.domain at it (unless dns_managed_zone did)."
  value       = google_compute_address.this.address
}

output "url" {
  description = "The address people open, once DNS points at public_ip."
  value       = module.bootstrap.url
}

output "ssh" {
  description = "Sign in to the server."
  value       = "gcloud compute ssh ${google_compute_instance.this.name} --project ${var.project} --zone ${var.zone} --tunnel-through-iap"
}

output "setup_link_command" {
  description = "Prints the one-time setup link from the server's log. Open the link to create the owner account."
  value       = "gcloud compute ssh ${google_compute_instance.this.name} --project ${var.project} --zone ${var.zone} --tunnel-through-iap --command '${module.bootstrap.setup_link_command}'"
}
