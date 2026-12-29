# DraftMesh on AWS: one EC2 instance in its own small VPC, a separate encrypted EBS data disk and
# an Elastic IP. Changing the image or a setting replaces the instance; the data disk and the
# address stay.

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }
}

locals {
  # The name in descriptions. A new description replaces some of the resources, so it never changes for DraftMesh.
  what = var.product == null ? "DraftMesh" : var.product.id

  az = data.aws_availability_zones.available.names[0]

  # Everyone may connect, not only the ranges of a proxy in front of the site.
  web_open = contains(var.web_allowed_cidrs, "0.0.0.0/0")
}

# --- Network ---------------------------------------------------------------

resource "aws_vpc" "this" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  tags                 = { Name = var.name }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = var.name }
}

resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = "10.42.0.0/24"
  availability_zone       = local.az
  map_public_ip_on_launch = true
  tags                    = { Name = var.name }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = var.name }

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-"
  # Never change this text: AWS would replace the group, also of servers that run.
  description = "${local.what}: HTTP and HTTPS from anywhere, SSH from the allowed ranges"
  vpc_id      = aws_vpc.this.id
  tags        = { Name = var.name }

  ingress {
    description = "HTTP (redirects to HTTPS, and the certificate challenge)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = var.web_allowed_cidrs
  }
  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = var.web_allowed_cidrs
  }
  dynamic "ingress" {
    for_each = local.web_open ? [1] : []
    content {
      description = "HTTP/3"
      from_port   = 443
      to_port     = 443
      protocol    = "udp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
  dynamic "ingress" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      description = "SSH"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.ssh_allowed_cidrs
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_eip" "this" {
  domain = "vpc"
  tags   = { Name = var.name }
}

# --- Data disk -------------------------------------------------------------

resource "aws_ebs_volume" "data" {
  availability_zone = local.az
  size              = var.data_disk_gb
  type              = "gp3"
  encrypted         = true
  # `terraform destroy` leaves a snapshot of the documents behind.
  final_snapshot = true
  tags           = { Name = "${var.name}-data" }
}

# --- Server ----------------------------------------------------------------

module "bootstrap" {
  source = "../modules/bootstrap"

  domain         = var.domain
  image          = var.image
  build_from_git = var.build_from_git
  build_target   = var.build_target
  product        = var.product
  git_token      = var.git_token
  extra_env      = var.extra_env
  # A Nitro instance shows an EBS volume as an NVMe disk named after the volume id.
  data_device = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.data.id, "-", "")}"
}

resource "aws_key_pair" "this" {
  key_name_prefix = "${var.name}-"
  public_key      = var.ssh_public_key
}

resource "aws_instance" "this" {
  ami                    = data.aws_ami.ubuntu.id
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.public.id
  vpc_security_group_ids = [aws_security_group.this.id]
  key_name               = aws_key_pair.this.key_name
  tags                   = { Name = var.name }

  # cloud-init runs user data once per instance, so a changed script means a new instance.
  user_data                   = module.bootstrap.script
  user_data_replace_on_change = true

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 20
    encrypted   = true
  }

  lifecycle {
    # A newer Ubuntu image alone does not replace a running server.
    ignore_changes = [ami]
  }

  depends_on = [aws_route_table_association.public]
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.this.id
  # Detaching a mounted disk from a running instance hangs; stop the old instance first.
  stop_instance_before_detaching = true
}

resource "aws_eip_association" "this" {
  allocation_id = aws_eip.this.id
  instance_id   = aws_instance.this.id
}

# --- DNS (optional) --------------------------------------------------------

resource "aws_route53_record" "this" {
  count = var.route53_zone_id == "" ? 0 : 1

  zone_id = var.route53_zone_id
  name    = var.domain
  type    = "A"
  ttl     = 300
  records = [aws_eip.this.public_ip]
}
