# Configuring DraftMesh

This page describes every setting `draftmesh start` accepts: the config file, the environment
variables that override it, store URLs, sign-in, the rules for exposing a server beyond this
computer, and running it in a container. For a first run, see the [README](../README.md).

## Where configuration comes from

- **The config file.** `draftmesh start` reads `draftmesh.config.yml` in the working directory. Name a
  different file with `draftmesh start --config ./team.yml` or with `DRAFTMESH_CONFIG`. A file you name
  must exist; the default file is optional, and with no file at all DraftMesh runs on
  `127.0.0.1:4400` with no sign-in and one workspace on the folder's own `.md` files.
- **Environment variables override the file.** Each setting that has an environment variable takes it
  over the file's value. An empty value counts as unset.
- **Relative paths resolve against the config file's folder** (the working directory when there is no
  file): `file:` store paths, `server.webDist` and a relative `sqlite:` path in `meta.url`.
- **An unknown key is an error.** A misspelt key stops the server with a message naming the key and
  the keys allowed where it sits.
- **`draftmesh init` writes a starter file.** It asks where documents live, who signs in and which port
  to use, or takes the answers as flags:

  ```sh
  draftmesh init --yes --dir . --store file:. --auth none --port 4400 --name notes
  draftmesh init --yes --auth builtin --public-origin https://docs.example.com
  ```

  Its flags are `--dir`, `--store`, `--auth none|builtin`, `--port`, `--public-origin` (needs
  `--auth builtin`), `--name`, `--force` (replace an existing file) and `--yes` (take the default for
  anything a flag does not answer). It validates the file with the same loader `draftmesh start` uses
  before writing it.

## A full example

```yaml
server:
  bind: 127.0.0.1
  port: 4400
  publicOrigin: "http://localhost:4400"
  trustedProxy: false
auth:
  provider: builtin
meta:
  url: "sqlite:./.draftmesh/meta.db"
defaultStore: "file:."
maxDocumentBytes: 5000000
workspaces:
  notes:
    store: "file:./notes"
  handbook:
    store: "file:./handbook"
  scratch:
    store: "temp:"
```

A configuration that names no workspaces gets one, named after the folder, on `defaultStore`. Each
of these is refused:

```yaml
# invalid: provider none has no sign-in, so it may not listen beyond this computer
server:
  bind: 0.0.0.0
auth:
  provider: none
```

```yaml
# invalid: an unknown key
server:
  host: 127.0.0.1
```

## Reference

