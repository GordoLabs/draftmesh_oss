# DraftMesh on Google Cloud: one Compute Engine VM, a separate persistent data disk and a static
# address. Changing the image or a setting replaces the VM; the data disk and the address stay.

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")
}

resource "google_compute_address" "this" {
  name = var.name
}

resource "google_compute_disk" "data" {
  name = "${var.name}-data"
  type = "pd-balanced"
  size = var.data_disk_gb
}

resource "google_compute_firewall" "web" {
  name          = "${var.name}-web"
  network       = var.network
  description   = "${local.what}: HTTP (redirect and certificate challenge), HTTPS and HTTP/3 from anywhere"
  source_ranges = var.web_allowed_cidrs
  target_tags   = [var.name]
  # Always before the rule that refuses everyone else, which wins a tie: the two change in no fixed order.
  priority = 900

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  dynamic "allow" {
    for_each = local.web_open ? [1] : []
    content {
      protocol = "udp"
      ports    = ["443"]
    }
  }
}

# Another rule of the network may open the web ports of every VM.
resource "google_compute_firewall" "deny_web" {
  count = local.web_open ? 0 : 1

  name          = "${var.name}-deny-web"
  network       = var.network
  description   = "${local.what}: the site only from the allowed ranges, whatever the network's other rules allow"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [var.name]
  priority      = 1000

  deny {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  deny {
    protocol = "udp"
    ports    = ["443"]
  }
}

resource "google_compute_firewall" "ssh" {
  count = length(var.ssh_allowed_cidrs) > 0 ? 1 : 0

  name          = "${var.name}-ssh"
  network       = var.network
  description   = "${local.what}: SSH from the allowed ranges"
  source_ranges = var.ssh_allowed_cidrs
  target_tags   = [var.name]
  # The lower number wins, and a deny wins a tie. 1000 is the provider's default.
  priority = var.close_other_ssh ? 900 : 1000

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# Google's "default" network comes with a rule that opens port 22 of every VM to everyone.
resource "google_compute_firewall" "deny_ssh" {
  count = var.close_other_ssh ? 1 : 0

  name          = "${var.name}-deny-ssh"
  network       = var.network
  description   = "${local.what}: no SSH from anywhere else, whatever the network's other rules allow"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [var.name]
  priority      = 1000

  deny {
    protocol = "tcp"
    ports    = ["22"]
  }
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
  data_device    = "/dev/disk/by-id/google-draftmesh-data"
}

resource "google_compute_instance" "this" {
  name         = var.name
  machine_type = var.machine_type
  # A new machine_type needs a stopped VM. The script and the containers start again by themselves.
  allow_stopping_for_update = true

  tags = [var.name]

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 20
    }
  }

  attached_disk {
    source      = google_compute_disk.data.id
    device_name = "draftmesh-data"
  }

  network_interface {
    network = var.network
    access_config {
      nat_ip = google_compute_address.this.address
    }
  }

  # Without a key, signing in is left to the project (`gcloud compute ssh`, OS Login). OS Login
  # ignores keys in metadata, so naming a key turns it off for this VM.
  metadata = var.ssh_public_key == "" ? null : {
    ssh-keys       = "draftmesh:${var.ssh_public_key}"
    enable-oslogin = "FALSE"
  }

  # Runs on every boot (the script is safe to repeat); a changed script replaces the VM.
  metadata_startup_script = module.bootstrap.script

  shielded_instance_config {
    enable_secure_boot = true
  }
}

# --- DNS (optional) --------------------------------------------------------

resource "google_dns_record_set" "this" {
  count = var.dns_managed_zone == "" ? 0 : 1

  managed_zone = var.dns_managed_zone
  name         = "${var.domain}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.this.address]
}
