# Security policy

## Reporting a vulnerability

Email **support@draftmesh.com** with "security" in the subject line. Do not open a public issue,
pull request or discussion for a vulnerability.

Please include:

- the version you are running (`draftmesh --version`);
- your configuration (`draftmesh.config.yml` and any `DRAFTMESH_*` variables), with every secret,
  token and password redacted;
- the steps to reproduce, and what you expected to happen instead.

## What happens next

We aim to acknowledge reports within 5 working days. We will keep you informed while we
investigate and tell you when a fix is released. There is no bug bounty.

## Supported versions

Security fixes land in the latest minor release of the current major version. Please reproduce
against it before reporting.

## Security model notes

These describe how a DraftMesh server is meant to behave; a way around any of them is in scope.

- **`/mcp` always needs a token.** Every request to the MCP endpoint must carry a valid DraftMesh
  bearer token (or, when MCP OAuth is enabled, a valid access token). Session cookies are ignored
  there.
- **Host and Origin allowlists.** The server answers only requests whose `Host` is a loopback name
  or the configured public origin's host, and refuses state-changing browser requests whose
  `Origin` does not match. This blocks DNS rebinding and cross-site writes.
- **The `none` sign-in provider is loopback-only.** `auth.provider none` has no sign-in, so the
  server refuses to start with it on a non-loopback `server.bind`.
- **The first-run setup link stays on the server.** With the `builtin` provider, the one-time link
  that creates the owner account is printed only to the server's terminal output.
- **Tokens are shown once and stored hashed.** Agent tokens and personal access tokens are
  displayed once when created; the server keeps only their SHA-256 hash.

## Out of scope

- Exposure you configure yourself, such as publishing a server's port through a proxy that
  rewrites `Host`, or sharing a token. Note that binding to a non-loopback address without
  sign-in is not possible: the configuration loader refuses it.
- Denial of service through volume, social engineering and physical attacks.
- Vulnerabilities in third-party dependencies with no DraftMesh-specific impact; report those
  upstream.
