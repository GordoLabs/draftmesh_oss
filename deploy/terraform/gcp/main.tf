# DraftMesh on Google Cloud: one Compute Engine VM, a separate persistent data disk and a static
# address. Changing the image or a setting replaces the VM; the data disk and the address stay.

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
  description   = "DraftMesh: HTTP (redirect and certificate challenge), HTTPS and HTTP/3 from anywhere"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = [var.name]

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  allow {
    protocol = "udp"
    ports    = ["443"]
  }
}

resource "google_compute_firewall" "ssh" {
  count = length(var.ssh_allowed_cidrs) > 0 ? 1 : 0

  name          = "${var.name}-ssh"
  network       = var.network
  description   = "DraftMesh: SSH from the allowed ranges"
  source_ranges = var.ssh_allowed_cidrs
  target_tags   = [var.name]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

module "bootstrap" {
  source = "../modules/bootstrap"

  domain         = var.domain
  image          = var.image
  build_from_git = var.build_from_git
  extra_env      = var.extra_env
  data_device    = "/dev/disk/by-id/google-draftmesh-data"
}

resource "google_compute_instance" "this" {
  name         = var.name
  machine_type = var.machine_type
  tags         = [var.name]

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
