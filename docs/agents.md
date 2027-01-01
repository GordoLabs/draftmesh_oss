# Agents

An agent is an AI assistant (or a script) that works on your documents through the server's MCP
endpoint, `/mcp`. Every agent has a name, a role and its own token. It reads, comments, suggests,
edits and decides under the same rules as a person, and every change it makes is recorded as the
agent's, for the person it works for.

This page covers connecting an AI tool to your own account, adding an agent, what each role allows, the workspace policy file, how to
require that a person (not an agent) makes a decision, and how decisions are attributed.

## Connecting an AI tool to your account

Anyone who can sign in can connect a tool such as Claude, ChatGPT, Cursor or VS Code without a token or
a terminal. In **Settings** → **Agents** → **Connect an AI tool**, pick the tool and follow its steps:
you give the tool the server's address, which ends in `/mcp`, and your browser opens a DraftMesh page
that asks you to approve it.

The tool then acts for you, with your role, in every workspace you can open. If you are an owner or an
editor, it can also create workspaces. It doesn't count as you
where a person must decide: see [Personal tokens and connected apps](#personal-tokens-and-connected-apps).
To give a tool a narrower role than yours, or a name of its own, [add an agent](#adding-an-agent) instead.

**Before you approve**, check where the page says the approval goes. The name an app shows is its own
claim; the site is not. Approve only what you just started connecting.

**Disconnecting.** **Settings** → **Agents** → **Connected apps** lists your apps, and owners can see and
disconnect everyone's. Disconnecting works at once. Disabling a member disconnects their apps too. An app
you don't use for 90 days has to be approved again.

**What the server needs.** Claude (web, desktop and phone) and ChatGPT connect from the internet, so the
server needs a public `https` address on the standard port, set as `server.publicOrigin`. Tools that run on
your computer, such as Cursor, VS Code and Claude Code, only need to open the address themselves, so
`http://127.0.0.1:4400/mcp` works for them. The steps for each tool were checked against its
documentation in December 2026; menus in those products change.

**Which sign-in providers.** With `builtin` and `none`, DraftMesh approves apps itself, as above. With
`oidc` and `workos`, the identity provider does it, when it supports registering apps (see
[configuration.md](configuration.md)). Keycloak can; Microsoft Entra ID, Okta and Google don't let apps
register themselves. There, Settings says so, and tools need an agent's token.
Apps the provider approved are not under **Connected apps**: disconnect them at the provider.

For developers: `/mcp` follows the MCP authorization specification. An unauthenticated call gets a `401`
that names the discovery document. Apps register at `/oauth/register` as public clients, use the
authorization code flow with PKCE (`S256`), and get a one-hour access token and a single-use refresh
token. Client ID Metadata Documents are not supported. Redirect addresses must be `https`, loopback
`http`, or an app's own link scheme. A reverse proxy in front of the server must pass `/oauth/` and
`/.well-known/` through, as well as `/mcp`.

## Adding an agent

Add an agent from the directory the server runs in:

```sh
draftmesh agent add release-bot --role reviewer
```

The full form is `draftmesh agent add <name> [--role reader|reviewer|collaborator] [--config <path>] [--port <1-65535>]`.
Without `--role` the agent is a collaborator. The command works whether or not the server is running.
It prints the line that connects an MCP client such as Claude Code to the server:

```text
Added agent "release-bot" (role reviewer). Connect it with:
claude mcp add --transport http draftmesh http://127.0.0.1:4400/mcp --header 'Authorization: Bearer <token>'
The token is shown once.
```

Here `<token>` stands for the agent's token, which starts with `dm_agt_`. The server keeps only a
hash of it, so it is shown once: copy the whole line then. If you lose it, add a new agent. The
origin is `server.publicOrigin` when you set one. Otherwise it is built from the config file and
environment (`server.bind` and `server.port`), not from a running server: if you started the server
with `draftmesh start --port <n>`, or `server.port` is `0`, pass the same port as
`draftmesh agent add <name> --port <n>`. With `server.port: 0` and no `--port`, the command refuses
rather than print an address nothing listens on.

`/mcp` always needs a credential, an app's approval or a token, even when the server runs with no sign-in (`auth.provider: none`). A
request without a valid one gets `401 unauthorized`.

Owners can also add agents in **Settings** → **Agents**. That screen shows the token and the
`claude mcp add` line once, lists every agent, changes an agent's role, and disables an agent.

**Revoking access.** Disabling an agent (**Settings** → **Agents** → **Disable**, or
`PATCH /v1/instance/agents/<id>` with `{"disabled": true}`) revokes every token it holds. A disabled
agent can't be turned back on: add a new one instead. An owner can also revoke a single token with
`DELETE /v1/instance/tokens/<id>`. Disabling a member also disables the agents that
`draftmesh agent add` recorded as working for them, and revokes those agents' tokens.

## Roles

An agent has one of three roles. A new agent is a `collaborator` unless you choose otherwise.

- `reader` reads documents, history, comments and search results, and changes nothing.
- `reviewer` also comments, asks questions and suggests changes, but never changes a document
  directly.
- `collaborator` (the default) does everything an editor does with documents.

What each role allows by default, per action (✓ allowed, — refused):

| Role | read | comment | suggest | edit | decide | answer | approve | rename | delete | restore | rollback | export | import | create_workspace | organize_workspace |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| reader | ✓ | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| reviewer | ✓ | ✓ | ✓ | — | — | — | — | — | — | — | — | — | — | — | — |
| collaborator | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

`decide` is accepting or rejecting a suggestion; `answer` is closing or reassigning a question
addressed to someone else; `approve` is signing off on a document. A workspace policy file can change
these per agent and per path (see below).

People have their own roles: an `owner` can do everything, including running the server; an
`editor` can do everything with documents; a `commenter` reads and comments. Policy rules never apply
to people: a person signed in to DraftMesh always gets their role. A call made with a person's
personal token or a connected app is different: see [Personal tokens and connected apps](#personal-tokens-and-connected-apps).

### Never allowed to an agent

These actions belong to owners. No role and no policy rule can give them to an agent:

- `manage_members`: list, invite, promote and disable members, and decide requests to join.
- `manage_credentials`: add and disable agents, and revoke other people's tokens.
- `manage_policy`: change the policy file.
- `manage_storage`: change where workspaces are stored.
- `manage_auth`: change sign-in settings.

## The policy file

Each workspace can hold a policy file, `draftmesh.policy.yml`, at its root. It tightens (or, within
the document actions, loosens) what agents may do in that workspace. Without one, every agent gets
its role.

The file has two top-level keys, both required:

- `version`: always `1`.
- `rules`: a list of rules. An empty list is allowed, and a blank file means no rules.

Each rule may have these keys, and no others:

- `agents`: a list of globs matched against the agent's id or name. Absent means every agent.
- `paths`: a list of globs matched against workspace-relative document paths. Absent means every
  path. A rule with `paths` never matches a workspace-wide call that names no document.
- `actions`: a map from a document action (a column of the role table above) to its effect:
  `allow`, `deny` or `human` (a person must do it). A floor action here is an error.
- `role`: `reader`, `reviewer` or `collaborator`, used instead of the agent's own role where the
  rule matches.

For each call, the **first** rule that matches the agent and the document decides. If that rule
lists the action, its effect applies; if not, the action falls back to the role (the rule's `role`,
else the agent's own). Later rules are not consulted, so put narrow rules before broad ones.

Globs: `*` matches within one path segment, `?` matches one character, and `**` as a whole segment
matches any number of segments (`contracts/**` matches `contracts/a.md` and `contracts/2026/b.md`).
Matching is case-sensitive. Braces, character classes, backslashes, a leading `/` and `..` segments
are refused.

A person must approve anything under `contracts/`:

```yaml
version: 1
rules:
  - paths: ["contracts/**"]
    actions:
      approve: human
```

One agent is a reviewer in `inbox/` and read-only everywhere else:

```yaml
version: 1
rules:
  - agents: ["triage-bot"]
    paths: ["inbox/**"]
    role: reviewer
  - agents: ["triage-bot"]
    role: reader
```

No agent deletes, rolls back or signs off in this workspace without a person:

```yaml
version: 1
rules:
  - actions:
      delete: human
      rollback: human
      approve: human
```

A file that is refused, because a floor action can never be given to an agent:

```yaml
# invalid: manage_policy is a floor action
version: 1
rules:
  - agents: ["release-bot"]
    actions:
      manage_policy: allow
```

The file is read with a strict YAML parser: no anchors or aliases, no merge keys (`<<`), no custom
tags and no duplicate keys. It may be at most 64 KiB.

**An invalid file.** If the file can't be parsed or breaks any rule above, the workspace fails
closed: agents may only read there until an owner fixes it. Every other action an agent tries is
refused with `human_required` (source `policy_invalid`, below). People keep their roles.

**Who may change it.** Only owners, in **Settings** → **Policy** (behind it,
`PUT /v1/workspaces/<ws>/policy` with a signed-in session). Anyone who can read the workspace,
agents included, can read the file with `GET /v1/workspaces/<ws>/policy`. The file is not a
document: a save, rename, delete, restore, rollback or import that touches it is refused for
everyone, with "Only an owner can change this workspace's policy file (draftmesh.policy.yml), in
Settings."

## Requiring a human

A collaborator agent is a peer: by default it may accept suggestions, answer questions and sign off
when it has what it needs. There are three ways to insist that a person makes a decision instead.
In each case the agent's call is refused with the error code `human_required` (HTTP 403), and the
refusal says who can act and asks the agent to hand the decision over.

Before trying, an agent can check:

- `whoami` with a `workspaceId` (and a `path`) returns `may`: each document action with `allow`,
  `deny` or `human_required`, the rule that decided it, and whether the policy file is valid.
- `list_people` with a `workspaceId` and `path` returns each person and agent with their role, what
  they may decide, answer and approve, and whether they can sign off; `caller` is the same report
  for the agent itself.

Over MCP the refusal looks like this (the policy-rule case):

```json
{
  "code": "human_required",
  "action": "ask_human",
  "message": "A person needs to make this decision. Hand it to them.",
  "retryable": false,
  "detail": "A person must approve this: rule 1 of draftmesh.policy.yml requires a human for approve here. Owners or editors can do it. Reply in the thread with your reasoning and hand it to them.",
  "humanRequired": {
    "source": "rule",
    "action": "approve",
    "roles": ["owner", "editor"],
    "ruleIndex": 0,
    "policyPath": "draftmesh.policy.yml"
  }
}
```

`humanRequired.source` says which of the three applied. Don't retry: the same call fails the same way
until a person acts. Reply in the thread with `reply_to_marker` instead.

### 1. A policy rule

A rule with the effect `human` for an action (the `contracts/**` example above) makes that action a
person's job for every agent the rule matches. The refusal has source `rule`, and its detail names
the rule, counting from 1:

```text
A person must approve this: rule 1 of draftmesh.policy.yml requires a human for approve here. Owners or editors can do it. Reply in the thread with your reasoning and hand it to them.
```

**How a person lifts it.** Any person whose role allows the action does it themselves, signed in:
rules never apply to people. To change it for good, an owner edits the rule in **Settings** → **Policy**.

### 2. A question or sign-off request that requires a person

`ask_question` and `request_sign_off` take a `requires` field. Only questions and sign-off requests
carry it:

- `requires: human`: any person may answer the question or sign off, but no agent may.
- `requires: addressee`: only the person it is addressed to may.

An agent that tries to answer or close such a question (`answer_question`, `set_marker_status`), or
to sign off with `approve_doc` while such a request is open, gets `human_required` with source
`request`:

```text
A person must approve this: sign-off request a1b2c3 requires a human. Owners or editors can do it. Reply in the thread with your reasoning and hand it to them.
```

```text
Only "Dana" can approve this: sign-off request a1b2c3 requires its addressee. Reply in the thread with your reasoning and hand it to them.
```

An agent may add or raise a requirement but never lower or remove one (that is refused with
`action: "lift_requirement"`). Nor may it save, roll back, delete or import over a document in a way
that drops an open request carrying one.

**How a person lifts it.** A person answers the question or signs off. For `requires: addressee`,
only the addressee (or the person who asked) may close it; anyone else is refused `not_addressee`.
To remove the requirement from a question instead, an editor or the person who asked chooses
**Remove requirement** on it in the web app.

### 3. An invalid policy file

While the workspace's `draftmesh.policy.yml` is invalid, every agent action except reading is
refused with source `policy_invalid`. For a file that says `version: 2`:

```text
This workspace's draftmesh.policy.yml is invalid, so agents may only read here until an owner fixes it: "version: must be 1".
```

**How a person lifts it.** An owner fixes the file in **Settings** → **Policy**, which shows the
error, or saves it empty to remove it. People keep working meanwhile.

### Personal tokens and connected apps

A personal token (`dm_pat_…`) and an app connected with OAuth act with a person's role, but whoever
holds one may be a program. So neither counts as a person, even when it belongs to the person who
was asked:

- All three requirements above refuse it with `human_required`. The person makes the decision signed
  in to DraftMesh in a browser.
- When `answer` needs a human, a token may not close a question even if it is addressed to its owner.
- A rule that requires a human applies whichever agents it names. Any other rule applies when it is
  for every agent (no `agents`, or `"*"`). Rules can only take away from the person's role, never add
  to it, and they never limit what a token may read.
- Where nothing requires a person, a token may still sign off. The decision is recorded in the
  token's name, for the person, and a request addressed to that person stays open for them.

Where a rule covers only some folders, a token may not rename a document to a place with different
rules, nor rename at all if the rule limits `edit` or `rename`. It may not export the workspace if the
rule limits `export`.

A save can't be used to get around these rules: an agent or token whose save would close a question or
settle a suggestion that needs a person is refused too. A rule that leaves `edit` to a person also stops an agent or token from
accepting a suggestion, rolling back, importing or renaming there. No agent or token may import a file, or roll back to a version, that would bring back a sign-off the
document doesn't have now.

An owner's token can't add or change people either: inviting someone, changing or disabling a member,
and deciding a request to join all need the owner signed in to DraftMesh in a browser. Otherwise a
program holding the token could join as a new person and make the decision itself.

With the `none` sign-in provider, any program on the same computer can act as the local owner, so
DraftMesh can't tell the two apart there. Use another provider where a sign-off has to be a person's.

## Attribution

Every agent works for a person: the owner who added it (with `draftmesh agent add`, an owner of the
server; in **Settings** → **Agents**, the owner who created it). That link is attribution only and
grants the agent nothing.

Comments, suggestions, answers and sign-offs an agent writes carry the agent's name, the fact that
it is an agent, and the person it works for. The document history records the agent as the author
of each change and that person alongside. A decision reads, for an agent named `release-bot`
working for Dana:

```text
Approved by release-bot (agent, for Dana)
```

`approve_doc` returns this line as `byline`, and the web app shows the same wording.
