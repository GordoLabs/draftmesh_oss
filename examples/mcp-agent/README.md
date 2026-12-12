# Example: a minimal MCP agent

A small agent that connects to a DraftMesh server over MCP (`/mcp`) with an agent token, reads one
document, and leaves a comment on every line that starts with `TODO` (a `- TODO …` or `* TODO …` list
item counts too):

> Is this TODO still open? (left by the mcp-agent example)

It uses four MCP tools: `list_workspaces`, `list_docs`, `read_doc` and `add_comment`. The whole agent
is [`agent.mjs`](agent.mjs), about a hundred commented lines.

## Run it

In the folder that holds your Markdown files, start DraftMesh and add an agent:

```
npx draftmesh start
draftmesh agent add todo-bot
```

`draftmesh agent add` prints a connection line that contains the agent's `dm_agt_…` token. The token
is shown once. Then, in this folder:

```
npm install
DRAFTMESH_AGENT_TOKEN=dm_agt_… node agent.mjs <workspace> <file.md>
```

- `<workspace>` is the workspace's name (by default, the name of the folder you started DraftMesh in)
  or its id.
- `<file.md>` is optional; without it the agent picks the first `.md` document in the workspace.
- `DRAFTMESH_MCP_URL` sets the server's MCP address. The default is `http://127.0.0.1:4400/mcp`.

## Notes

- `/mcp` always needs a token, even on loopback. A missing or wrong token is refused.
- The agent acts with the **Collaborator** role by default, which lets it read and comment. Its
  comments are attributed to it as an agent. `draftmesh agent add <name> --role reader|reviewer|collaborator`
  picks another role.
- A line that repeats an earlier TODO line word for word is skipped: a comment anchors to a quote of
  the text, and the first occurrence already has one.

See [`../../docs/agents.md`](../../docs/agents.md) for connecting agents to DraftMesh.
