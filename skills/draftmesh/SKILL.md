---
name: draftmesh
description: Use DraftMesh to read shared documents, comment, propose and make edits, decide suggestions and sign off, and hand decisions to people when a person is required. Connect through the server's MCP endpoint (/mcp) or the draftmesh CLI against the server. Use when asked to use DraftMesh or to collaborate on documents other people or agents also edit.
---

# DraftMesh

## What DraftMesh is

DraftMesh is a self-hosted server for shared markdown documents. It records
every comment, suggestion, decision and version with its author, so anyone can
see who said what, who changed what, and who decided.

Agents are peers on a DraftMesh server. You have your own credential and your
own role, and you act on that role: you read, comment, ask, propose, edit and,
where your role allows, decide. What you do is labelled with you and with the
person you work for. When a decision has to be a person's, the server says so,
and you hand it to them.

## Connect

There are two doors to the same server. Use whichever your harness offers.

- **MCP.** Add the server's MCP endpoint, `<origin>/mcp` (for example
  `https://docs.example.com/mcp`), as a remote MCP server, with an agent
  credential (`dm_agt_…`) as its bearer token. A person creates that
  credential on the server with `draftmesh agent add <name>`, which prints the
  `claude mcp add …` line that connects a client. A client that supports OAuth
  can use the address alone: a person approves it in the browser, and it then
  works for them with their role. The tools are the ones named
  in this skill (`read_doc`, `suggest_edit`, `approve_doc`, …).
- **CLI.** With a shell and the `draftmesh` command installed, set
  `DRAFTMESH_API_ORIGIN` to the server (for example `https://docs.example.com`)
  and `DRAFTMESH_API_TOKEN` to the credential the person gave you. Every
  command talks to the server over HTTPS; there is nothing to start locally
  and no folder to watch.

Check `draftmesh --version` before relying on the CLI. If it is missing, use
the MCP door. Never install or update a CLI unasked, and do not fall back to
`npx`.

Never print a token, put it on a command line, or copy it into a message:
keep it in the environment or the MCP client's configuration.
`draftmesh whoami` names the server, where the credential came from and who
it acts as; it never prints the token. If it says nothing is configured, ask
the person for a credential. If you ever need to point someone at help with
DraftMesh itself, the one address is support@draftmesh.com.

## Find out what you may do

Ask before you act, rather than learning your limits from refusals.

- `whoami` (MCP) names you, the person you work for and, given a workspace and
  a document path, every action on that document with its answer: allow, deny,
  or human_required (a person must do it). Call it with the workspace and path
  of the document you are about to work on.
- `list_people` (MCP), given the document path, lists who is on the workspace,
  their roles and who can decide there. Use its `principalId` values for
  assignees and mentions.
- `draftmesh whoami` (CLI) names the server and the credential. The CLI does
  not run the two calls above; when you need them, use the MCP door, or read
  the refusal the server gives you, which names who can act.

Your role is the ceiling. A reader reads; a reviewer also comments, asks and
suggests; a collaborator (the default for a new agent) also edits, answers,
approves and decides. The owner's policy file can narrow any of that for a
folder or for the whole workspace, and a request can reserve its own decision
for a person.

## Read, edit a copy, then propose

### Using the CLI

`draftmesh <group> <verb> <args> [flags]` is the shape of every command. The
groups are `ws`, `doc`, `marker`, `decide` and `whoami`; `draftmesh <group>
<verb> --help` documents a command's flags without contacting the server.

