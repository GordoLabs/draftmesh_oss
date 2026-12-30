# Deploying DraftMesh

This guide takes you from nothing to a DraftMesh server your team can sign in to, and then to separate
environments (staging, production) with releases promoted between them. There are two ways to set up one
server: [the desktop app](#deploy-with-the-desktop-app), which needs no command line, and
[the manual steps](#before-you-start) for AWS and DigitalOcean. Environments and CI use the manual way. An organization can also [run the app as a server](#deploy-the-deployer-as-a-server), so that
its administrators need nothing on their own computers.

Both use the Terraform configurations in [deploy/terraform](../deploy/terraform/README.md);
their README is the reference for what each one creates. To run DraftMesh on your own computer you
need none of this: see the [README](../README.md).

## What you get

One Linux machine running two containers: DraftMesh, and Caddy, which gets a TLS certificate for your
domain by itself. Documents, the SQLite meta database, the version history and the certificates are
on a separate data disk at `/var/lib/draftmesh`. There is no database server to run.

DraftMesh runs as one server, not a cluster. To handle more load, use a bigger machine.

## Deploy with the desktop app

GordoLabs Deployer is an app for macOS, Windows and Linux that sets up one server for you. It asks for
the settings in a window, shows what it is about to create, creates it, and stays with you until the site
answers. You never type a command into a server or install Terraform: the app fetches its own copy.

> **There is no installer to download yet.** Signed installers are not published. Until they are, someone
> with the source has to start the app or build it (see [Run it from source](#run-it-from-source)). Once it
> is open, nothing in it needs a command line.

It can set up:

| Where | What you need |
|---|---|
| DigitalOcean | An account, and an API token the app asks for |
| AWS | An account, and an access key or a profile already on this computer |
| Google Cloud | A project with billing on, and the key file of a service account |
| A Linux server you have | Its address, and a user name with a password or key file. The user must be root, or able to use `sudo` without a password. The server needs systemd (as Ubuntu and Debian have), 4 GB of memory, and ports 80 and 443 free and open to the internet |

You also need a **domain name** you can add a DNS record to. A cloud server costs money from the moment it
is created until you delete it. The app shows a monthly price when the provider gives one.

### The steps on screen

1. **Where.** Pick one of the four.
2. **Connect.** Paste the token or key, or pick the file. The app checks it with the provider. For a server
   you have, it shows the server's fingerprint, asks you to confirm it, and then installs a key of its own so
   that it does not need your password again.
3. **Address.** The name people will open, such as `docs.example.com`. When the domain's DNS is in the same
   cloud account, the app can add the record itself. It can also do that at Cloudflare, GoDaddy, Amazon
   Route 53, DigitalOcean, Hetzner or Porkbun, wherever the server is; see
   [Letting the app write the DNS record](#letting-the-app-write-the-dns-record).
4. **Server.** Region, size and disk. A server you already have skips this step. The app builds DraftMesh on
   the server, which needs 4 GB of memory.
5. **Sign-in.** Email and password, your own identity provider (OpenID Connect), or
   [WorkOS](workos.md). For WorkOS, the app adds the server's redirect addresses to your WorkOS
   environment when you deploy. It never removes one, also not when you change the address or delete the server.
6. **Review.** What will be created, changed or removed. No server has been created or changed up to here,
   and none is until you agree.
7. **Deploy.** The app creates the server.
8. **Finish.** If DNS is yours to set, the app shows the address to put in the A record. Then it waits for the
   installation and the certificate, which takes several minutes, and opens the page where you create the
   owner account.

Later, the same window can change the settings, open or close SSH on a cloud server, update the server to the
newest DraftMesh in [the repository you chose](#choosing-where-draftmesh-comes-from), or delete it. Deleting removes the documents too, so the app asks you to type the domain
first. AWS keeps a last snapshot of the data disk, with your documents in it, and charges for it until you
delete it in the AWS console. On a server you already have, the app stops DraftMesh and leaves the documents where they are.

### Letting the app write the DNS record

In the address step, choose **Let the app write it**, pick the provider that runs your domain's name servers,
and paste what it asks for:

| Provider | What the app needs |
|---|---|
| Cloudflare | An API token with **Zone > DNS > Edit** and **Zone > Zone > Read** for the domain |
| GoDaddy | A personal access token with the scopes `domains.domain:read` and `domains.dns:update` |
| Amazon Route 53 | An access key of an IAM user that may change the hosted zone |
| DigitalOcean | A token that allows everything under `domain` |
| Hetzner | A **Read & Write** token of the project that has the domain |
| Porkbun | An API key and its secret key, with **API Access** turned on for the domain |

The app writes one A record, after the server exists. If the name already leads somewhere, the review shows
where, and nothing is replaced until you agree. It does not touch a name that has a CNAME, an IPv6 address or
several addresses: remove those first, or add the record yourself. When you change the address or delete the
deployment, the app deletes the record it made, unless somebody has changed it since.

The app corrects the record only when you deploy; it does not watch for a changed address in the background.
If it cannot delete a record, it says so and lets you try again.

For any other provider, choose **I add it myself**.

### Using Cloudflare's proxy

With Cloudflare's proxy on (the orange cloud), visitors connect to Cloudflare, which filters attacks and passes
the rest on to your server. It works with a record the app writes, where it is on unless you turn it off, and
with one you add yourself. In Cloudflare:

- Under **SSL/TLS**, set the encryption mode to **Full (strict)**. The server has its own certificate, and with
  **Flexible** the site redirects to itself without end.
- Use the domain itself or a name directly in front of it, such as `docs.example.com`. Cloudflare's free
  certificates do not cover `docs.team.example.com`, so the app leaves the proxy off for such a name.
- If the server does not get its first certificate through the proxy, turn the proxy off for the record, let
  the app try again, and turn it back on when the site is up.
- Cloudflare limits the size of an upload. On its free plan the limit is 100 MB.

DraftMesh's sign-in limits count each visitor by address. The server takes that address from Cloudflare only
when the request comes from [Cloudflare's own addresses](https://www.cloudflare.com/ips/), which are listed in
the `Caddyfile`. A server set up with an older version of the app gets this with its next update in the app.

#### Letting only Cloudflare connect

The proxy alone does not close the direct way in: somebody who knows the server's own address can still connect
to it without going through Cloudflare. On AWS, DigitalOcean and Google Cloud, **Only let Cloudflare connect to the
server** closes it. It needs a record the app writes at Cloudflare, with the proxy on, and is then on for a new
server unless you turn it off.

- **Closing.** The app waits until the site has opened through Cloudflare for five minutes, limits ports 80 and
  443 to Cloudflare's addresses, and checks that the site still opens. If it does not, the app opens the firewall
  again. Until then, everyone can connect. Keep the app open.
- **Your own computer.** While remote access is on, and while the app checks a deployment, the server also lets
  your computer's address in.
- **Opening.** Before you turn the proxy off in Cloudflare itself, choose **Open to everyone** on the server's
  page. Otherwise nobody can open the site; the app notices within minutes while it is open, and says so. A change you deploy in the app does this in the right order.
- **New addresses.** Cloudflare seldom adds addresses. While it is open, the app compares the list and offers to
  update it. Visitors who come through an address that is missing cannot open the site.
- **A server from an older version of the app** needs an update in the app first. One that runs a custom image
  cannot get it.
- **Your own server.** The app does not manage its firewall. Limit ports 80 and 443 to
  [Cloudflare's addresses](https://www.cloudflare.com/ips/) there yourself.

All Cloudflare customers share these addresses. The limit stops direct connections; it does not prove that a
connection came through your own Cloudflare account.

### Where it keeps its records

Each deployment has a folder on your computer, inside the app's data folder:

| System | Data folder |
|---|---|
| macOS | `~/Library/Application Support/DraftMesh Deployer` |
| Windows | `%APPDATA%\DraftMesh Deployer` |
| Linux | `~/.config/DraftMesh Deployer` |

The folder has the app's earlier name. It holds the settings, the Terraform state, an SSH key made for that server, and a copy of the Terraform
templates it was created with.

- **Keep the folder, and back it up.** Without it the app no longer knows the server. The server keeps
  running (and costing money), but you would have to change or delete it by hand at the provider.
- **Keep it private.** The state includes your sign-in secrets, such as an identity provider's client secret,
  and the SSH key opens the server.
- **One computer owns a deployment.** Nothing is synchronized. Don't run copies of the folder on two
  computers: each would undo what the other did.
- Provider credentials are held in memory while the app runs, unless you ask it to remember them. Then they
  are encrypted with the operating system's own store.
- **One key can serve several servers.** The app offers a cloud or DNS key it already has when you set up another
  server, of any product. When you replace such a key, it offers to replace it for every server that has the same one,
  as long as the new key reaches the same account. Cancel a shared key at the provider, and the app can't change any
  of those servers until you enter a new one; the sites keep running. To keep servers apart, use a separate account at
  the provider for each, or at least a key of its own. The app forgets a key when you delete the last deployment that uses it.

On a server you already had, Delete stops DraftMesh, keeps the documents in `/var/lib/draftmesh`, and removes the
app's own key from `~/.ssh/authorized_keys`. A line ending in
`draftmesh-deployer` stays in that file if you never deployed to the server, if you removed the deployment from the
list without deleting it, or if the app could not safely change the file, for example because it is a link. Once
the deployment is gone from the app, so is the other half of that key, and you can remove the line.

The app does not back up your documents. Take snapshots of the data disk in your provider's console, or see
[Look after it](#look-after-it).

Servers the app made and the environments [`env.sh`](#environments) manages are separate. Neither can see the
other, so don't use both for one server.

### Choosing where DraftMesh comes from

The app builds DraftMesh on the server, from the newest commit on one branch of a GitHub repository. That is the
`main` branch of the public repository until you choose another under **Products**, **Source**: your organization's own copy
on github.com, or one on your GitHub Enterprise server. Then nothing is deployed that is not in that copy, and
updates come when you bring your copy up to date.

- The repository has to be a copy (a fork, or a mirror) of `draftmesh_oss`.
- **A private repository** needs an access token. Create a fine-grained one that may only read the **Contents** of this
  one repository. The app keeps it encrypted, and every server gets a copy, because the server downloads the source itself.
  When the token expires, enter a new one: the servers get it with their next update.
- **GitHub Enterprise** must be reachable from the app and from every server you deploy, over https, with a certificate that
  computers trust by default.
- A deployment stays on the commit it was deployed with. The app looks for a newer one when it starts and every hour, and
  **Check for updates** looks right away. It installs the newer one when you choose to update. Changing the source changes nothing on a server until then.

### Run it from source

With Node 24.11 or later and pnpm 10, from a clone of this repository:

```sh
pnpm install
pnpm --filter @draftmesh/desktop start
```

The first start downloads Electron. [apps/desktop](../apps/desktop/README.md) explains how to build an
installer.

### Deploying other products

The app can also set up other web apps, from their own repositories: see [deployer-products.md](deployer-products.md).

## Deploy the Deployer as a server

The Deployer can also run as a server of its own. Administrators open it in a browser and sign in, and nobody needs
the app, a cloud key or a deployment folder on their own computer. Use it when more than one person looks after your servers, or when
the credentials that can change them have to stay inside your network. The app keeps working as before.

It has the same screens and does the same jobs, with a few additions:

- **People.** The first person creates the owner account from a one-time link. An owner invites administrators and takes their
  access away again. Every administrator can deploy, change and delete every server in it.
- **Sign-in** with email and password, your identity provider (OpenID Connect) or WorkOS. Directory sync (SCIM) with
  Entra ID or Okta is only in DraftMesh itself; here, an owner takes away the access of people who leave. With a WorkOS organization, its
  members can sign in without an invitation. They wait until an owner lets them in, unless you set the role for new people to
  administrator (`editor` in `DRAFTMESH_WORKOS_JOIN_ROLE`).
- **Allowed networks.** It can answer only to the networks you list, such as your office or VPN.
- **Activity.** Who did what, and when. It is on the **Administrators** page, in `activity.log`, and in the container's output for your log system.

### Set one up with the app

Choose **Set up a Deployer server** on the start page. The steps are [the same](#the-steps-on-screen) as for DraftMesh; give it an
address of its own, such as `deploy.example.com`. The sign-in step also asks for the networks that may open it. The repository
[chosen as the source](#choosing-where-draftmesh-comes-from) must be recent enough to contain the Deployer server.

The app keeps the record of the Deployer server, so update it from the app. Let running deployments finish first: a Deployer that is
replaced halfway through one leaves it unfinished.

A server set up this way gets its certificate from a public authority, so ports 80 and 443 have to be reachable from the internet. The allowed
networks are checked by the Deployer itself. If no port may be open to the internet, run the container as below.

### Run the container inside your network

Build the image from this repository or your copy of it, and run it on a machine that your administrators can reach:

```sh
docker build --target deployer -t draftmesh-deployer .
docker run -d --name draftmesh-deployer --restart unless-stopped --stop-timeout 900 \
  -p 127.0.0.1:4400:4400 -v draftmesh-deployer:/data \
  -e DRAFTMESH_PUBLIC_ORIGIN=https://deploy.example.com \
  -e DRAFTMESH_TRUSTED_PROXY=true \
  draftmesh-deployer
docker logs draftmesh-deployer    # shows the link that creates the owner account
```

Put your own https proxy in front of port 4400. It has to pass on the `Host` header and add the visitor's address to
`X-Forwarded-For`. The Deployer believes the last address in that header, so there must be exactly one proxy, and nothing else may reach port 4400.

The Deployer needs outgoing https to your cloud and DNS providers, to `releases.hashicorp.com` and `registry.terraform.io` (Terraform and its
providers), and to GitHub or your GitHub Enterprise server. It also needs outgoing SSH to the servers it sets up, and https to their addresses.

| Variable | Default | Meaning |
|---|---|---|
| `DRAFTMESH_PUBLIC_ORIGIN` | `http://localhost:4400` | The address people open. It must be https, except on localhost. |
| `DRAFTMESH_TRUSTED_PROXY` | `false` | `true` behind a proxy that sets `X-Forwarded-For`. |
| `DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS` | empty: all | Addresses and ranges that may open it, separated by commas, such as `10.0.0.0/8,203.0.113.7`. |
| `DRAFTMESH_AUTH_PROVIDER` | `builtin` | `builtin`, `oidc` or `workos`, with the same [settings as DraftMesh](configuration.md). It never runs without sign-in. |
| `DRAFTMESH_DEPLOYER_REPOSITORY`, `DRAFTMESH_DEPLOYER_BRANCH` | the public repository, `main` | The source until somebody chooses another in the Deployer. |
| `DRAFTMESH_DEPLOYER_KEY_FILE` | `secret.key` in the data folder | A file with 32 random bytes in base64, which saved credentials are encrypted with. |
| `DRAFTMESH_PORT` | `4400` | The port it listens on. |

### Protect it

Whoever controls this server controls every server in it.

- **The data folder holds secrets.** Remembered cloud credentials and the repository token are encrypted. The SSH keys and the Terraform state are not,
  and the state includes sign-in secrets. Restrict who can sign in to the machine, and encrypt its disk and its backups.
- **Back up the data folder** (`/data`, or `/var/lib/draftmesh/data` on a server the app made). Without it, nothing can update or delete your deployments for you.
- **Keep the key elsewhere** if you can: mount it from your secret store and name it in `DRAFTMESH_DEPLOYER_KEY_FILE`. Then a backup of
  the data alone does not reveal the encrypted credentials. If you lose the key, connect the accounts again.
- **When an administrator leaves,** take their access away, which signs them out at once, and replace the cloud keys they knew.
- **Deployments are not shared** between the app and a server, or moved from one to the other. Each one is managed where it was created.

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
