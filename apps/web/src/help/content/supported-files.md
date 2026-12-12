# Supported file types

DraftMesh manages the file types in the table below, and lists all of them except images, which are shown inside the documents that use them.

The extensions are matched exactly, so `.md`, `.html` and `.json` are documents while `.htm`, `.jsonc` and `.json5` are not — a file with one of those is simply left where it is. Case doesn't matter.

**Files and folders whose name starts with a dot are not stored.** `.claude/`, `.vscode/`, `.cursor/`, `.devcontainer/`, `.obsidian/`, `.mcp.json` and every other dot-prefixed name are where AI assistants and editors keep settings that can run commands, so a teammate or a write-capable agent could change what runs on someone else's computer. DraftMesh refuses to save a file at such a name, whatever its type, and says why.

**Names every computer can store.** DraftMesh won't create a file or folder whose name a Windows or Mac computer can't hold as written. That covers a name containing `:` (a Mac writes one when a file name is typed with `/`), a name ending in a dot or a space, a Windows device name such as `CON`, `NUL` or `COM1` (with any extension), and a name that differs from an existing one only in upper/lower case or accents, such as `Readme.md` beside `README.md`. DraftMesh refuses to save one and says why. Names a workspace already holds are kept as they are, and their folders keep taking new files. DraftMesh also refuses a document inside a name that is already a file (`notes.md/child.md` beside `notes.md`), a file that would take a folder's name, and a path with a backslash (`notes\draft.md`), and asks for `/` between folders.

