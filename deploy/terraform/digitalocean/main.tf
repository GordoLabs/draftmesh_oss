# DraftMesh on DigitalOcean: one Droplet, a separate block-storage volume for the data and a
# reserved IP. Changing the image or a setting replaces the Droplet; the volume and the address stay.

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")
}

resource "digitalocean_reserved_ip" "this" {
  region = var.region
}

resource "digitalocean_volume" "data" {
  name        = "${var.name}-data"
  region      = var.region
  size        = var.data_disk_gb
  description = var.product == null ? "DraftMesh documents, meta database and certificates" : "${local.what} data and certificates"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  domain         = var.domain
  image          = var.image
  build_from_git = var.build_from_git
  build_target   = var.build_target
  product        = var.product
  git_token      = var.git_token
  extra_env      = var.extra_env
  data_device    = "/dev/disk/by-id/scsi-0DO_Volume_${digitalocean_volume.data.name}"
}

resource "digitalocean_droplet" "this" {
  name       = var.name
  region     = var.region
  size       = var.size
  image      = "ubuntu-24-04-x64"
  ssh_keys   = var.ssh_key_fingerprints
  volume_ids = [digitalocean_volume.data.id]
  # cloud-init runs user data once per Droplet, so a changed script means a new Droplet.
  user_data = module.bootstrap.script

  # Growing the system disk cannot be undone, and would rule out every size with a smaller one. The
  # documents are on the volume.
  resize_disk = false
}

resource "digitalocean_reserved_ip_assignment" "this" {
  ip_address = digitalocean_reserved_ip.this.ip_address
  droplet_id = digitalocean_droplet.this.id
}

resource "digitalocean_firewall" "this" {
  name        = var.name
  droplet_ids = [digitalocean_droplet.this.id]

  # HTTP (redirect and certificate challenge), HTTPS and HTTP/3 from var.web_allowed_cidrs.
  inbound_rule {
    protocol         = "tcp"
    port_range       = "80"
    source_addresses = var.web_allowed_cidrs
  }
  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = var.web_allowed_cidrs
  }
  dynamic "inbound_rule" {
    for_each = local.web_open ? [1] : []
    content {
      protocol         = "udp"
      port_range       = "443"
      source_addresses = var.web_allowed_cidrs
    }
  }
  dynamic "inbound_rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      protocol         = "tcp"
      port_range       = "22"
      source_addresses = var.ssh_allowed_cidrs
    }
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "1-65535"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

# --- DNS (optional) --------------------------------------------------------

resource "digitalocean_record" "this" {
  count = var.dns_zone == "" ? 0 : 1

  domain = var.dns_zone
  type   = "A"
  name   = var.domain == var.dns_zone ? "@" : trimsuffix(var.domain, ".${var.dns_zone}")
  value  = digitalocean_reserved_ip.this.ip_address
  ttl    = 300
}