### `server`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `server.bind` | `DRAFTMESH_BIND` | `127.0.0.1` | The address to listen on. Loopback addresses are `127.0.0.1`, `::1` and `localhost`; anything else exposes the server and needs sign-in (see [Exposure rules](#exposure-rules)). |
| `server.port` | `DRAFTMESH_PORT` | `4400` | The port, 0 to 65535 (0 takes any free port). `draftmesh start --port` overrides both. |
| `server.publicOrigin` | `DRAFTMESH_PUBLIC_ORIGIN` | none | The address people use to reach the server, as a bare origin such as `https://docs.example.com` (no path, query or fragment). With none, it is `http://<bind>:<port>` once the server is listening. Links the server prints, sign-in cookies and the Host allowlist follow it. |
| `server.webDist` | (none) | none | A folder holding a built web UI (`index.html`). With none, the UI bundled with the package is served; without a UI only the API is served. |
| `server.trustedProxy` | `DRAFTMESH_TRUSTED_PROXY` | `false` | Set `true` only behind a proxy that sets or appends to `X-Forwarded-For`: the sign-in rate limits (builtin password sign-in, password resets, requests to join, the oidc and workos flows, `/cli/token`) then key on the client address that header names instead of the proxy's. The bundled `docker-compose.yml` sets it for Caddy. |
| `server.manageDatastores` | `DRAFTMESH_MANAGE_DATASTORES` | `true` | Lets an owner add and remove datastores in Settings → Storage (see [Datastores added in Settings](#datastores-added-in-settings)). Set `false` to turn that off: datastores already added stay listed and can still be picked for new workspaces. |

### `auth`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `auth.provider` | `DRAFTMESH_AUTH_PROVIDER` | follows the bind | Who signs in: `none`, `builtin`, `oidc` or `workos` (see [Sign-in](#sign-in)). With none named, a loopback bind means `none` and any other bind means `builtin`. |
| `auth.allowRegistration` | `DRAFTMESH_ALLOW_REGISTRATION` | `false` | Lets people ask to join; an owner approves or declines each request (see [Requests to join](#requests-to-join)). Refused with provider `none`. |
| `auth.oidc.issuer` | `DRAFTMESH_OIDC_ISSUER` | (required for `oidc`) | The identity provider's issuer URL; https, or http only for a loopback host. |
| `auth.oidc.clientId` | `DRAFTMESH_OIDC_CLIENT_ID` | (required for `oidc`) | The client id registered with the identity provider. |
| `auth.oidc.clientSecret` | `DRAFTMESH_OIDC_CLIENT_SECRET` | none | The client secret, for a confidential client. Prefer the environment variable to the file. |
| `auth.oidc.scopes` | `DRAFTMESH_OIDC_SCOPES` | `openid email profile` | The scopes to request, as a list or one string separated by spaces or commas. Must include `openid`. |
| `auth.oidc.name` | `DRAFTMESH_OIDC_NAME` | `single sign-on` | The provider name shown on the sign-in button, up to 60 characters. |
| `auth.oidc.requireVerifiedEmail` | `DRAFTMESH_OIDC_REQUIRE_VERIFIED_EMAIL` | `true` | Refuse a sign-in whose email the identity provider has not verified. |
| `auth.oidc.endSessionOnLogout` | `DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT` | `false` | Also end the identity provider's session when someone signs out. |
| `auth.oidc.mcpOAuth` | `DRAFTMESH_OIDC_MCP_OAUTH` | `true` | Let MCP clients sign in to `/mcp` with the identity provider's access tokens, as well as with DraftMesh tokens. |
| `auth.oidc.mcpAudience` | `DRAFTMESH_OIDC_MCP_AUDIENCE` | none | The audience an access token must carry to be accepted on `/mcp`. It must differ from the client id. |
| `auth.workos.clientId` | `DRAFTMESH_WORKOS_CLIENT_ID` | (required for `workos`) | The WorkOS client id. |
| `auth.workos.apiKey` | `DRAFTMESH_WORKOS_API_KEY` | (required for `workos`) | The WorkOS API key. Prefer the environment variable to the file. |
| `auth.workos.authkitDomain` | `DRAFTMESH_WORKOS_AUTHKIT_DOMAIN` | none | The AuthKit host name, such as `example.authkit.app`, without `https://` or a path. |
| `auth.workos.endSessionOnLogout` | `DRAFTMESH_WORKOS_END_SESSION_ON_LOGOUT` | `true` | Also end the WorkOS session when someone signs out. **Try a different account**, shown to someone who isn't a member, always ends it. |
| `auth.workos.name` | `DRAFTMESH_WORKOS_NAME` | `WorkOS` | The provider name shown on the sign-in button, up to 60 characters. |
| `auth.workos.organizationId` | `DRAFTMESH_WORKOS_ORGANIZATION_ID` | none | The WorkOS organization whose people belong on this server, such as `org_example` (see [WorkOS](#workos)). With none, people join by invite. |
| `auth.workos.joinRole` | `DRAFTMESH_WORKOS_JOIN_ROLE` | `commenter` | The role people of that organization join with: `commenter` or `editor`. |

Only the chosen provider's block is read, but the keys of both blocks are checked.

### `email`

With none of these set, the server sends no email. See [Password reset](#password-reset).

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `email.host` | `DRAFTMESH_EMAIL_HOST` | (required for email) | The SMTP server's host name, such as `smtp.example.com`. |
| `email.from` | `DRAFTMESH_EMAIL_FROM` | (required for email) | The sender: `docs@example.com`, or `Docs <docs@example.com>` to show a name. The SMTP server must let you send as it. |
| `email.security` | `DRAFTMESH_EMAIL_SECURITY` | `starttls` | `starttls` upgrades to an encrypted connection and refuses a server that can't. `tls` is encrypted from the start. `none` is plain text, for a relay on your own network. |
| `email.port` | `DRAFTMESH_EMAIL_PORT` | follows `email.security` | 587 for `starttls`, 465 for `tls`, 25 for `none`. |
| `email.username` | `DRAFTMESH_EMAIL_USERNAME` | none | The SMTP account, if the server wants one. |
| `email.password` | `DRAFTMESH_EMAIL_PASSWORD` | none | Its password. Prefer the environment variable to the file. Refused with `email.security: none`, unless the SMTP server is on this computer. |

### `meta`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `meta.url` | `DRAFTMESH_META_URL` | `sqlite:./.draftmesh/meta.db` | Where members, sessions, tokens and agents are kept: `sqlite:<path>` (a relative path resolves against the config file's folder) or `sqlite::memory:` (lost when the server stops). |

### `defaultStore`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `defaultStore` | `DRAFTMESH_STORE` | `file:.` | A [store URL](#store-urls). It holds the implicit workspace when the file names no `workspaces`. Workspaces created while the server runs, and listed workspaces with no `store`, go in their own hidden folder under it, `.draftmesh/workspaces/<id>` (for a folder, an s3 prefix or a GitHub directory). A store that holds many workspaces at one URL (`temp:`, `temp:<label>`, `postgres:`) or that contains `{id}` is used as written. |

### `workspaces`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `workspaces.<name>.store` | `DRAFTMESH_WORKSPACE_<NAME>_STORE` | the `defaultStore` rule above | A mapping of workspace name (1 to 120 characters) to its [store URL](#store-urls). Names may not differ only by case, and two workspaces may not share a location or sit one inside the other's folder. |

In the environment variable, `<NAME>` is the workspace name upper-cased with every run of characters
other than `A-Z` and `0-9` replaced by `_`: for the workspace `team-handbook`, `<NAME>` is
`TEAM_HANDBOOK`.

### `maxDocumentBytes`

| Key | Environment variable | Default | Meaning |
|---|---|---|---|
| `maxDocumentBytes` | (none) | `5000000` | The largest document, in bytes, the server accepts. |

## Store URLs

A store URL says where a workspace's documents live.

| Form | Example | Meaning |
|---|---|---|
| `file:<path>` | `file:./notes` | A folder of real `.md` files, relative to the config file's folder. |
| `file:///<absolute path>` | `file:///srv/docs` | The same, with an absolute path. |
| `temp:` | `temp:` | Kept in memory; lost when the server stops. Holds many workspaces. |
| `temp:<label>` | `temp:demo` | The same, with a label (1 to 40 characters of `a-z`, `0-9` and `-`). |
| `temp:/<path>` | `temp:/scratch` | A folder under this user's temporary directory; not kept. |
| `s3://<bucket>[/<prefix>]` | `s3://team-docs/drafts?endpoint=https://s3.example.com&region=eu-west-1&forcePathStyle=true` | An S3 bucket, or an S3-compatible service through `endpoint`. Options: `endpoint`, `region`, `forcePathStyle`, `mirror`. Credentials come from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or the AWS SDK's usual sources; `DRAFTMESH_S3_ENDPOINT` sets a default endpoint. |
| `github://<owner>/<repo>[/<dir>][#<branch>]` | `github://example/handbook/docs#main?tokenEnv=HANDBOOK_TOKEN` | A directory of a GitHub repository. The token is read from the variable `tokenEnv` names (and only from it, when one is named); otherwise from `DRAFTMESH_GITHUB_TOKEN`, else `GITHUB_TOKEN`; it needs write access to the repository contents. `apiUrl` points at GitHub Enterprise. `github:owner/repo` works too. |
| `postgres://…` | `postgres://draftmesh@db.example.com:5432/draftmesh?encryption=local` | A Postgres database; holds many workspaces. `postgresql://` works too. `encryption` is `none`, `local` (with a key in `DRAFTMESH_STORE_KEY`: 32 random bytes, base64) or `kms` (with `kmsKeyArn`). |
| `postgres:` | `postgres:` | The same, with the connection string taken from `DRAFTMESH_POSTGRES_URL`, so the password stays out of the file. |

- **`{id}` template.** A folder path, an s3 prefix or a GitHub directory may contain `{id}` as a
  whole path segment, such as `file:./workspaces/{id}`. Each workspace gets its id there. Postgres
  stores take no template.
- **Per-workspace override.** `DRAFTMESH_WORKSPACE_<NAME>_STORE` replaces one listed workspace's store
  without editing the file.
- **Optional packages.** The S3 and Postgres stores need a package that is not installed with
  DraftMesh. Install it beside DraftMesh:

  | Feature | Install |
  |---|---|
  | `s3://` stores | `npm i -g @aws-sdk/client-s3` |
  | `postgres://` and `postgres:` stores | `npm i -g pg` |
  | `auth.provider workos` | `npm i -g @workos-inc/node` |
  | PDF export | `npm i -g pdfkit` |

  Without the package, the feature that needs it fails with an error that names the package. The
  container image already includes `pdfkit` and `@workos-inc/node`, and none of the others.

## Datastores added in Settings

Besides `defaultStore`, an owner can add named datastores while the server runs, in Settings →
Storage: a name and a [store URL](#store-urls). Creating a workspace can then pick one; no restart is
needed. A workspace created on a datastore gets its store by the same rule as `defaultStore`: its own
hidden folder under the datastore, or the store as written when it holds many workspaces. Removing a datastore leaves the workspaces already created on it working.

The list is kept in the meta database, store URLs included, so a password inside a `postgres://` URL
is stored there; use `postgres:` to keep it in `DRAFTMESH_POSTGRES_URL` instead. S3 credentials and
GitHub tokens still come from the server's environment. Store URLs are never shown back: Settings
shows only each datastore's kind and a short label.

A datastore added in Settings is typed by an owner, not by whoever runs the server, so it is narrower
than a store in the config file: it cannot use the `{id}` template, and a GitHub datastore cannot set
`apiUrl` or `tokenEnv` (it uses github.com and `DRAFTMESH_GITHUB_TOKEN`, else `GITHUB_TOKEN`). A `postgres://` URL typed there must carry its own password, so the
server never offers its `PGPASSWORD` to a host an owner names. It can
still point the server at any folder it can reach, any S3 `endpoint` and any Postgres host. To keep
storage to what the config file names, set `server.manageDatastores` to `false`.

## Sign-in

- **`none`.** No sign-in: whoever reaches the server is its owner. It is allowed only on a loopback
  bind and is refused on any other.
- **`builtin`.** Email and password accounts kept in the meta database. On first start the server
  prints a one-time setup link to the terminal; open it to create the owner account, then invite
  others. On a non-loopback bind, `server.publicOrigin` must be `https://…`, or `http://` on this
  computer (`http://localhost:4400`, `http://127.0.0.1:4400`). Session cookies are `HttpOnly` and are
  marked `Secure` (with the `__Host-` prefix) when the public origin is https.
- **The default follows the bind.** With no provider named, a loopback bind uses `none` and any other
  bind uses `builtin`. A provider you name, even `none`, always wins.
- **`oidc`.** Sign-in through any OpenID Connect identity provider, configured under `auth.oidc`.
  Register `<publicOrigin>/auth/callback` as the redirect URI. There are steps for
  [Microsoft Entra ID](#microsoft-entra-id), [Okta](#okta), [Google Workspace](#google-workspace) and
  [Keycloak](#keycloak).
- **`workos`.** Sign-in through WorkOS, configured under `auth.workos`, with the optional package
  `@workos-inc/node` installed. See [WorkOS](#workos).
- On a non-loopback bind, `oidc` and `workos` need an https `server.publicOrigin`.

```yaml
# env: DRAFTMESH_OIDC_CLIENT_SECRET=example-secret
server:
  bind: 0.0.0.0
  publicOrigin: "https://docs.example.com"
auth:
  provider: oidc
  oidc:
    issuer: "https://id.example.com"
    clientId: draftmesh
```

The provider must vouch for people's email addresses, because that is how DraftMesh matches someone to
an invite or an existing account. Most say so with the claim `email_verified`, in the ID token or from
their userinfo endpoint. People join by invite, by [asking to join](#requests-to-join), or through
[directory sync](#directory-sync). Without directory sync, DraftMesh does not hear about it when somebody
leaves the company: they can't sign in again, but stay signed in and keep their tokens until an owner
disables them under **Settings** → **Members**.

**Using another account.** After signing out, or when DraftMesh turns an account away, signing in again
asks the provider which account to use, even if it still has a session. Keycloak asks for the same
person's password; **Restart login** beside the name takes another account.

**Moving a running server from `builtin`.** Passwords stop working. Someone keeps their account when the
provider vouches for the same email address they have in DraftMesh, so check the owner's address before you
switch. To go back, set the provider to `builtin` again: the passwords are still there.

#### Microsoft Entra ID

In the [Microsoft Entra admin center](https://entra.microsoft.com):

1. Under **App registrations**, register an application for accounts in your organization only. Add
   `<publicOrigin>/auth/callback` as a redirect URI of the type **Web**.
2. Copy the application (client) ID and the directory (tenant) ID from **Overview**.
3. Under **Certificates & secrets**, create a client secret and copy its value. It expires: sign-in stops
   until you replace it.
4. Under **Manifest**, set `optionalClaims` as below and save. Microsoft sends no `email_verified`;
   `xms_edov` takes its place, and without it nobody can join. You can ignore a warning that the claim is
   not known.

```json
"optionalClaims": {
  "idToken": [{ "name": "email" }, { "name": "xms_edov" }],
  "accessToken": [],
  "saml2Token": []
}
```

```yaml
# env: DRAFTMESH_OIDC_CLIENT_SECRET=example-secret
auth:
  provider: oidc
  oidc:
    issuer: "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0"
    clientId: 66666666-7777-8888-9999-000000000000
    name: Microsoft
```

The issuer holds the tenant ID. A domain name, `common` or `organizations` in its place is refused. Each
person needs an email address in Entra ID, on a domain the organization has verified there.

#### Okta

In the Okta admin console, create an app integration of the type **OIDC**, **Web Application**, with
`<publicOrigin>/auth/callback` as the sign-in redirect URI, and assign the people who may use it. The issuer
is your Okta address without `-admin`, such as `https://example.okta.com`, with nothing after it.

#### Google Workspace

In the Google Cloud console, set the **Audience** to **Internal**, so that only your organization can sign
in, and create a client of the type **Web application** with `<publicOrigin>/auth/callback` as an authorized
redirect URI. The issuer is `https://accounts.google.com`.

#### Keycloak

In your realm, create an OpenID Connect client with `<publicOrigin>/auth/callback` as a valid redirect URI.
Turn on **Client authentication** to get a client secret. The issuer is the realm's address, such as
`https://id.example.com/realms/example`. Each person needs **Email verified** turned on.

#### Directory sync

With `oidc` sign-in, your company's directory can add people to DraftMesh and take their access away when
they leave. It sends each change over SCIM 2.0, which Microsoft Entra ID and Okta can both do. Google
Workspace syncs only to the apps in Google's own catalog, so remove people in DraftMesh yourself there. With
[WorkOS](#workos), access follows the organization there and none of this is needed.

An owner turns it on under **Settings** → **Members** → **Directory sync**, chooses the role people join
with, and copies the address (`<publicOrigin>/scim/v2`) and the token. The token is shown once, and opens
only this address. The directory must be able to reach the server.

- **Microsoft Entra ID.** Under **Enterprise apps**, create your own application and choose the option for
  one you don't find in the gallery. This is a second application, beside the one people sign in with. Under
  **Provisioning**, enter the address as the **Tenant URL** and the token as the **Secret token**, and test
  the connection. Turn off the mapping for groups, assign the people who may use DraftMesh, and start
  provisioning. Entra ID sends changes about every 40 minutes; **Provision on demand** sends one at once.
- **Okta.** SCIM needs an app integration that offers it, and one made for OIDC may not. If yours has no
  **Provisioning** tab, add a second app from the catalog, such as **SCIM 2.0 Test App (OAuth Bearer
  Token)**. Enter the address and the token there, turn on creating, updating and deactivating users, and
  assign the same people to both.

What happens then:

- Somebody assigned in the directory becomes a member and can sign in without an invite. Someone who is a
  member already, matched by email address, keeps their role. An open invite for the address sets the role
  of a new member.
- Somebody turned off or removed there is disabled here at once: they are signed out, and their tokens,
  connected apps and agents stop working. They are enabled again when the directory brings them back;
  their agents and tokens are not.
- An owner's own decisions stand: the directory does not enable someone an owner disabled, or change roles.
  It never disables the last owner, and reports an error instead.
- People the directory never sent, such as invited guests, are left alone.
- DraftMesh keeps the person's name, email addresses and the directory's identifiers, and drops everything
  else it is sent. Groups are not synced.

Turning directory sync off changes nobody's access.

### WorkOS

[WorkOS](https://workos.com/docs/authkit) connects a company's own sign-in (SAML or OpenID Connect) and
its directory (SCIM) to DraftMesh. [workos.md](workos.md) is a guide to setting it up, with
recommendations for the API key. In the WorkOS dashboard (the [desktop app](deployment.md#deploy-with-the-desktop-app)
adds the addresses of step 1 and the resource indicator below for you):

1. Under **Redirects**, add `<publicOrigin>/auth/callback` as a redirect URI and
   `<publicOrigin>/auth/login?signed_out=1` as a sign-out redirect.
2. Copy the client ID and an API key of the same application.
3. Create an organization for the company, with its email domain verified, and set up its SSO connection
   and directory there. Copy the organization's ID.

```yaml
# env: DRAFTMESH_WORKOS_API_KEY=example-api-key
server:
  bind: 0.0.0.0
  publicOrigin: "https://docs.example.com"
auth:
  provider: workos
  workos:
    clientId: client_example
    organizationId: org_example
    joinRole: editor
```

With an `organizationId`, membership of that WorkOS organization decides who has access:

- Its active members can sign in without an invite. They join with `joinRole`; owners change roles in
  **Settings** → **Members**, and WorkOS roles are not used. An open invite for someone's address wins
  over `joinRole`.
- DraftMesh asks WorkOS about once a minute. New people appear in DraftMesh before they first sign in,
  so others can mention them.
- Someone deactivated in the directory, or removed from the organization, is disabled: they are signed
  out, and their personal tokens and their agents stop working. If they come back, they can sign in
  again, but need new tokens and agents.
- It leaves alone people who were never in the organization, anyone an owner disabled or enabled by
  hand, and the last owner.
- When WorkOS can't be reached, nobody is changed, and nobody new can sign in.
- Deleting a directory in WorkOS does not remove its people from the organization. Deactivate them first.

To let AI tools sign in through WorkOS as well, set `authkitDomain`. In WorkOS, turn on client
registration for MCP and add `<publicOrigin>/mcp` as a resource indicator.

**Moving a running server from `builtin`.** Passwords stop working. Someone keeps their account when
WorkOS has verified the same email address they have in DraftMesh, so check the owner's address before
you switch. To go back, set the provider to `builtin` again: the passwords are still there.

AI tools people connected by approving them in DraftMesh stop working at the switch, and each person
connects theirs again through WorkOS, which needs `authkitDomain`. Without it, tools need an agent's
token. Agent and personal tokens keep working. Apps connected through WorkOS are not listed under
**Connected apps**; end their access in WorkOS, or disable the member in DraftMesh.

### Password reset

With `builtin` sign-in and [`email`](#email) set up, the sign-in page has a **Forgot your password?** link.
Someone types their email address, gets a link, and chooses a new password. Without `email` there is no
such link.

```yaml
# env: DRAFTMESH_EMAIL_PASSWORD=example-password
server:
  bind: 0.0.0.0
  publicOrigin: "https://docs.example.com"
auth:
  provider: builtin
email:
  host: smtp.example.com
  username: docs@example.com
  from: "Docs <docs@example.com>"
```

- A link works once, for one hour. A person can have three unused links at a time; asking for more sends
  nothing until one expires.
- Choosing a new password signs the person out of every browser, and they get an email saying it changed.
  Personal tokens, agents and connected apps keep working.
- The page answers the same whether or not an address has an account. When someone says no email came, look
  at the server's log, which names a failed send without the address.
- When the server starts, it checks that it can reach and sign in to the SMTP server, and logs what is wrong.

DigitalOcean [blocks ports 25, 465 and 587](https://docs.digitalocean.com/support/why-is-smtp-blocked/) on
Droplets. There, use an email service that also takes `starttls` on another port, often 2525, and set
`email.port` to it. Amazon SES takes 2587; [amazon-ses.md](amazon-ses.md) has its setup from start to finish.

### Requests to join

By default the only way in is an invite from an owner. Set `auth.allowRegistration: true` to also let
people ask to join:

- With `builtin`, the sign-in page links to a form at `/auth/register`.
- With `oidc` and `workos`, someone who signs in without an invite becomes a request. The provider must
  have verified their email, unless `auth.oidc.requireVerifiedEmail` is `false`.

Nobody gets in until an owner approves the request in **Settings** → **Members** and picks a role, editor
or commenter. DraftMesh sends no email about requests, so owners need to look there, and need to tell the person once
they are approved.

Each request has a code, such as `K7QF-3MXD`, which the person sees when they ask. With `builtin`, anyone
can type anyone's email address, so ask the person for their code and approve only the request that shows
the same one. Two requests can carry the same address; approving one deletes the others.

A declined request is deleted, and the person can ask again. A request nobody decides expires after 30
days. At most 200 can wait at once; beyond that new ones are dropped. The `builtin` form does not say so,
because that would reveal who has an account. If a person's code is not in the list, check whether they
are already a member; if not, decline requests you don't want and ask them to send theirs again. Turning
the setting off stops new requests; the ones already waiting can still be decided.

```yaml
server:
  bind: 0.0.0.0
  publicOrigin: "https://docs.example.com"
auth:
  provider: builtin
  allowRegistration: true
```

## Exposure rules

- **A non-loopback bind needs sign-in.** `auth.provider none` on any bind other than `127.0.0.1`,
  `::1` or `localhost` stops the server with a configuration error.
- **The Host allowlist.** Every request's `Host` must name `127.0.0.1`, `localhost`, `[::1]` or the
  host of `server.publicOrigin`; anything else gets `421 Misdirected Request`. This blocks DNS
  rebinding: reach the server by one of those names, not by another name or address for the machine.
- **`/mcp` always needs a token.** The MCP endpoint ignores cookies, under every provider. Agents send
  an agent or personal DraftMesh token as a bearer token. An app a person connected sends an OAuth
  access token: DraftMesh's own with `builtin` and `none`, the identity provider's with `workos` and
  `auth.workos.authkitDomain`, or `oidc` and `auth.oidc.mcpOAuth`. [agents.md](agents.md) describes both.

## Running in a container

The image's defaults (from the `Dockerfile`):

| Variable | Value |
|---|---|
| `DRAFTMESH_BIND` | `0.0.0.0` |
| `DRAFTMESH_PORT` | `4400` |
| `DRAFTMESH_PUBLIC_ORIGIN` | `http://localhost:4400` |
| `DRAFTMESH_STORE` | `file:/data` |

No provider is named, so the non-loopback bind means `builtin` sign-in. The working directory is
`/data`, so the meta database lives on the volume too, at `/data/.draftmesh/meta.db`.

```sh
docker run -p 127.0.0.1:4400:4400 -v "$PWD:/data" ghcr.io/gordolabs/draftmesh_oss
```

- Publish the port on `127.0.0.1` as above: the image's public origin is http on this computer.
- On Linux, add `--user "$(id -u):$(id -g)"` so files written to the bind mount belong to you.
- If the published port is not 4400, set `DRAFTMESH_PUBLIC_ORIGIN` to match, for example
  `-p 127.0.0.1:8080:4400 -e DRAFTMESH_PUBLIC_ORIGIN=http://localhost:8080`.
- Read the one-time setup link with `docker logs`.

**A team server** uses `docker-compose.yml` and `Caddyfile`: Caddy terminates TLS for your domain and
DraftMesh is reachable only through it. Point a DNS name at the machine, then:

```sh
DRAFTMESH_DOMAIN=docs.example.com docker compose up -d
docker compose logs draftmesh
```

The compose file sets `DRAFTMESH_PUBLIC_ORIGIN` to `https://` plus `DRAFTMESH_DOMAIN`, and
`DRAFTMESH_VERSION` picks the image tag (default `latest`). Documents and the meta database live on
the `draftmesh-data` volume.

**On a cloud server**, [`deploy/terraform`](../deploy/terraform/README.md) holds Terraform that
creates the machine and starts this same team server on it: one configuration each for AWS, Google
Cloud and DigitalOcean, and one that sets up a Linux server you already have over SSH.

## `draftmesh start`

```sh
draftmesh start
draftmesh start --config ./team.yml --port 8080
```

- `--config <path>` names the config file (instead of `DRAFTMESH_CONFIG` or `draftmesh.config.yml`).
- `--port <0-65535>` overrides `server.port` and `DRAFTMESH_PORT`.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Stopped cleanly (SIGINT or SIGTERM). |
| 1 | An unexpected failure; the message carries the details. |
| 2 | Something for the operator to fix: a bad argument, the config file, a store URL, an unavailable store, the meta database, or a missing optional package. The message says what to change. |
