// A minimal DraftMesh agent over MCP (the Model Context Protocol).
//
// MCP is a JSON-RPC protocol: a client connects to a server, and calls the server's named "tools"
// with JSON arguments. DraftMesh serves its tools at `/mcp`. This agent uses four of them:
//   list_workspaces → list_docs → read_doc → add_comment
// and leaves one comment on every line of a document that starts with `TODO`.
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const COMMENT_TEXT = "Is this TODO still open? (left by the mcp-agent example)";
// `TODO` at the start of a line, optionally as a list item (`- TODO …` or `* TODO …`).
export const TODO_LINE = /^\s*(?:[-*]\s+)?TODO\b/;

// Call one tool and parse its JSON answer. A refused call comes back as a result with
// `isError: true` (not as a thrown error), so check for it explicitly.
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const first = result.content?.[0];
  const text = first?.type === "text" ? first.text : "";
  if (result.isError === true) throw new Error(`${name} failed: ${text || "no detail"}`);
  return JSON.parse(text);
}

// `workspace` may be a workspace id (`ws`) or its display name (`path`).
async function resolveWorkspace(client, workspace) {
  const listed = await call(client, "list_workspaces", {});
  const rows = Array.isArray(listed) ? listed : (listed.workspaces ?? []);
  const row = rows.find((r) => r.ws === workspace) ?? rows.find((r) => r.path === workspace);
  if (row === undefined) throw new Error(`No workspace named or with id "${workspace}" is visible to this agent.`);
  return row.ws;
}

// The first `.md` document, following `nextCursor` across pages.
async function firstMarkdown(client, workspaceId) {
  let cursor;
  do {
    const page = await call(client, "list_docs", { workspaceId, ...(cursor ? { cursor } : {}) });
    const doc = page.docs.find((d) => d.path.endsWith(".md"));
    if (doc !== undefined) return doc.path;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  throw new Error("This workspace has no .md document.");
}

/**
 * Connect, find the TODO lines of one document and comment on each.
 * @returns {Promise<{ workspaceId: string, path: string, commented: number }>}
 */
export async function runAgent({ url, token, workspace, path, log = console.log }) {
  // Every /mcp request carries the agent token as a bearer credential.
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "draftmesh-mcp-agent-example", version: "1.0.0" });
  try {
    await client.connect(transport);
    const workspaceId = await resolveWorkspace(client, workspace);
    const docPath = path ?? (await firstMarkdown(client, workspaceId));

    // read_doc returns the text and a versionId. Every write names the version it was based on.
    const doc = await call(client, "read_doc", { workspaceId, path: docPath });
    let baseVersionId = doc.versionId;

    const seen = new Set();
    let commented = 0;
    for (const raw of String(doc.content ?? "").split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (!TODO_LINE.test(line)) continue;
      // A comment anchors to a quote of the document text. A repeated line would quote the
      // same text again, so only its first occurrence gets a comment.
      if (seen.has(line)) {
        log(`Skipped a duplicate TODO line: ${line.trim()}`);
        continue;
      }
      seen.add(line);
      const written = await call(client, "add_comment", {
        workspaceId,
        path: docPath,
        baseVersionId,
        anchor: { quote: line },
        text: COMMENT_TEXT,
      });
      // Each write returns the document's new version; base the next write on it.
      if (typeof written.versionId === "string") baseVersionId = written.versionId;
      commented++;
      log(`Commented on: ${line.trim()}`);
    }
    log(`Done: ${commented} comment(s) on ${docPath}.`);
    return { workspaceId, path: docPath, commented };
  } finally {
    // End the session; a failed close must not hide the real error.
    await client.close().catch(() => {});
  }
}

// Run from the command line: `node agent.mjs <workspace> [file.md]`.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DRAFTMESH_MCP_URL || "http://127.0.0.1:4400/mcp";
  const token = process.env.DRAFTMESH_AGENT_TOKEN;
  const [workspace, path] = process.argv.slice(2);
  const fail = (message) => {
    // One line, and never the token.
    const text = String(message);
    const safe = token ? text.split(token).join("<token>") : text;
    process.stderr.write(`mcp-agent: ${safe.split("\n")[0]}\n`);
    process.exit(1);
  };
  if (!token) fail("Set DRAFTMESH_AGENT_TOKEN to the dm_agt_ token printed by `draftmesh agent add`.");
  else if (!workspace) fail("Usage: node agent.mjs <workspace> [file.md]");
  else runAgent({ url, token, workspace, path }).catch((err) => fail(err?.message ?? err));
}
