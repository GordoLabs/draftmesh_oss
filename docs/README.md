# DraftMesh documentation

Start with the [project README](../README.md) for installing and running DraftMesh.

- [configuration.md](configuration.md): `draftmesh.config.yml` and the environment variables that
  override it. Read it before you run a server for more than one person.
- [deployment.md](deployment.md): putting a server on a cloud or on your own Linux machine with the
  desktop app or with Terraform, separate staging and production environments, and deploying from CI.
  Read it when a team will use your server.
- [amazon-ses.md](amazon-ses.md): sending email through Amazon SES, from verifying your domain to trying it.
- [workos.md](workos.md): setting up WorkOS sign-in, and creating, storing and replacing its API key.
  Read it before you choose WorkOS as the sign-in.
- [agents.md](agents.md): connecting AI tools, adding agents, and their roles and tokens.
  Read it before you hand an agent access to your documents.
- [adapters.md](adapters.md): the stores a workspace's documents can live in.
  Read it when your documents should live somewhere other than a local folder.
- [../examples/mcp-agent/](../examples/mcp-agent/): a small MCP client that connects to a server with
  an agent token. Run it to check that an agent can reach your documents.
