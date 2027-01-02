# Workspaces, storage and export

## Workspaces

A workspace is a set of documents saved in one **store**. The server's configuration file, `draftmesh.config.yml`, can name workspaces and the store each one uses; a workspace created later goes in the configured default store, or in a **datastore** an owner added in **Settings** → **Storage**. A workspace keeps the store it was created in.

Click the workspace name at the top of the **Files** pane (in the header while the pane is folded) to open the workspace switcher, and click a workspace to open it. You see every workspace on the server; your role decides what you can do in it (see **People, roles and policy**).

To create a workspace, open the workspace switcher and choose **New workspace**. It asks one thing at a time: a name, the kind of workspace, where to save its documents (only when the server has more than one datastore), and, if you like, a folder on your computer to upload documents from. Nothing is created until you choose **Create**.

## Where documents are saved

Each store is named by a URL, in `draftmesh.config.yml` or by an owner adding a datastore in **Settings** → **Storage**:

| Store | URL | Where documents are saved |
| --- | --- | --- |
| Folder | `file:<path>` | Real `.md` files in a folder on the server. This is the default. |
| S3-compatible bucket | `s3://<bucket>/<prefix>` | Objects in a bucket. |
| GitHub repository | `github:<owner>/<repo>` | Commits to a repository. |
| Postgres | `postgres://…` | Rows in a Postgres database. |
| Temporary (memory) | `temp:` | Temporary storage that is not kept when the server restarts. |

**Settings** → **Storage** lists the datastores, then each workspace with its store, its location and whether it is saved. The location never shows a password or other credential.

An owner adds a datastore there: give it a name, pick the kind and fill in its fields. No restart is needed. S3 credentials and GitHub tokens come from the server's environment; a Postgres connection string typed there is stored on the server and never shown again. Removing a datastore leaves the workspaces already created in it working. Whoever runs the server can turn this off with `server.manageDatastores: false` (or `DRAFTMESH_MANAGE_DATASTORES=false`); the list is then read-only.

## Temporary workspaces

A `temp:` workspace lives in the server's memory (or a scratch location) and is lost on restart: its documents are gone when the server stops or restarts. It is meant for trying DraftMesh out.

While you work in a temporary workspace, the editor and the workspace's landing page show a standing notice: *Temporary workspace: documents are not saved when the server stops.* In **Settings** → **Storage**, its **Saved** column reads **No, lost on restart**. To keep the documents, export the workspace before the server stops; the notice offers **Export (.zip)** to people who can export.

## Kinds

A workspace's kind, such as **Dashboard** or **Prototype**, changes what its landing page leads with. It never changes what anyone can save or read. See **Data-driven pages**.

## Exporting a workspace

**Export workspace (.zip)**, on a workspace's landing page, downloads the workspace as a zip of real files at their paths. Each markdown document is a plain `.md` file with its comments, suggestions and sign-offs still in it, written as HTML comments: a markdown viewer hides them and a text editor shows them. The browser exports the current version. The `draftmesh` command-line tool can export a past version: `draftmesh ws export <workspaceId> --out <file.zip> --version <versionId>`.

Owners and editors can export a workspace. Commenters can't, and don't see the control.

The workspace's policy file, `draftmesh.policy.yml`, is **not** included in the zip. Copy it separately from **Settings** → **Policy** if you need it.

A file of a kind DraftMesh does not store, or a path a zip cannot carry safely, is left out. A workspace too large for one zip is refused with its size rather than cut short.

## Importing a workspace

**Import workspace (.zip)**, in the workspace switcher, makes a new workspace from an exported zip, from this server or another one. Choose the zip, check the name, then pick the kind and, if the server has more than one datastore, where to save it. Documents, images, comments, suggestions and sign-offs come back as they were exported, as the new workspace's first version.

- Version history, members and the policy file are not in the zip, so they don't come with it.
- A file that can't be imported is left out, and listed with the reason when the import ends.
- If the import doesn't finish, the new workspace stays. **Try again** sends the zip again into the same workspace.

Owners and editors can import a workspace. To add a zip's files to a workspace that already exists, use the command-line tool: `draftmesh ws import <workspaceId> --from <file.zip>`. A file at the same path is replaced.

## Word and PDF copies

A markdown document's **⋯** menu downloads a Word or PDF copy of that one document (see **Supported file types**).
