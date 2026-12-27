# DraftMesh

DraftMesh is a markdown workspace where people and AI agents read, comment, suggest and approve.
Your documents stay ordinary `.md` files: DraftMesh serves a folder (or another store) through a web
editor, keeps review threads beside the text, and gives agents the same door through MCP.

![The DraftMesh editor (placeholder)](docs/images/editor-placeholder.svg)

## Install

| | Command | What you get |
|---|---|---|
| Try it | `npx draftmesh start` | Serves the current folder at http://127.0.0.1:4400, no sign-in, local folder store. |
| Keep it | `npm i -g draftmesh` then `draftmesh init` | Writes `draftmesh.config.yml` after three questions: where documents live, who signs in, which port. |
| Container | `docker run -p 4400:4400 -v "$PWD:/data" ghcr.io/gordolabs/draftmesh_oss` | Same host, folder store on the mounted volume, builtin sign-in because the bind is not loopback. |
| Team server | [`docker-compose.yml`](docker-compose.yml) in this repo | Host plus Caddy for TLS. No database service; SQLite on the volume. |
| A cloud server | [`deploy/terraform`](deploy/terraform/README.md) | Terraform for the team server on AWS, Google Cloud, DigitalOcean or a Linux server you already have. |
| A cloud server, without a command line | [The desktop app](docs/deployment.md#deploy-with-the-desktop-app), from source for now | A window that asks for the settings and sets up the same server for you. |
| Throwaway | `DRAFTMESH_STORE=temp: draftmesh start` | Documents are held in memory and lost when the server stops, for previews and demos. |

Needs Node ≥ 24.11.

- **The image.** `ghcr.io/gordolabs/draftmesh_oss` runs on x86-64 and ARM computers. `latest` is the newest
  release; use a version tag such as `:1.0.0` on a server you keep. To build it from this repo instead:

  ```sh
  docker build -t ghcr.io/gordolabs/draftmesh_oss .
  ```

- **Container safety.** On a shared network, publish on loopback only with
  `-p 127.0.0.1:4400:4400`. For a team, use the compose file, which adds TLS; its header comment lists
  the steps. On Linux bind mounts, add `--user "$(id -u):$(id -g)"` so the files written to the
  mount belong to you.
- **First run.** With sign-in on, the server prints a one-time setup link in its terminal (use
  `docker logs` for the container). Open it to create the owner account.

Configuration: [docs/configuration.md](docs/configuration.md).

## Connect an AI tool

In the web app, open **Settings** → **Agents** → **Connect an AI tool**, pick Claude, ChatGPT, Cursor, VS
Code or another tool, and follow its steps. You give the tool this server's address and approve it in
your browser, with no token to copy. Claude and ChatGPT connect from the internet, so they need a server
with a public `https` address.

To give a tool its own name and role instead of yours, add an agent.
`draftmesh agent add <name>` creates a Collaborator agent and prints the line to paste into your
agent's MCP setup. Run it in the folder the server runs in. For the default install it looks like
this:

```sh
claude mcp add --transport http draftmesh http://127.0.0.1:4400/mcp --header 'Authorization: Bearer dm_agt_…'
```

The token is shown once. `--role reader` or `--role reviewer` gives the agent a narrower role than
Collaborator; [docs/agents.md](docs/agents.md) describes each.

`/mcp` always needs a token, even on loopback: a server with no sign-in still refuses an MCP client
that does not present one. Approving a tool in the browser gives it one.

More in [docs/agents.md](docs/agents.md), and a runnable client in
[examples/mcp-agent/](examples/mcp-agent/).

## Commands

`draftmesh help` prints the full usage. The commands:

| Command | What it does |
|---|---|
| `draftmesh start` | Runs the server in this folder, from `draftmesh.config.yml` or the defaults. |
| `draftmesh init` | Writes `draftmesh.config.yml` for this folder. |
| `draftmesh agent` | Adds an agent and prints its MCP connection command. |
| `draftmesh login` | Signs this CLI in to a DraftMesh server by approving it in a browser. |
| `draftmesh logout` | Revokes the token `draftmesh login` stored, and forgets it. |
| `draftmesh whoami` | Shows which server this CLI talks to, and who it acts as there. |
| `draftmesh ws` | Lists workspaces, reads a workspace's map, exports or imports a workspace as a zip. |
| `draftmesh doc` | Lists, reads, searches, saves, suggests, approves, renames and restores documents. |
| `draftmesh marker` | Adds, asks, answers and replies to review markers, and requests sign-off. |
| `draftmesh decide` | Accepts or rejects a suggestion. |

## Optional features

The `draftmesh` package installs nothing beyond itself. Each of these features needs one more
package, installed beside it:

| Feature | Install |
|---|---|
| The Postgres store (`postgres://` store URLs) | `npm i -g pg` |
| The S3 store (`s3://` store URLs) | `npm i -g @aws-sdk/client-s3` |
| WorkOS sign-in (see [configuration](docs/configuration.md)) | `npm i -g @workos-inc/node` |
| PDF export | `npm i -g pdfkit` |

PDF export needs `pdfkit`. The container image already includes the last two packages in the table.

## Documentation

- [docs/README.md](docs/README.md): the index.
- [docs/configuration.md](docs/configuration.md): `draftmesh.config.yml`, environment variables,
  stores and sign-in.
- [docs/deployment.md](docs/deployment.md): deploying with the desktop app or
  with Terraform, environments, and CI.
- [docs/agents.md](docs/agents.md): agents, roles, tokens and the MCP door.
- [docs/adapters.md](docs/adapters.md): the stores documents can live in.

## Build from source

The repo is a pnpm workspace. With Node ≥ 24.11 and pnpm 10 (the version `packageManager` in
`package.json` names):

```sh
pnpm install
pnpm build:package
```

`pnpm build:package` builds the web app and then the `draftmesh` package into `apps/daemon/dist/`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Report security issues to support@draftmesh.com. See [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
