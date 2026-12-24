# CI with Woodpecker

This project's pipelines run on [Woodpecker CI](https://woodpecker-ci.org): open source (Apache-2.0),
self-hosted, and not tied to a code host. It works with Forgejo, Gitea, GitLab, GitHub and Bitbucket. If
you keep your own copy of DraftMesh, you can run the same checks and deploy from them. Keep that copy in a
private repository when you deploy from it ([why](../../docs/deployment.md#set-one-up)).

| Where | What |
|---|---|
| [`.woodpecker/`](../../.woodpecker) | The checks every change must pass: tests on both supported Node versions, the Docker suites, the container image, the npm package, a dependency audit and a secret scan. They read no secrets and publish nothing. |
| [`docker-compose.yml`](docker-compose.yml) | A small Woodpecker server with one agent, behind Caddy for TLS. |
| [`server/`](server) | Terraform that puts it on a Linux machine you have, over SSH. |
| [`pipeline.sh`](pipeline.sh) | Writes the pipeline that keeps a server on a branch: yours, or one of DraftMesh. |
| [`pipelines/`](pipelines) | Two pipelines to copy instead, when you want to choose the build for every deployment by hand. |
| [`scripts/ci/`](../../scripts/ci) | The scripts the pipelines call. |

## Start a server

Use an x86-64 machine of its own with 8 GB of memory and 40 GB of disk. **Do not use the
machine DraftMesh runs on** (see [Who may run a pipeline](#who-may-run-a-pipeline)).

1. Point a DNS name, such as `ci.example.com`, at the machine. Ports 80 and 443 must be open.
2. On your code host, register an OAuth application with the callback `https://ci.example.com/authorize`.
   On GitHub this is an OAuth App, not a GitHub App; on GitLab it needs the `api` scope.
3. Install it from your computer, over SSH:

   ```sh
   cd deploy/ci/server
   cp terraform.tfvars.example terraform.tfvars
   $EDITOR terraform.tfvars
   export TF_VAR_oauth_client_secret=...
   terraform init
   terraform apply
   ```

   This installs Docker when it is missing and starts the containers in `/opt/draftmesh-ci`. To change a
   setting, edit the file and apply again: Woodpecker keeps its repositories, secrets and history. After a new
   `domain`, also choose **Repair** in each repository's settings. Taking a name off `admins` does not remove
   that person: delete the user in Woodpecker's admin settings too. A plan saved with `terraform plan -out`
   holds the OAuth secret, so don't keep one. `terraform destroy` only forgets the machine;
   to remove the CI server, run `docker compose down` in that folder (with `-v`, its data goes too).

   Without Terraform, copy `docker-compose.yml` and `.env.example` to the machine, rename the second to
   `.env`, fill it in and run `docker compose up -d`.

4. Open `https://ci.example.com`, sign in with your code host's account and add the repository.
5. In the repository's settings, turn on **Trusted → Security**. Only an administrator (`WOODPECKER_ADMIN`)
   sees it. The Docker suites and the image build need it, because they start a Docker daemon of their
   own inside the step.
6. On your code host, make the Woodpecker checks required before a merge. Outside GitHub, also require
   branches to be up to date first: there Woodpecker tests the branch as it is, not merged into `main`.

If Forgejo runs on the same machine or a private network, add the address to `ALLOWED_HOST_LIST` in the
`[webhook]` section of its `app.ini`, or it will not call Woodpecker.

## Who may run a pipeline

With Trusted → Security on, **a pipeline can take control of the agent's machine**. A pull request can
change the pipeline, so whoever can start one has that power. Therefore:

- A pull request from a fork waits for a maintainer's approval (`WOODPECKER_DEFAULT_APPROVAL_MODE=forks`).
  Read the change before you approve it, `.woodpecker/` and `scripts/` above all. To ask for every pull
  request, set `pull_requests`.
- Keep nothing else on the agent's machine: no DraftMesh server, no cloud credentials, no SSH keys.
- On a private repository, Woodpecker also hands each step a token for the account that added the
  repository, with that account's access to the code host. `scripts/ci/run.sh` hides it from tests and
  dependencies, but a pull request can edit the pipeline to read it. Add the repository with a bot
  account that can reach nothing else.
- Do not make secrets available to the pull request event.

## Keep a server on a branch

This updates an [environment](../../docs/deployment.md#environments) on AWS or DigitalOcean, a server set up
with `env.sh`. It cannot update one the desktop app made: that server's state is on the computer the app runs on.

You decide three things for each environment: whose code it runs, which branch, and when a new commit goes
live. You need a private repository of your own that Woodpecker can watch. It holds the settings, and:

| The server follows | `SOURCE` | Your repository is |
|---|---|---|
| A branch of DraftMesh, or of any other public repository | its `https` URL | an empty one is enough |
| A branch of your own copy, with your own changes | `self` | that copy |

1. Set the environment up in a checkout of DraftMesh, as [docs/deployment.md](../../docs/deployment.md#set-one-up)
   describes. Put its two files in `deploy/environments/<cloud>/` of your repository, and copy
   [`staging.ci.example`](../environments/digitalocean/staging.ci.example) beside them as `staging.ci`:

   | Setting | Meaning |
   |---|---|
   | `SOURCE`, `BRANCH` | What the server follows. |
   | `IMAGE` | Where CI pushes the image, without a tag. The server pulls it without signing in, so **anyone can download it**, also when your source is private. |
   | `UPDATE` | `schedule` (the default): at the times in `SCHEDULE`. `commit`: within 15 minutes. `manual`: only when somebody presses **Deploy**. |

2. Write the pipeline. Name the folder of your repository, unless it is the one the script is in:

   ```sh
   deploy/ci/pipeline.sh digitalocean staging ../my-draftmesh
   ```

3. Commit what it wrote and the settings. With `SOURCE=self` they belong on the branch the server follows.
4. Add your repository to Woodpecker, and in its settings do what the script printed: the secrets, a cron
   job, **Allow deployments** and **Trusted → Security**. Then choose **Run pipeline** once, on the branch you
   committed to: it builds the image, and you can press Deploy on it. The secrets are:

   | Secret | Value |
   |---|---|
   | `registry_user`, `registry_password` | An account that can push the image. All environments share it, so allow every event any of them needs. |
   | `staging_digitalocean_token` | The API token. Not on AWS. |
   | `staging_state_access_key_id`, `staging_state_secret_access_key` | The state bucket's key. On AWS, the key that also manages the server. |
   | `staging_extra_env` | Server settings as a JSON object; `{}` when you have none. |

Do the same for `production`, with a branch and a rule of its own. Staging can follow `main` every night
while production waits for somebody to press Deploy.

What happens then:

- **A push to your repository** only builds the image.
- **An update** builds the branch's newest commit if its image does not exist yet, and deploys it. When neither
  the commit nor the settings changed, the server is left alone.
- **To update now**, open the newest successful pipeline, choose **Deploy** and enter `staging`. An older pipeline
  brings back its own settings, branch included. With `SOURCE=self` it also deploys its own commit, which takes
  you back; with a URL it still deploys the newest commit of the branch.
- **To stay on an older version**, turn the cron job off in Woodpecker first, or the next run undoes it. With a
  URL, then deploy the older image [with `env.sh`](../../docs/deployment.md#promote-a-release), in a checkout of
  DraftMesh that has your repository's current settings files.
- **To follow another branch**, change `BRANCH`, run the script again and do what it prints. With `SOURCE=self`,
  delete the pipeline file on the old branch and point the cron job at the new one, or the old branch keeps
  updating the server.

Before you choose `schedule` or `commit` for a server people rely on:

- On AWS and DigitalOcean an update **replaces the machine**, and the site is down for a few minutes.
- A new version can upgrade the database in a way an older one refuses. Nobody takes a
  [backup](../../docs/deployment.md#look-after-it) for you before an update.
- An update does not wait for the branch's tests. Follow a branch that only takes tested changes.
- Do not press **Cancel** while the deploy step runs: Terraform would stop halfway.
- Whoever can push to the branch decides what runs on your server, and in your CI with its secrets. That code
  can also read the token of the account that added your repository to Woodpecker, so add it with a bot account
  that can reach nothing else.

## Choose every build by hand

These two pipelines build an image for every commit on `main` and deploy the one you pick, so that production
gets exactly the build you tried on staging. Use them or the ones `pipeline.sh` writes, not both. Copy them
into your own copy of DraftMesh:

```sh
cp deploy/ci/pipelines/image.yml deploy/ci/pipelines/deploy.yml .woodpecker/
```

1. Set `IMAGE` in both files (on Docker Hub, `docker.io/you/draftmesh`; `deploy.yml` has it twice), and `CLOUD` in `deploy.yml`.
2. Commit an environment's two files, as [docs/deployment.md](../../docs/deployment.md#environments)
   describes.
3. Add the secrets in the repository's Woodpecker settings:

   | Secret | Event | Value |
   |---|---|---|
   | `registry_user`, `registry_password` | push, tag | An account that can push the image. |
   | `staging_digitalocean_token` | deployment | The API token. On AWS, delete it from `deploy.yml` instead. |
   | `staging_state_access_key_id`, `staging_state_secret_access_key` | deployment | The state bucket's key. On AWS, the key that also manages the server. |
   | `staging_extra_env` | deployment | Server settings as a JSON object; `{}` when you have none. |

   Add the same four for each further environment, starting with its name: `production_extra_env`.

4. Turn on **Allow deployments** in the repository's settings.

Every push to `main` now pushes `<image>:<commit sha>`. To deploy one, open its pipeline, choose
**Deploy** and enter `staging`. Choose a pipeline for a push to `main`; a pull request's has no image, and
the deployment stops before it touches the server. To promote it, deploy the same pipeline to `production`.

The environment names keep honest mistakes apart, not people: anyone who can push to the repository can
write a pipeline that reads any of its deployment secrets. If staging and production need different
people, deploy production from a second repository, or by hand.

This project's test `test/ci/pipelines.test.ts` lists the pipelines it expects. In your copy, add yours to
the list. It knows the ones `pipeline.sh` writes.

## Run a pipeline on your own machine

Check the syntax:

```sh
docker run --rm -v "$PWD:/repo:ro" -w /repo woodpeckerci/woodpecker-cli:v3 lint .woodpecker/
```

`scripts/ci/run.sh <command>` runs its command unchanged when you are not root, so any command from a
pipeline works in a checkout. Do not run `scripts/ci/package.sh` in a tree you are working in: it
rewrites the package version.
