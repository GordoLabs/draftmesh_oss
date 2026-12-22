# CI with Woodpecker

This project's pipelines run on [Woodpecker CI](https://woodpecker-ci.org): open source (Apache-2.0),
self-hosted, and not tied to a code host. It works with Forgejo, Gitea, GitLab, GitHub and Bitbucket. If
you keep your own copy of DraftMesh, you can run the same checks and deploy from them. Keep that copy in a
private repository when you deploy from it ([why](../../docs/deployment.md#set-one-up)).

| Where | What |
|---|---|
| [`.woodpecker/`](../../.woodpecker) | The checks every change must pass: tests on both supported Node versions, the Docker suites, the container image, the npm package, a dependency audit and a secret scan. They read no secrets and publish nothing. |
| [`docker-compose.yml`](docker-compose.yml) | A small Woodpecker server with one agent, behind Caddy for TLS. |
| [`pipelines/`](pipelines) | Two pipelines to copy into your fork: build and push the image, and deploy it. |
| [`scripts/ci/`](../../scripts/ci) | The scripts the pipelines call. |

## Start a server

Use an x86-64 machine of its own with 8 GB of memory and 40 GB of disk. **Do not use the
machine DraftMesh runs on** (see [Who may run a pipeline](#who-may-run-a-pipeline)).

1. Point a DNS name, such as `ci.example.com`, at the machine, and install Docker on it.
2. On your code host, register an OAuth application with the callback `https://ci.example.com/authorize`.
   On GitHub this is an OAuth App, not a GitHub App; on GitLab it needs the `api` scope.
3. Copy this folder to the machine and start it:

   ```sh
   cp .env.example .env
   $EDITOR .env
   docker compose up -d
   ```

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

## Build and deploy from CI

Copy both pipelines into your fork:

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

This project's test `test/ci/pipelines.test.ts` lists the pipelines it expects. In a fork, add yours to
the list.

## Run a pipeline on your own machine

Check the syntax:

```sh
docker run --rm -v "$PWD:/repo:ro" -w /repo woodpeckerci/woodpecker-cli:v3 lint .woodpecker/
```

`scripts/ci/run.sh <command>` runs its command unchanged when you are not root, so any command from a
pipeline works in a checkout. Do not run `scripts/ci/package.sh` in a tree you are working in: it
rewrites the package version.
