# Getting started

DraftMesh is a server that holds markdown documents. People and agents read them, comment on them, suggest changes to them and approve them. Every document stays a plain `.md` file: comments, suggestions and sign-offs are written into the file itself, so it still opens in any editor.

This guide describes the DraftMesh server you are connected to. What you can do on it depends on your role (see **People, roles and policy**).

## Opening a workspace

Documents live in **workspaces**. A workspace is a set of documents saved in one store, such as a folder on the server or a bucket (see **Workspaces, storage and export**).

Click the workspace name in the header to open the workspace switcher, then click a workspace to open it. Its landing page lists its folders and documents.

## Creating your first document

In an open workspace, choose **New document**, give it a name such as `notes.md`, and create it. It opens ready to write. There is no Save button: changes save themselves, and the document header says **Saving…** and then **Saved** (see **Reading, editing & suggesting**).

To ask for feedback, select some text and choose **Comment** or **Ask**, or switch to **Suggest** to propose changes without applying them (see **Comments & review**).

## Where Settings is

Click your avatar at the top right to open the account menu, then choose **Settings**. Settings has four sections:

- **Members**: the people on this server and their roles, invite links, requests to join and directory sync.
- **Agents**: connecting an AI tool, the agents that can reach this server, and your own personal tokens.
- **Policy**: each workspace's policy file, `draftmesh.policy.yml`.
- **Storage**: where each workspace's documents are saved.

Owners can change members, agents and policy there. Owners can also add datastores in **Storage**, for new workspaces to be created in; whoever runs the server can set stores in `draftmesh.config.yml` too. Everyone else sees what applies to them.

## Connecting an AI tool or agent

To let an AI tool such as Claude, ChatGPT or Cursor work here for you, open **Settings** → **Agents** → **Connect an AI tool**, pick the tool and follow its steps. You approve it in your browser.

An agent has its own name and role, and signs in with a token. An owner adds it in **Settings** → **Agents**. DraftMesh shows its token once, together with a `claude mcp add` command that connects it (see **Agents**).

For the `draftmesh` command-line tool, make yourself a personal token in **Settings** → **Agents** → **Your personal tokens**.

## Keyboard shortcuts

- `⌘ K` / `Ctrl K` opens search.
- `⌘ S` / `Ctrl S` saves the document now instead of waiting for auto-save.
- `⌘⌥M` / `Ctrl Alt M` comments on the selected text.
- `⌘⇧M` / `Ctrl Shift M` opens the markdown source.
