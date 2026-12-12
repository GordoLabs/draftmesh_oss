// ---------------------------------------------------------------------------
// What a document path, a workspace name and a request path must be before
// the CLI sends anything (#1648 review).
//
// A path is encoded one segment at a time, and encodeURIComponent leaves `.`
// and `..` as they are; `new URL(pathname, origin)` then resolves them. So
// `doc read ../../<otherWs>/docs/x.md --ws <W>` used to ask for
// `/v1/workspaces/<otherWs>/docs/x.md`: the request left the workspace the
// caller named, and the output still named <W>. Two checks close that:
//
//   1. `docPathProblem` / `workspaceProblem`, at parse time: a usage error
//      (exit 2) before any request. Every verb that takes a document path
//      runs it (verbs.ts `parseVerbInvocation`, doc-delete.ts).
//   2. `requestUrl`, where a request is built: the URL the request will go to
//      must have exactly the path that was written. Every hosted request
//      path goes through it (hosted-client.ts `send`, workspace-archive.ts,
//      doc-delete.ts), so an argument no parser checked — a marker id of
//      `..`, a workspace from DRAFTMESH_WS — cannot move a request either.
//
// Import-free on purpose: verbs.ts and the plain HTTP verbs all load it.
// ---------------------------------------------------------------------------

/**
 * Why `path` cannot name one file in a workspace, else null. An empty
 * segment (`x//a.md`, a leading or trailing `/`) is refused too: the host
 * collapses it, so the act would land on a path other than the one reported.
 */
export function docPathProblem(path: string): string | null {
  if (path === "") return "the path is empty.";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return `'${path}' has a '.' or '..' segment. Name the file by its path from the workspace root (for example specs/old.md).`;
  }
  if (segments.some((segment) => segment === "")) {
    return `'${path}' has an empty segment (a leading, trailing or doubled '/'). Name the file by its path from the workspace root (for example specs/old.md).`;
  }
  return null;
}

/**
 * Why `workspace` cannot be sent as a workspace id, else null. Any other
 * value is one encoded segment (`/`, `?` and `#` are percent-encoded), so it
 * can only ever name a workspace.
 */
export function workspaceProblem(workspace: string): string | null {
  if (workspace.trim() === "") return "the workspace is empty.";
  if (workspace === "." || workspace === "..") return `'${workspace}' is not a workspace id or name.`;
  return null;
}

/** A request path that would not arrive as written. */
export class RequestPathRefusedError extends Error {
  constructor(pathname: string) {
    super(
      `draftmesh: refused to send a request for '${pathname}': a '.' or '..' in a workspace, path or marker id ` +
        "would send it somewhere other than the place it names. Nothing was sent."
    );
    this.name = "RequestPathRefusedError";
  }
}

/**
 * The URL for `pathname` on `origin`, or a throw when the request would go
 * anywhere but that exact path under `/v1/` (a dot segment the URL parser
 * resolved, a second origin, a query smuggled into the path).
 */
export function requestUrl(pathname: string, origin: string): URL {
  const url = new URL(pathname, origin);
  if (
    !pathname.startsWith("/v1/") ||
    url.pathname !== pathname ||
    url.origin !== new URL(origin).origin ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new RequestPathRefusedError(pathname);
  }
  return url;
}
