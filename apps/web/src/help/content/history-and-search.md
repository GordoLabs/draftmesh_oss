# History, restore & search

## Version history

Every save — yours, a teammate's, or an agent's — becomes a version. A version's number counts changes to the **text**: a comment, an answer or a sign-off is listed in History too, but it does not move the number, and its row reads **on v3**, the text it was made on. (A very large document, over about a million characters, is the exception: DraftMesh does not compare its text, so every version of it counts as a text change. If a version cannot be read at the moment, the numbers are left out rather than guessed.) Choose **Version history** in the document's **⋯** menu, or open the Inspector from the document header and choose its **History** tab, to see them (a JSON or other data document has no comments, so its header carries a **Version history** button instead).

- Click a version to **preview** the document as it was. **Compare with current** sits beside **Restore version** on a selected earlier version, so you can read what changed before you decide. The comparison shows the text only. Comments and sign-offs are left out, and a version that changed only those says so. It opens at the first change, with **Previous change** and **Next change**. **What changed in vN** compares a version with the one before it, and the current version offers it too. Anyone who can read a text document can preview and compare its versions. A `.docx`, `.xlsx` or `.pptx` file lists its versions, but offers no version preview or compare.
- Each row leads with who did what — *Dana Whitfield edited §Usage-tier personas*, *Sasha Harper approved*. A version that only touched the discussion names the act rather than calling it an edit: *commented on*, *asked a question on*, *answered a question on*, *requested sign-off on*, *resolved a comment on*, *accepted a suggestion from research-agent (agent) on*, *rejected a suggestion on*, and *restored … from v3* for a restore. The same wording is what an agent reads from the history. A rejected suggestion's row also shows the wording that was turned down and, when the person rejecting gave one, their reason; an agent reads both from `read_history`. Consecutive ordinary edits by the same person within five minutes collapse into one **Name made N edits** row. Expand it to preview, compare or restore any exact saved version.
- **Restore version** makes that content the current document — as a *new* version, so nothing is ever destroyed. You can restore a restore. It appears only for people who can edit the document, whatever kind of file it is. Someone who can only read, comment or suggest sees no Restore.
- Approvals are recorded against specific versions, so history also answers "what exactly did we sign off on?" Each row shows its number. A version that changed the text reads **v18**; a comment, an answer or a sign-off made on that text is its own row and reads **on v18**, as in *Sasha Harper approved · on v18*. So the approval badge, the **Review v18…** button and the History row show one number for one sign-off, and commenting never moves it.
- Times from today and yesterday name your time zone — *Today 2:03 PM CDT* — so a time copied into a record means the same thing to whoever reads it.
- Each row says who made it. A version a signed-in person created — a save, a comment, an approval, a restore — names that person. A version an agent wrote names the agent and carries an **AI** badge; an agent that works for a person names that person too. A comment, suggestion, question, reply or sign-off request added with an assistant's name typed into the file also names that assistant, marked **AI · self-asserted · via** whoever saved it; one added with no name reads **Unattributed**. A change made to the files outside DraftMesh, for example directly in the store, reads **Changed on disk · unattributed**.

Comments and suggestions live inside the file, so a version captures the prose *and* the discussion around it at that moment.

### Reading just the text changes, or just the decisions

Sign-offs appear in the list as their own rows — **Approved this version** and **Requested changes on this version**, each against the version it was recorded on. The control at the top of the tab reads **All · Text changes · Annotations · Decisions**. **Text changes** keeps the versions that changed what the document says; **Annotations** keeps the ones that only added comments, answers, requests or sign-offs; **Decisions** keeps the document's decision trail on its own. Filtering never renumbers: a version keeps its number whichever view you are in.

Each position appears only where it can do something. **Decisions** needs a decision among the loaded versions, and **Text changes** and **Annotations** need both kinds among them — on a document nobody has commented on or signed off there is nothing to filter, so the control is absent rather than offering an empty view. A history served by an older DraftMesh doesn't say which kind each version is, so it offers no **Text changes** or **Annotations**.

The filter is a view over the versions already loaded, so switching it back loses nothing. **Load older versions** keeps looking further back, and the control appears as soon as there is something to filter.

## Search

Press `⌘ K` (`Ctrl K`), or click the search box in the header.

Before you type, the palette lists your **recent documents** — up to eight, the ones you opened most recently in this browser — so getting back to something is one keystroke. Once you type, results come in two groups:

- **Documents** — one row for each document whose title, path or text has your words, with the words marked. Opening a text match takes you to that place in the document.
- **Related** — other documents with semantically related passages, found by meaning rather than exact words. The relatedness index is built the first time a workspace is searched by meaning; while semantic search is in use, saved edits are added to it within seconds. While that first build runs, Related says "Still indexing" and shows what it has found so far.

The buttons under the search box choose where to look: **This workspace**, **This folder** (the folder of the document you have open, and everything below it) or **All workspaces** (every workspace you can open, without Related). On a wide window, the matching part of the selected document is shown beside the list.

If a word is misspelled and nothing in the documents' text matches, DraftMesh searches for the closest word your documents do use, and says so above the results.

Use `↑` `↓` to move, `Enter` to open, `Esc` to close.

## If something goes wrong

- **A save can't be applied** (someone else changed the document first): the toolbar reads **Conflict**, and DraftMesh never overwrites silently — re-open the latest version and your change can be re-applied. A refused save names who made the change and, for an assistant or the command line, the version the document is now on. When the toolbar reads **Conflict**, **Compare and combine** shows what you changed and what changed since you started side by side, lets you decide each overlapping passage, and saves the combined version; **Save my version** still replaces the saved document with your edits. Other failed saves read **Save failed**, and typing not yet saved reads **Unsaved changes**.
- **"Some documents were not searched"**: a full-text search gives itself a few seconds and stops there rather than leaving you waiting, so on a very large workspace it can run out of time before it has read everything. What it did find is shown and is correct — it is just not the whole workspace, so don't read an empty result as proof that nothing matches. Searching again is the fix; narrowing the words is not, because the documents it missed were never read either.
- **"Semantic search is not available on this DraftMesh"** (when no documents match): this DraftMesh has no meaning-based search wired, so only titles, paths and text are searched, and the Related group never appears; an agent asking its MCP door for mode "semantic" gets the same answer. With **"right now"** in the sentence, meaning-based search is wired but this DraftMesh could not run it for that query — usually because the model failed to load — so Related is absent until it can.
- **A comment lost its text**: it becomes an orphaned comment in the panel rather than disappearing.
- **A bad edit shipped**: find the last good version in history and restore it.