| Type | Extension | What it's for | Modes | Comments & suggestions | Approvals | History |
| --- | --- | --- | --- | --- | --- | --- |
| Markdown | `.md` | Prose documents — the heart of DraftMesh | Read, Suggest, Edit | Yes | Yes | Yes |
| HTML | `.html` | Rendered pages: dashboards, reports, business cases | Read, Source | Comments only | Yes | Yes |
| JSON | `.json` | Data files, typically feeding an HTML page | Read, Source | No | No | Yes |
| Google reference | `.gdoc`, `.gsheet`, `.gslides` | A pointer to a document that lives in Google Drive | Read, Source | No | No | Yes |
| Office document | `.docx`, `.xlsx`, `.pptx` | Word, Excel and PowerPoint files, previewed in place | Read | No | No | Yes |
| Source file | `.css`, `.js` | Stylesheets and scripts beside an HTML page | Read, Source | No | No | Yes |
| Image | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg` | Pictures a document shows — screenshots, diagrams | Shown inside documents | No | No | Yes |

**New document** offers Markdown first and the rest — HTML, JSON, CSS, JavaScript — behind **Other format…**, because markdown is the only one of them that carries suggestions and sign-off.

## Word and PDF exports

A Markdown document's **⋯** menu can download a Word (`.docx`) or PDF copy. Word keeps the document's Unicode text. PDF includes its normal Latin, Greek, and Cyrillic fonts; when a character is unavailable it shows a visible □ and names the affected writing systems on the first page rather than silently substituting the wrong character.

The **⋯** menu's **Include the sign-off record** box is ticked by default when the document holds an approval. With it ticked, DraftMesh appends a **Sign-off record** section to the end of the Word or PDF file. It shows the document's title and path, its version number (or *version number unavailable* when DraftMesh could not count it), a text fingerprint, and the export time with its time zone. The fingerprint is the SHA-256 of the text without comments, so anyone can recompute it. Then comes one row per standing decision: who decided (a named Person or an AI agent, and *also edited this text* when the decider had changed that text themselves), the decision, the version it was made on (with *same text as vK* when the text had changed and then returned to the wording of an earlier version), when, any note, and whether the text is unchanged since (**Current**) or has changed (**Out of date**). The record never fills in a table you drew in the document. It reproduces the decisions as the document holds them. Untick the box and the file is exactly what it was before this option existed.

Opening or exporting a document never downloads fonts.

## Markdown documents

Full collaboration: all three modes, comments and suggestions anchored to any selection, approvals, version history, and search. The file stays plain markdown that any editor can open.

## HTML documents

An `.html` file renders as a real page inside a sandboxed frame — styles and scripts work, but the page has no access to your sign-in or to DraftMesh's API, and it reaches the workspace only through the JSON data bridge described below. It cannot load anything from the internet or send anything to it: external scripts, stylesheets, images and fonts, network requests and form submissions are all blocked, so scripts and styles must be inline or sibling `.js` / `.css` files in the workspace, and images and fonts must be inline `data:` URLs. One limit the browser does not let DraftMesh close: a page's script can still send its own frame to a web address, so treat an HTML document's scripts like any code you choose to run. You can comment on the rendered content and approve the document; editing happens in **Source** mode, beside **Read** in the document header. HTML pages can link to other documents in the same workspace with ordinary relative links, and can read JSON data files from the workspace and update live — see **Data-driven pages**.

## JSON data files

A `.json` file opens as a collapsible tree in Read mode and as an editable text file in **Source**.

JSON files are **data, not prose**, so they deliberately carry no comments, suggestions, or approvals — but they are versioned like everything else, so history answers "who changed this number, and when", and any version can be restored. DraftMesh refuses to save invalid JSON (from the editor or from an AI agent), so a typo can't silently break the dashboards reading the file. A JSON file written invalid by an outside tool still opens — **Source** shows it with a notice so you can fix it.

## Google reference files

A `.gdoc`, `.gsheet` or `.gslides` file — the small pointer file Google Drive for Desktop leaves on disk — is **not** the document. It is a few hundred bytes naming a file that lives in Google, so DraftMesh lists it and versions it like any other file, and opens it in Read as the same collapsible tree a JSON file gets, showing the pointer's own fields, including the document's link. Opening that link in Google is the way to read or change the document; the truth stays in Google. There are no comments, suggestions or approvals on a pointer.

DraftMesh has no Google connector, so a reference shows only its own details and its link, and matches search on those. Who can open the Google document is decided in Google.

## Office documents

A `.docx`, `.xlsx` or `.pptx` file is an opaque container, not text, so DraftMesh **previews** it rather than editing it: Read mode renders the document, and there are no comments, suggestions or approvals. They are versioned like everything else, and their text is extracted for search, so a phrase inside a Word document or a deck finds the file. A very large Word document may be too big to extract; it still previews, but phrases inside it won't match in search, and an AI agent reading it gets no text.

## Images

Images are **files a document shows**, not documents of their own: they don't appear in the Files list, and they can't be commented on or approved by themselves. A markdown document shows one with an ordinary relative image link — to `images/shot.png`, say — and the picture appears wherever the document is read. Images are versioned like everything else, up to 5 MB each.

**Adding an image.** In **Edit** mode, paste an image, drop an image file onto the page, or use **Image** on the formatting toolbar to pick one. DraftMesh saves it into an `images` folder beside the document and inserts the link where your cursor was. A pasted screenshot is named for the moment it was pasted (`pasted-20260924-142501.png`), and a name that's already taken gets a number (`shot-2.png`) rather than replacing the existing picture. **Markdown source** accepts a pasted or dropped image the same way. While an image uploads, a status line on the page says so. If the upload is refused (too large, or not really an image), that line says why and nothing is inserted. If you open another document before an upload finishes, the image is still saved in the first document's `images` folder but isn't inserted, and its progress and messages aren't shown. A paste that carries text as well as a picture — cells copied from a spreadsheet, say — pastes the text, as it always has. Suggest mode doesn't upload: a suggestion proposes text, and an image is saved the moment it's added.

**AI agents can add images** the same way a document is saved (`save_doc` with the picture's bytes), and embed them with a relative link. An agent needs the same permission to save an image as to save a document directly.

**What can be uploaded.** `.png`, `.jpg`/`.jpeg`, `.gif` and `.webp`. DraftMesh checks that the file really is the kind of image its name says, and refuses one that isn't. **SVG** files are shown like any other image when they're already in the workspace, but nothing adds a new one: an upload, an agent's save and a workspace zip import all refuse `.svg`, because an SVG can carry script.
