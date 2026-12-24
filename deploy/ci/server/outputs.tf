output "url" {
  description = "The CI server, once DNS points at the machine."
  value       = "https://${var.domain}"
}

output "oauth_callback_url" {
  description = "The callback the OAuth application on your code host must have."
  value       = "https://${var.domain}/authorize"
}
