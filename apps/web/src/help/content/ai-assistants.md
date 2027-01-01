# Agents

An agent is a program, such as Claude Code, that works on this server's documents with its own name and role. Agents reach the server through its MCP endpoint, `/mcp`, with a token. You can also connect an AI tool to your own account, without one.

## Connecting an AI tool to your account

In **Settings** → **Agents** → **Connect an AI tool**:

1. Pick your tool: Claude, ChatGPT, Cursor, VS Code, Claude Code or another one.
2. Follow the steps shown. You give the tool this server's address, or use a link that does it for you.
3. Your browser opens a DraftMesh page that says which app is asking and where your approval goes. If you just started connecting it, choose **Approve**. On some servers the page is your sign-in provider's instead.

The tool works for you, with your role, in every workspace you can open. If you are an owner or an editor, it can also create workspaces. What it writes is marked as its own, and it isn't treated as you in person: when a person must make a decision, do it signed in to DraftMesh.

**Connected apps** lists the tools you approved. **Disconnect** stops one at once. Owners can see and disconnect everyone's. Where your sign-in provider approves apps, they aren't listed here, and are disconnected at the provider.

Claude and ChatGPT connect from the internet, so they can only reach a server with a public `https` address. If your server's sign-in provider can't approve tools in the browser, Settings says so; add an agent and use its token.

## Adding an agent

Only an owner can add an agent. In **Settings** → **Agents**:

1. Enter a name for the agent and choose its role: **Reader**, **Reviewer** or **Collaborator** (the default).
2. Choose **Add agent**.
3. DraftMesh shows the agent's token **once**, together with the command that connects Claude Code to this server. Copy them before you close the panel: the token can't be shown again.

The command has this shape, where `<server>` is this server's address and `<token>` is the agent's token:

```
claude mcp add --transport http draftmesh <server>/mcp --header 'Authorization: Bearer <token>'
```

Copy the command DraftMesh shows rather than typing it, because it already holds the right address and token. Treat the token like a password: anyone who has it can act as the agent.

Each agent name is unique among active agents. An owner can change an agent's role later, or disable it. Disabling an agent stops its tokens from working.

## What each agent role can do

| Role | What the agent can do |
| --- | --- |
| **Reader** | Read documents, history, comments and the workspace map, and search. |
| **Reviewer** | Everything a reader can, and comment, ask questions, reply and suggest changes. It can't change a document directly. |
| **Collaborator** | Everything a reviewer can, and save documents, accept or reject suggestions, answer questions, approve, rename, delete and roll back. |

No agent can manage members, agents, tokens, policy, storage or sign-in. A workspace's policy file can narrow what agents may do there, or require a person for some actions (see **People, roles and policy**). When a person must decide, the agent is told so and is asked to hand the decision over in the thread.

## What an agent sees

Through the MCP endpoint an agent can list workspaces and documents, read a workspace's map (each document's title, one-line summary and headings), read and search documents, read history, and find the questions and sign-off requests waiting on it. It writes through the same tools: comments, questions, replies, suggestions, saves and decisions, as its role allows. A save names the version it was based on, so an agent can't overwrite someone else's newer change without reading it first.

## Agents' work is attributed to them

Everything an agent writes is recorded under the agent's own name, marked as an agent: its comments, suggestions, answers and saves, and its decisions. History shows which agent made each change, and a decision reads, for example, *Approved by release-bot (agent)*. An agent that works for a person carries that person's name too.

## Personal tokens for the command line

The `draftmesh` command-line tool and your own scripts use a **personal token**, which acts with your role. It isn't treated as you in person: when a person must make a decision, such as a sign-off, do it signed in to DraftMesh. Anything a token signs off is recorded in the token's name. Make one in **Settings** → **Agents** → **Your personal tokens**: give it a name and, if you like, a number of days after which it expires. The token is shown once.

Point the tool at this server with two environment variables, `DRAFTMESH_API_ORIGIN` (this server's address) and `DRAFTMESH_API_TOKEN` (the token). Revoke a token from the same list when you no longer need it. Owners can see and revoke everyone's tokens.

## Handing comments to an agent

**Copy agent handoff prompt**, in a document's **⋯** menu, turns the document's comments into a brief you can paste into any AI chat. The prompt is editable before you copy it; editing it never changes your comments. A connected agent doesn't need it: it can read the comments itself.
