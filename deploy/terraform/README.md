# Terraform for a self-hosted DraftMesh server

Four ready-to-run Terraform configurations. Each one ends in the same place: a single Linux machine
running the team-server recipe from this repository's [`docker-compose.yml`](../../docker-compose.yml)
(DraftMesh behind Caddy, which gets a TLS certificate for your domain on its own), with no database
to run. Documents, the SQLite meta database and the certificates live in one folder.

| Folder | What it creates |
|---|---|
| [`aws/`](aws) | An EC2 instance in its own small VPC, an encrypted EBS data disk, an Elastic IP. |
| [`gcp/`](gcp) | A Compute Engine VM, a persistent data disk, a static address, firewall rules. |
| [`digitalocean/`](digitalocean) | A Droplet, a block-storage volume, a reserved IP, a firewall. |
| [`server/`](server) | Nothing new: it signs in to a Linux server you already have over SSH and sets it up. |

[`modules/bootstrap/`](modules/bootstrap) is the part they share: it renders the script that
installs Docker, mounts the data disk and starts the containers. Copy `deploy/terraform` whole, so
the configurations can find it.

For a walk-through, and for running staging and production side by side with [`env.sh`](env.sh), read
[docs/deployment.md](../../docs/deployment.md).

## Before you start

- [Terraform](https://developer.hashicorp.com/terraform/install) 1.5 or later (OpenTofu works too).
- A domain name you can add a DNS record to. DraftMesh's sign-in needs https, and Caddy can only
  get a certificate for a real name that points at the server.
- An image, only if you want to run your own build: by default the server pulls the project's. Set
  `image` to one in your registry, or set `build_from_git` to a git URL that the server can clone
  without credentials; the server then builds the image itself (give it 4 GB of memory or more for
  that), which adds several minutes to the first start. On `server/` you can instead build or load the image on the server yourself under
  the name in `image`; the script uses a local copy when it cannot pull one.
- Credentials for your cloud, from the provider's usual sources: `AWS_PROFILE` and friends for AWS,
  `gcloud auth application-default login` for Google Cloud, `DIGITALOCEAN_TOKEN` for DigitalOcean.

## Deploy

```sh
cd deploy/terraform/aws            # or gcp, digitalocean, server
cp terraform.tfvars.example terraform.tfvars
$EDITOR terraform.tfvars
terraform init
terraform apply
```

Then:

1. **Point DNS at the server.** Create an A record for your domain with the `public_ip` output. The
   cloud configurations can do this for you when the zone is hosted in the same cloud
   (`route53_zone_id`, `dns_managed_zone`, `dns_zone`). Caddy keeps retrying until the record
   resolves, so the order does not matter.
2. **Create the owner account.** A cloud machine needs a few minutes after `apply` to install
   Docker and start. Then run the command in the `setup_link_command` output: it prints the
   server's log, which holds a one-time setup link. Open it.

To check on a machine that is slow to come up, sign in (the `ssh` output) and read
`/var/log/cloud-init-output.log` (AWS, DigitalOcean) or
`sudo journalctl -u google-startup-scripts` (Google Cloud).

## Settings

Every configuration takes these; `variables.tf` in each folder lists the rest (region, machine
size, disk size, SSH access).

| Variable | Default | Meaning |
|---|---|---|
| `domain` | (required) | The public host name, such as `docs.example.com`. |
| `image` | `ghcr.io/gordolabs/draftmesh_oss:latest` | The image to run. Pin a version tag on a server you keep. |
| `build_from_git` | empty | Build the image on the server from this https git URL (optional `#ref`) instead of pulling it. |
| `build_target` | empty | The Dockerfile stage to build from `build_from_git`. Empty builds DraftMesh; `deployer` builds [the Deployer as a server](../../docs/deployment.md#deploy-the-deployer-as-a-server). |
| `product` | none | Another product to install from `build_from_git` instead of DraftMesh. The Deployer fills it in: see [docs/deployer-products.md](../../docs/deployer-products.md). |
| `git_token` | empty | An access token for a private `build_from_git`. Reading the contents of that one repository is enough. It is as visible as `extra_env`: see "Secrets in state". |
| `extra_env` | `{}` | Extra settings from [docs/configuration.md](../../docs/configuration.md) for the server, such as the `oidc` or `workos` sign-in variables. |

The deployment itself sets the bind address, the port, the public origin (`https://` plus `domain`)
and the trusted-proxy setting; `extra_env` may not override them. With nothing in `extra_env` the
server uses builtin sign-in (email and password) and keeps documents as files on the data disk.

The image includes PDF export and WorkOS sign-in. It does not hold the other optional packages, so the
`s3://` and `postgres://` stores are not available in it as shipped.

## Where the data is, and what a change does

Everything worth keeping is in one folder on the server, `/var/lib/draftmesh`: `data/` (documents,
and `data/.draftmesh/` with the meta database and version history) and `caddy/` (certificates).

- **AWS, Google Cloud, DigitalOcean.** That folder is a separate disk. Changing `image`,
  `build_from_git` or `extra_env` **replaces the machine**: Terraform destroys it, creates a new
  one, and the new one mounts the same disk and keeps the same address. Expect a few minutes of
  downtime. The bootstrap script formats the disk only when it is empty.
- **A new machine size** (`size`, `machine_type`) turns the machine off and on again, which takes a few
  minutes. On DigitalOcean the system disk keeps its size, so you can go back to a smaller Droplet
  later, but DigitalOcean refuses a size whose disk is smaller than the one the Droplet has.
- **`server/`.** The folder is on the server's own disk unless you name a `data_device`. A change
  re-runs the script on the same server, which restarts the containers with the new settings.
- **Backups are yours to arrange**: snapshot the data disk, or copy the folder. On AWS,
  `terraform destroy` leaves a final snapshot of the data disk; on Google Cloud and DigitalOcean it
  deletes the disk with everything else.

## Things to know

- **Secrets in state.** `extra_env` values and `git_token` end up in the Terraform state and, on the clouds, in the
  machine's user data, which anyone with read access to the instance's metadata can see. Keep the
  state somewhere private (a remote backend with encryption, not a public repository).
  `terraform.tfvars` and state files are git-ignored here.
- **SSH.** AWS and DigitalOcean open port 22 only to `ssh_allowed_cidrs`; Google Cloud opens it to
  Google's Identity-Aware Proxy range, which is what `gcloud compute ssh --tunnel-through-iap` uses.
  You can close it (an empty list) once the owner account exists. To sign in to Google Cloud with a
  plain SSH client instead, set `ssh_public_key` (the text of your `.pub` file) and your own address in
  `ssh_allowed_cidrs`, then sign in as `draftmesh`. That turns OS Login off for this VM.
  Google's `default` network also has a rule of its own (`default-allow-ssh`) that opens port 22 of
  every VM to everyone, and an empty `ssh_allowed_cidrs` does not change that. Set
  `close_other_ssh = true` to refuse SSH to this VM from everywhere but `ssh_allowed_cidrs`, whatever
  the network's other rules allow at the usual priority (1000) or below. It is off by default.
- **Behind a proxy.** Set `web_allowed_cidrs` to the proxy's address ranges, such as
  [Cloudflare's](https://www.cloudflare.com/ips-v4), to close the direct way in to the site. Do it once the
  site opens through the proxy, and set it back before the DNS record stops using the proxy. Keep the list
  current: visitors who come through a range that is missing cannot connect. `server/` has no such variable,
  because its firewall is yours.
- **One machine.** DraftMesh keeps its meta database in SQLite on local disk, so these run one
  server, not a cluster. Pick a bigger machine rather than more of them.
- **Docker's installer.** When the machine has no Docker, the script installs it with Docker's
  convenience script from `get.docker.com`. On `server/`, install Docker with the compose plugin
  yourself first if you would rather not run that.