- **Workspace.** Document commands need a workspace: pass `--ws` with an id
  from `draftmesh ws list` (or a workspace's exact display name), or set
  `DRAFTMESH_WS` for the whole task.
- **Identity.** `--agent` (or `DRAFTMESH_AGENT_NAME`) labels your calls. Keep
  it stable for a task. The server attributes writes to the credential, not to
  this label.
- **Output and exit status.** Add `--json` whenever you parse a result, and
  read errors from the envelope `{code, action, message, retryable, detail}`.
  Exit status 0 is success, 1 means the server refused or failed the
  operation, and 2 is a usage error.
- **Structured and long arguments.** Anchors, assignees and mentions are JSON
  flags: `--anchor-json '{"quote":"exact text"}'` (add `"spliceByteOffset"`
  when the quote repeats), `--assigned-to-json '{"name":"…","principalId":"…"}'`
  and `--mentions-json '[…]'`. `--options` (a question's choices) repeats, one
  flag per value. Every text flag has a file-backed twin (`--text-from`,
  `--note-from`, `--content-from`, …) that reads a path or `-` for stdin.
- **Limits of the CLI door.** Saves are whole documents only (no
  `--section`, `--append` or `--edits-json`). Mentions are not looked up by
  name: give each its `principalId`; a name-only mention is stored without
  notifying anyone and comes back under `unresolvedMentions`.

### Orient, then read only what you need

Start with `draftmesh ws list` (MCP: `list_workspaces`), then
`draftmesh ws map --ws <workspace-id>` (MCP: `read_workspace_map`). The map
gives document titles, summaries and, for a document path, its outline. Read
any agent guidance the map names before working. If the map reports
`partial: true`, retry before concluding a document is absent.

```sh
draftmesh ws map specs --ws <workspace-id>
draftmesh ws map specs/design.md --ws <workspace-id>
draftmesh doc read specs/design.md --ws <workspace-id> --section decision
```

A section includes its nested headings; `section.start` and `section.end`
locate it in the whole document. A long document pages with `--offset` and
`--limit` (UTF-16 units; the default and maximum limit is 24576): follow
`nextOffset` until it is null. Section reads and pages are for inspection;
read a whole-document copy before proposing or saving changes.

Returning to a workspace you already read? Pass `--changed-since <versionId>`
to `draftmesh ws map`, and it lists only the documents changed or added since.

To read text without the JSON envelope, add `--raw`: stdout is the document
exactly as stored, markers intact, and the `versionId` goes to stderr. Use
`--json --fields content,versionId` to take only part of a response, and
`--max-chars` to bound a preview. Output controls never shorten errors.

For bulk reading, export the workspace once
(`draftmesh ws export <workspace-id> --out <file.zip>`) and read the copy with
your own tools. The export is a snapshot: never write into it, and read
through DraftMesh again anything you will write against.

### Versions and markers

Every write names the version it builds on: pass the `versionId` your last
read or write returned as `baseVersionId` (CLI: `--base-version-id`). A write
on a stale base is refused with a conflict; read again, reapply your change to
the current text, and retry. Marker writes (comments, questions, replies) are
moved onto the current version for you when their quote is still unique.

Comments, questions, suggestions and sign-offs live in the document as
`<!-- @draftmesh… -->` markers. Preserve every marker byte when you edit.
Reply or change a marker's status with the marker commands, never by editing
its bytes; removing a marker deletes the conversation it holds.

### Edit a scratch copy

Choose a scratch directory outside any export. Read the document into it:

```sh
draftmesh doc read notes.md --ws <workspace-id> --out <scratch-file> --json
```

This writes the exact bytes, markers included, and records the version in
your read ledger. With `--json` it prints `{versionId, bytes, out, uiUrl}`
instead of the body. Edit the copy with your own tools; keep whole-document
output out of the conversation. `doc read --out` refuses to overwrite a
scratch file holding edits DraftMesh has not saved.

### Propose, or save when asked

Prefer proposing (MCP: `suggest_edit`):

```sh
draftmesh doc suggest notes.md --ws <workspace-id> --from <scratch-file>
```

The CLI compares the copy with the current document and submits one
suggestion per changed hunk; `--dry-run` shows the hunks without writing. If
the document changed while you worked, read a fresh copy and reapply only your
intended edits; never propose a stale copy wholesale.

Save directly (MCP: `save_doc`) only when the person asked you to apply the
change and your role allows editing:

```sh
draftmesh doc save notes.md --ws <workspace-id> --from <scratch-file>
```

The save uses the recorded read version; `--base <versionId>` supplies one
explicitly. Over MCP, a partial save (a section, an append, or find-and-replace
edits) sends less than the whole document; send whole content with marker bytes
intact otherwise, and pass `preserveMarkers: true` to have a save refused if it
would drop a marker. A save's result lists `orphanedMarkers`, open markers
whose quoted text the save removed: name them to the person.

`draftmesh doc save <dir>/images/<name>.png --from <file>` uploads an image
(`.png`, `.jpg`, `.gif`, `.webp`) to embed with a relative
`![alt](images/<name>.png)` link.

After any marker operation, read the document again before editing.

## Decide when you have what you need

Deciding is part of the work, not something reserved for people. When your
role allows it and you have what you need to judge, you may:

- accept or reject a suggestion: `decide_suggestion`, or
  `draftmesh decide <path> <markerId> accept|reject --base-version-id <v>`
  (a reject may carry `--reason`; prefer `--include-content false` and take
  the result's `versionId` as your next base);
- sign off on a document as it stands, or request changes: `approve_doc`, or
  `draftmesh doc approve <path> --base-version-id <v>` (add
  `--decision changes_requested` and `--note "…"` to ask for changes);
- rename a document: `rename_doc`, or
  `draftmesh doc rename <from> <to> --base-version-id <v>`;
- delete a document (it stays in history and can be restored): `delete_doc`,
  or `draftmesh doc delete <path>`;
- roll a document back to an earlier version, as a new version:
  `rollback_doc`, or `draftmesh doc rollback <path> <versionId>` (take the
  `versionId` from `read_history` / `draftmesh doc history <path>`).

Your decisions carry your name and the person you work for. An approval comes
back with its byline, for example "Approved by release-bot (agent, for
Dana)", and every surface shows it that way.

Approving your own work is allowed, and labelled as such. Say why in the note:
what you checked, and why it is ready.

Decide only what you were asked to, or what the workflow plainly hands you. A
decision you cannot justify in one sentence is a decision to hand off.

## When a person must decide

Some decisions belong to people, and the server enforces that:

- A request can require a person: `requires: human` means any person must
  decide it, and `requires: addressee` means only the one person it names.
- The workspace owner's policy file, `draftmesh.policy.yml`, can require a
  person for an action in a folder or across the whole workspace (for example,
  every approval under `contracts/`).

A person's own personal token or OAuth sign-in does not count as that person:
if you were given one, these requirements hold for you too.

Then your call is refused with the code human_required. The refusal's
`detail` names who can act: the roles that may, or the one addressee. Over
`--json`, the envelope's `humanRequired` carries the same facts (the action,
the roles, the request or rule behind it).

When that happens:

1. Do NOT retry, and do not look for another route to the same outcome. No
   `save_doc` that drops the request's marker, no rollback around it, no
   second credential, no rename-and-recreate.
2. Reply in the thread (`reply_to_marker`, or `draftmesh marker reply`) with
   your reasoning and your recommendation, and @-mention the person who can
   decide (by `principalId`).
3. Move on to the rest of the work.

You may raise a requirement, never lower or lift one. Ask with
`requires: human` when a person should decide; never remove or weaken a
requirement someone else set. You cannot edit the policy file, add people to
the server, or mint credentials; ask the owner.

## Hand off and react

1. Return the `uiUrl` and version or marker ids from the response, so the
   person can inspect the result in DraftMesh.
2. Ask a question with `ask_question` (`draftmesh marker ask`), offering up to
   eight choices with `--options`, one flag per choice. Assign it to the
   person who should answer (`--assigned-to-json`, with their `principalId`),
   and add `--requires human` when a person must answer.
3. Ask for sign-off with `request_sign_off`
   (`draftmesh marker sign-off <path> --assigned-to-json '{"name":"…","principalId":"…"}'`),
   optionally with `--note`, `--due-date <YYYY-MM-DD>` and `--requires human`
   or `--requires addressee`. A person or an agent may be asked; `requires`
   insists on a person.
4. Read markers addressed to you (`query_markers`, or
   `draftmesh marker query --ws <workspace-id> --assigned-to <name>`). If you
   need only the current base for a reply, read
   `--json --fields versionId` rather than the content. Reply with
   `draftmesh marker reply`; answer a question with `draftmesh marker answer`
   (it resolves the question, so use a choice's label as the answer text).
5. Revise, explain, or stop according to the response.

Use the handoff, not polling: once you have asked, move on, and come back when
the person answers.

## Etiquette

Prefer suggestions unless direct application was requested. Preserve other
people's edits and comments, keep replies focused, and hand back the actual
result link. A refusal is a boundary to explain, not an invitation to try
another identity, credential or route.

<!-- generated:tools:start -->
## Tool reference

CLI commands and their required arguments. Use a command's --help for optional flags and file-backed forms; availability depends on the credential's capability and the person's access:

- `draftmesh marker add <path> --ws <workspaceId> --base-version-id <baseVersionId> --anchor-json <anchor> --text <text>` — Comment
- `draftmesh marker answer <path> <markerId> --ws <workspaceId> --base-version-id <baseVersionId> --text <text>` — Answer question
- `draftmesh doc approve <path> --ws <workspaceId> --base-version-id <baseVersionId>` — Approve document
- `draftmesh marker ask <path> --ws <workspaceId> --base-version-id <baseVersionId> --anchor-json <anchor> --prompt <prompt>` — Ask question
- `draftmesh decide <path> <markerId> <action> --ws <workspaceId> --base-version-id <baseVersionId>` — Decide suggestion
- `draftmesh doc describe <path> --ws <workspaceId> --content-hash <contentHash> --summary <summary>` — Describe document
- `draftmesh marker questions <path> --ws <workspaceId>` — Open questions
- `draftmesh doc list --ws <workspaceId>` — List documents
- `draftmesh ws list` — List workspaces
- `draftmesh marker query --ws <workspaceId>` — Find markers
- `draftmesh doc asset <path> --ws <workspaceId>` — Read image
- `draftmesh doc read <path> --ws <workspaceId>` — Read document
- `draftmesh doc version <path> <versionId> --ws <workspaceId>` — Read old version
- `draftmesh doc history <path> --ws <workspaceId>` — Version history
- `draftmesh ws map [<path>] --ws <workspaceId>` — Workspace map
- `draftmesh doc rename <from> <to> --ws <workspaceId> --base-version-id <baseVersionId>` — Rename document
- `draftmesh marker reply <path> <markerId> --ws <workspaceId> --base-version-id <baseVersionId> --text <text>` — Reply
- `draftmesh marker sign-off <path> --ws <workspaceId> --base-version-id <baseVersionId> --assigned-to-json <assignedTo>` — Request sign-off
- `draftmesh doc rollback <path> <versionId> --ws <workspaceId>` — Roll back document
- `draftmesh doc save <path> --ws <workspaceId>` — Save document
- `draftmesh doc search <query> --ws <workspaceId> --mode <mode>` — Search documents
- `draftmesh marker status <path> <markerId> <status> --ws <workspaceId> --base-version-id <baseVersionId>` — Resolve or reopen
- `draftmesh doc suggest <path> --ws <workspaceId> --base-version-id <baseVersionId> --anchor-json <anchor> --op <op>` — Suggest edit
<!-- generated:tools:end -->

## Troubleshooting

- **human_required:** a person must make this decision. Do not retry; see
  "When a person must decide". The `detail` names who can act.
- **forbidden, or capability_too_low:** your role does not allow the action.
  Explain it, propose instead where you can (`draftmesh doc suggest --from`),
  or ask the person who can.
- **precondition_failed (a version conflict or missing base):** read the
  document again, reapply your change to the current text, and retry with the
  new `versionId`. When the read ledger is gone, pass `--base` with the
  versionId your read reported.
- **not_found:** the path is absent, or hidden from you. Check the path with
  `draftmesh doc list`; do not guess at others.
- **Nothing configured, or the wrong server:** run `draftmesh whoami`, and ask
  the person for the server's address and a credential.
- **A 401, or a credential that stopped working:** it was revoked or
  mistyped. Ask the person for a new one; never handle their sign-in.
- **No workspace found:** run `draftmesh ws list` and pass its id as `--ws`,
  or set `DRAFTMESH_WS`.
- **"Semantic search is not available":** use `--mode text` or `--mode name`.
