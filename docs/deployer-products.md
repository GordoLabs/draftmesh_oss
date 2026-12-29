# Deploying other products with the GordoLabs Deployer

The Deployer can set up any web app that runs in containers on one server, not only DraftMesh. It creates the server in
[one of the clouds it knows](deployment.md), or uses a Linux server you have, and takes care of the certificate, updates and
deletion. The product's repository says the rest in one file, `deployer.json`.

The Deployer comes with a list of products. Choose one under **Products** and set it up. To add one that is not in the list,
choose **Products**, then **Add a product**, and enter its GitHub repository and branch.

To put a product in the list for everybody, add its `id`, `name`, `summary`, `repository` and `branch` to
[`catalog.json`](../apps/desktop/src/products/catalog.json). The repository has to be public and its branch has to hold a working
`deployer.json` with the same `id`, which the Deployer reads when somebody chooses the product.

**Only add software you trust.** Its developers decide what runs on the servers you set up for it, with full control over
those servers. Every update runs what the branch holds then.

## What the repository needs

1. `deployer.json` in its root, on the branch that people deploy.
2. A Docker Compose file that runs the product on a server.

```json
{
  "format": 1,
  "id": "tracker",
  "name": "Example Tracker",
  "summary": "Keeps a list of what is broken.",
  "data": "Your issues",
  "exampleDomain": "issues.example.com",
  "health": "/healthz",
  "install": {
    "compose": "deploy/compose.server.yaml",
    "service": "api",
    "port": 8080,
    "generate": ["DB_PASSWORD"]
  },
  "questions": [
    { "id": "email", "env": "OWNER_EMAIL", "label": "Your email address", "type": "email" },
    { "id": "password", "env": "OWNER_PASSWORD", "label": "Your password", "type": "password", "minLength": 12 }
  ]
}
```

A field the Deployer does not know is refused, so a spelling mistake shows when you add the product.

| Field | Meaning |
|---|---|
| `format` | `1`. |
| `id` | Small letters, digits and dashes, 30 at most. It names the folders on the server, so it can never change. |
| `name`, `summary` | What people see. |
| `data` | What the server holds, such as `Your issues`. `Your data` when left out. |
| `exampleDomain` | An example of its address. |
| `memoryGb` | The smallest server that can build and run it: 4 (the default) to 64. |
| `health` | A path that answers with status 200 while the product works. |
| `install.compose` | The Compose file. |
| `install.service`, `install.port` | The service that answers web requests, and its port inside the container. |
| `install.prepare` | A bash script in the repository, run as root in its folder before every build. |
| `install.generate` | Secrets to make up on the server, such as a database password. |
| `env` | Fixed settings, by name. `{domain}`, `{repository}` and `{branch}` are filled in. |
| `questions` | What to ask during setup: see below. |
| `signIn` | Single sign-on the product supports: see below. |
| `ownerLink` | For a product that prints a one-time link for its first owner: `path` of the link, `signIn` (where it leads once there is an owner) and `started`, the text it prints after the link. |

### The Compose file

The Deployer puts Caddy in front, which gets the certificate and passes requests on. So the file:

- publishes no ports, and has no service called `caddy`. The service in `install.service` stays on the default network.
- keeps everything that must last under `${DEPLOYER_DATA_DIR}`, which is on the data disk. An update replaces a cloud server;
  only that disk stays. Named volumes are lost.
- takes its values from these variables: `DEPLOYER_DOMAIN`, `DEPLOYER_DATA_DIR`, the answers, `env`, and the generated secrets.
  A service gets only what its `environment` names, such as `DB_PASSWORD: ${DB_PASSWORD:?}`.
- can run jobs first, such as migrations, with `depends_on` and `condition: service_completed_successfully`. They run again on
  every update and settings change, so they must be safe to repeat.

Paths in the file are relative to the file, as usual. Requests carry the visitor's address in `X-Forwarded-For`.

### Questions

`type` is `text`, `email` or `password`. `hint`, `minLength` and `optional` may be left out. Answers reach the Compose file
under the name in `env`. A `password` is never shown again; the Deployer keeps it encrypted, and like every setting it is in
the record of the deployment, so ask only for what the product can't make up itself. Use `generate` for the others: generated
secrets never leave the server.

When a new version asks something new, the Deployer asks it before the update.

### Single sign-on

Without `signIn`, the Deployer leaves signing in to the product. A product that supports OpenID Connect can say so, and the
Deployer then offers the choice and asks for the details:

```json
"signIn": {
  "builtin": true,
  "oidc": {
    "redirect": "/auth/callback",
    "env": { "OIDC_ISSUER": "{issuer}", "OIDC_CLIENT_ID": "{clientId}", "OIDC_CLIENT_SECRET": "{clientSecret}" }
  }
}
```

`builtin` is the product's own way. A setting whose value is empty is left out.

## On the server

| Path | What it holds |
|---|---|
| `/opt/deployer/<id>` | The installation, with the repository in `source`. An update replaces it. |
| `/var/lib/deployer/<id>` | The data, the generated secrets (`secrets.env`) and the certificates. Back this up. |

## Limits

- One product on a server: each one needs ports 80 and 443.
- The product is built from its repository on the server. Compose services can also use ready-made images.
- Repositories on github.com and GitHub Enterprise only.
- Every administrator of a [Deployer server](deployment.md#deploy-the-deployer-as-a-server) can add products and deploy them.
