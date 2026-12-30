# Deploying DraftMesh

This guide takes you from nothing to a DraftMesh server your team can sign in to, and then to separate
environments (staging, production) with releases promoted between them. There are two ways to set up one
server: [the desktop app](#deploy-with-the-desktop-app), which needs no command line, and
[the manual steps](#before-you-start) for AWS and DigitalOcean. Environments and CI use the manual way.

The manual steps use the Terraform configurations in [deploy/terraform](../deploy/terraform/README.md);
their README is the reference for what each one creates. To run DraftMesh on your own computer you
need none of this: see the [README](../README.md).

## What you get

One Linux machine running two containers: DraftMesh, and Caddy, which gets a TLS certificate for your
domain by itself. Documents, the SQLite meta database, the version history and the certificates are
on a separate data disk at `/var/lib/draftmesh`. There is no database server to run.

DraftMesh runs as one server, not a cluster. To handle more load, use a bigger machine.

## Deploy with the desktop app

[GordoLabs Deployer](https://github.com/GordoLabs/gordolabs-deployer) is a free, open source app for macOS, Windows and
Linux that sets up one server for you: on DigitalOcean, AWS, Google Cloud, or a Linux server you have. It asks for the
settings in a window, shows what it is about to create, creates it, and stays with you until the site answers. Later it
updates the server, changes its settings or deletes it.

There is no installer to download yet, so someone has to start it from source. Its own documentation has the rest:

- [the steps on screen](https://github.com/GordoLabs/gordolabs-deployer/blob/main/docs/guide.md#deploy-with-the-desktop-app);
- [where it keeps its records](https://github.com/GordoLabs/gordolabs-deployer/blob/main/docs/guide.md#where-it-keeps-its-records), which you should back up;
- [running it as a server](https://github.com/GordoLabs/gordolabs-deployer/blob/main/docs/guide.md#deploy-the-deployer-as-a-server), so that the
  administrators of an organization need nothing on their own computers.

Servers the Deployer made and the environments [`env.sh`](#environments) manages are separate. Neither can see the
other, so don't use both for one server.

## Before you start

From here on, this guide is the manual way, on AWS or DigitalOcean. (For Google Cloud or a server you
already have, follow [deploy/terraform](../deploy/terraform/README.md).)

1. **Terraform** 1.10 or later. (1.5 is enough for one server with its state on your own disk.)
2. **A domain name** you can add a DNS record to.
3. **An SSH key.** You need SSH once, to read the setup link.
4. **An image the server can get.** By default it is the project's own,
   `ghcr.io/gordolabs/draftmesh_oss:latest`. Set `image` to a version tag, such as
   `ghcr.io/gordolabs/draftmesh_oss:1.0.0`, on a server you keep. To run your own build, there are two ways:

   - **Build it on the server.** Set `build_from_git` to
     `https://github.com/GordoLabs/draftmesh_oss.git#<full 40-character commit id>`. Nothing else to set up, but the
     machine needs 4 GB of memory and the first start takes several minutes longer. A shortened commit id
     does not work. Do not name a branch: Terraform redeploys when this text changes, not when the branch
     moves.
   - **Push it to a registry**, which is what you want for more than one environment:

     ```sh
     docker build --platform linux/amd64 -t registry.example.com/draftmesh:1.2.3 .
     docker push registry.example.com/draftmesh:1.2.3
     ```

     The machines are x86-64, so keep `--platform` when you build on an ARM computer. The server
     pulls without signing in, so the image must be publicly readable. The image holds no secrets and
     no documents.

## Deploy one server by hand

### DigitalOcean

1. Create an API token (API → Tokens) with full access, or with custom scopes for Droplets, block storage
   and its actions, reserved IPs, firewalls and reading SSH keys, plus domains if you set `dns_zone`. Add
   your SSH key to the account (Settings → Security).
2. Configure and apply:

   ```sh
   export DIGITALOCEAN_TOKEN=...
   cd deploy/terraform/digitalocean
   cp terraform.tfvars.example terraform.tfvars
   $EDITOR terraform.tfvars
   terraform init
   terraform apply
   ```

   Set `domain`, `ssh_key_fingerprints` (`doctl compute ssh-key list` prints them),
   `ssh_allowed_cidrs` (your own address) and, unless you want the default, `image` or `build_from_git`. The default size has 2 GB of
   memory; with `build_from_git`, set `size = "s-2vcpu-4gb"`.

3. Go on with [First sign-in](#first-sign-in).

### AWS

1. Sign in with credentials that can manage EC2 and VPC (and Route 53, if Terraform should create the
   DNS record), for example with `AWS_PROFILE`.
2. Configure and apply:

   ```sh
   export AWS_PROFILE=...
   cd deploy/terraform/aws
   cp terraform.tfvars.example terraform.tfvars
   $EDITOR terraform.tfvars
   terraform init
   terraform apply
   ```

   Set `domain`, `region`, `ssh_public_key` (the text of your `.pub` file), `ssh_allowed_cidrs` (your
   own address) and, unless you want the default, `image` or `build_from_git`. The default type has 2 GB of memory; with
   `build_from_git`, set `instance_type = "t3.medium"`. Use an x86-64 Nitro type (t3, m6i, c7i).

3. Go on with [First sign-in](#first-sign-in).

### First sign-in

1. **DNS.** Create an A record for your domain with the address `terraform output -raw public_ip` prints.
   Terraform does this itself when the zone is in the same cloud and you set `dns_zone`
   (DigitalOcean) or `route53_zone_id` (AWS).
2. **Setup link.** Give the machine a few minutes, then run the command
   `terraform output -raw setup_link_command` prints. The server's log holds a one-time link. Open it
   within 24 hours and create the owner account. Restarting the server prints a new link.
3. **Close SSH** if you like: set `ssh_allowed_cidrs = []` and apply again. This changes the firewall
   only, not the machine. On Google Cloud, also set `close_other_ssh = true`: the `default` network has a
   rule of its own that opens SSH on every machine, and an empty list does not change that.

If the page does not come up, sign in with the `ssh` output and read
`/var/log/cloud-init-output.log`.

## Environments

An environment is a complete copy of the server. Two environments share nothing: each has its own
machine, data disk, domain, accounts, secrets and Terraform state.

| | Local | Staging | Production |
|---|---|---|---|
| For | Working on DraftMesh, or trying it | Trying a release before your team gets it | Your team |
| Start it | `pnpm dev:web`, or `npx draftmesh start` | `env.sh <cloud> staging apply` | `env.sh <cloud> production apply` |
| Address | `127.0.0.1` | `docs.staging.example.com` | `docs.example.com` |
| Runs | your source, or the npm package | the newest build | the build you tried on staging |
| Documents | `pnpm dev:web`: temporary. `npx draftmesh start`: the real files in that folder | made up; never a copy of private documents | real; backed up |
| Sign-in | none, or builtin | the same kind as production | builtin, `oidc` or `workos` |

### Set one up

[`deploy/terraform/env.sh`](../deploy/terraform/env.sh) ties an environment's name to its settings and
its state, so a command for staging cannot touch production. Each environment is two files in
`deploy/environments/<cloud>/`:

```sh
cd deploy/environments/digitalocean                     # or aws
cp staging.tfvars.example staging.tfvars                # settings: name, domain, size, image
cp staging.s3.tfbackend.example staging.s3.tfbackend    # where its Terraform state is kept
$EDITOR staging.tfvars staging.s3.tfbackend
cd ../../..
deploy/terraform/env.sh digitalocean staging apply
deploy/terraform/env.sh digitalocean staging output
```

For production, copy the two files to `production.tfvars` and `production.s3.tfbackend`, and change:

- `name`, `domain` and the sizes in the settings;
- `key` in the state file. **Two environments with the same `key` share one state, and applying the
  second replaces the first.**

The state is kept in a bucket rather than on your disk, so that CI and other people work from the same
one. Create the bucket first, private, with versioning on:

- **AWS**: an S3 bucket. `use_lockfile = true` stops two applies from running at once.
- **DigitalOcean**: a Spaces bucket, and a Spaces access key exported as `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY` (beside `DIGITALOCEAN_TOKEN`). The example uses no lock, so run one apply at
  a time.

Use `env.sh` for every command on an environment, `output` included; plain `terraform` in the folder does
not see it. If you deployed a server there with plain `terraform apply`, that server is separate: its
state is in the local `terraform.tfstate`. Move its `terraform.tfvars` out of the folder first. Terraform
would read it for every environment, so `env.sh` stops while it is there.

Commit the settings files to a private repository of your own. They hold no secrets, but they do name
your domain, address and state bucket. On GitHub a fork of a public repository is always public, so push a
clone to a new private repository instead of forking.

### Secrets

Server settings such as an identity provider's client secret go in `extra_env`. Pass them in the
environment instead of the settings file, as a JSON object:

```sh
export TF_VAR_extra_env='{"DRAFTMESH_AUTH_PROVIDER":"oidc","DRAFTMESH_OIDC_ISSUER":"https://id.example.com","DRAFTMESH_OIDC_CLIENT_ID":"draftmesh","DRAFTMESH_OIDC_CLIENT_SECRET":"..."}'
```

Leave `extra_env` out of the settings file: a value there wins over the environment variable. Set the
variable for every later command too. Without it Terraform plans to remove those settings.

The values end up in the Terraform state and in the machine's user data, so keep the state bucket
private. Use different secrets, and a separate client at your identity provider, for each environment.
[configuration.md](configuration.md) lists every setting, with steps for
[Microsoft Entra ID](configuration.md#microsoft-entra-id), [Okta](configuration.md#okta),
[Google Workspace](configuration.md#google-workspace) and [Keycloak](configuration.md#keycloak). The desktop
app has the same steps in its sign-in step. The stock image includes PDF
export and WorkOS sign-in but not the other optional packages, so the `s3://` and `postgres://` stores are
not available in it.

For [WorkOS](workos.md), SAML and SCIM included:

```sh
export TF_VAR_extra_env='{"DRAFTMESH_AUTH_PROVIDER":"workos","DRAFTMESH_WORKOS_CLIENT_ID":"client_example","DRAFTMESH_WORKOS_API_KEY":"...","DRAFTMESH_WORKOS_ORGANIZATION_ID":"org_example"}'
```

The server must run a build that holds the WorkOS package, or it does not start. Update an older server
before you change its sign-in. The desktop app has WorkOS as a choice in its sign-in step, and checks this.

### Promote a release

Deploy a build to staging, try it, then give production the same image tag:

```sh
deploy/terraform/env.sh digitalocean staging deploy -var image=registry.example.com/draftmesh:1.2.3
deploy/terraform/env.sh digitalocean production deploy -var image=registry.example.com/draftmesh:1.2.3
```

`deploy` plans and applies without a prompt, and refuses a plan that would delete the data disk. Use
`plan` to look first. Record the new tag in the settings file as well, or the next plain `apply` puts
the old one back.

**A deployment replaces the machine.** The data disk and the address move to the new one, and the
server is down for a few minutes. To roll back, deploy the earlier tag. An older version refuses a meta
database that a newer one has upgraded, so take a [backup](#look-after-it) before you upgrade production;
rolling back past such a change means restoring it.

## Deploy from CI

The project's pipelines run on [Woodpecker CI](https://woodpecker-ci.org), an open source CI server you
host yourself. It works with Forgejo, Gitea, GitLab, GitHub and Bitbucket.
[deploy/ci](../deploy/ci/README.md) has what you need:

1. [Start a CI server](../deploy/ci/README.md#start-a-server) on a Linux machine of its own, never on the one
   DraftMesh runs on.
2. [Tie an environment to a branch](../deploy/ci/README.md#keep-a-server-on-a-branch): a branch of DraftMesh, or
   one of your own copy. You choose whether a new commit goes live on a schedule (the default), within
   15 minutes, or when somebody presses Deploy.

Or [choose every build by hand](../deploy/ci/README.md#choose-every-build-by-hand) and promote the same image from
staging to production. Any other CI tool can run the same `env.sh ... deploy` command.

This works for environments on AWS and DigitalOcean set up with `env.sh`, not for a server the desktop app made.

## Look after it

- **Backups.** Nothing is backed up until you arrange it. This copies everything DraftMesh keeps, with the
  server stopped for as long as it takes so that the database is not caught in the middle of a write. Use
  `root@` on DigitalOcean and `ubuntu@` on AWS:

  ```sh
  ssh root@<public_ip> 'sudo sh -c "cd /opt/draftmesh; docker compose stop >&2 && tar -C /var/lib/draftmesh -czf - data; s=\$?; docker compose start >/dev/null 2>&1; exit \$s"' > draftmesh-backup.tgz.part && mv draftmesh-backup.tgz.part draftmesh-backup.tgz
  ```

  Afterwards, check that the site is back. The server starts again even if the connection drops, and an
  incomplete copy keeps the name `.part`. SSH must be open to your address. A deployment gives the machine a new host key; run
  `ssh-keygen -R <public_ip>` when SSH warns about it. The copy holds accounts and token hashes as well as
  documents, so keep it private. You can also snapshot the data disk: on a schedule with Data Lifecycle
  Manager on AWS, by hand or with your own script on DigitalOcean.
- **Restore.** Copy the backup to the server (`ubuntu@` on AWS):

  ```sh
  scp draftmesh-backup.tgz root@<public_ip>:/tmp/
  ```

  Then run this there, as root (`sudo -i` on AWS). It checks the file before it stops anything, and ends
  at the first step that fails:

  ```sh
  cd /opt/draftmesh && tar -tzf /tmp/draftmesh-backup.tgz >/dev/null &&
    docker compose stop &&
    mv /var/lib/draftmesh/data /var/lib/draftmesh/data.old &&
    tar -C /var/lib/draftmesh -xpzf /tmp/draftmesh-backup.tgz &&
    docker compose start && rm /tmp/draftmesh-backup.tgz
  ```

  Delete `data.old` once you have checked the result. If unpacking fails, remove the partial `data`, move
  `data.old` back to `data` and run `docker compose start`.

  Never unpack over an existing `data` folder: newer files would stay and mix with the old ones. Practise on
  a throwaway server and destroy it afterwards, because the copy holds your real documents and accounts.
- **Health.** `GET https://<your domain>/v1/health` answers 200, without signing in, while the server is up.
  Point an uptime monitor at it. Use GET (a HEAD request gets 401) and the domain, not the IP address.
- **Operating system updates.** Ubuntu installs its own security updates, but a new kernel waits for a
  reboot. Every deployment also starts from a fresh machine.

## Take it down

```sh
deploy/terraform/env.sh digitalocean staging destroy
```

This deletes the machine **and its documents**. On DigitalOcean the data volume goes for good; on AWS a
final snapshot of the data disk is kept. Take a backup first, as above. To keep only the documents, run
`draftmesh login --origin https://<your domain>`, then `draftmesh ws export <workspace id> --out <file>.zip`
for each workspace `draftmesh ws list` shows. Check each zip: the export leaves out files in folders whose
name starts with a dot. Remove the DNS record if you created it by hand, so that it
does not point at an address someone else is given later.
