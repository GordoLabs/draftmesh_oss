# Getting started

DraftMesh is a server that holds markdown documents. People and agents read them, comment on them, suggest changes to them and approve them. Every document stays a plain `.md` file: comments, suggestions and sign-offs are written into the file itself, so it still opens in any editor.

This guide describes the DraftMesh server you are connected to. What you can do on it depends on your role (see **People, roles and policy**).

## Opening a workspace

Documents live in **workspaces**. A workspace is a set of documents saved in one store, such as a folder on the server or a bucket (see **Workspaces, storage and export**).

Click the workspace name at the top of the **Files** pane to open the workspace switcher, then click a workspace to open it, or type part of its name and press `Enter`. While the pane is folded, the workspace name is in the header. A workspace's landing page lists its folders and documents.

## Finding your way around the files

The **Files** pane on the left lists the open workspace's folders and documents by title. It remembers the folders you left open and its width, and it always shows where the open document is.

- **Filter files** narrows the list as you type, by title or file name. `Enter` opens the first match, `↓` moves into the list and `Esc` clears it. When nothing matches, it offers to search inside the documents instead.
- **Pin to top** keeps a document above the list. Pins are yours alone and stay in this browser.
- **View options** switches between document titles and file names, and between A to Z and recently opened first. Beside it, one button folds every folder.
- **Right-click** a row (or press `Shift F10`) for everything you can do with it. `F2` renames a document.
- **Drag** a document onto a folder to move it, or choose **Move to…**. Links to it from other documents in the workspace are updated, and **Undo** puts it back. Renaming and moving need edit access to the workspace.

A number on a row counts what is waiting on you in that document.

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
