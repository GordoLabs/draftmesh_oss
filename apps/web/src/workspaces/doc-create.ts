// Create-a-document call for the "New document" affordance (storage#90).
//
// createDoc(ws, path, content) → PUT /v1/workspaces/{ws}/docs/{path} with
// `{ content, baseVersionId: "" }`. The empty base IS the create verb: against
// a path that does not exist it commits a create; against a path that does
// exist it is refused with `base_required` and nothing is overwritten (the
// DocStore contract pins this on both hosts).
//
// Deliberately NOT routed through docSaveStore, for the same reason uploadDoc
// isn't (cloud-workspace-create.ts:13-21): that store's dedup/coalesce state
// machine is bound to the *open* document's autosave, which the shell's save
// UI reads. A create has no open document yet.
//
// The `base_required` arm reads the document back before calling it a
// collision — but ONLY for a path this creator already PUT and whose outcome
// it never saw. A retry that races a succeeded-but-unseen first attempt gets
// `base_required` for the document the user just created — the store's
// identical-bytes no-op sits after the empty-base check — so on a RETRY a
// seed-content match means "my create landed". On a FIRST attempt the same
// byte match proves nothing: an existing, never-edited document holds exactly
// its own seed, so an ungated read-back would silently open someone else's
// document while claiming to have created it (issue #99). A first-attempt
// `base_required` is therefore always a collision, bytes notwithstanding. The
// read-back is `cache: "no-store"`: it re-GETs a URL written milliseconds ago,
// and a cached copy would report a collision against the user's own document.
//
// Comparison is strict byte equality against the content we sent. The error
// direction matters: a mismatch that is really our own document costs one click
// ("Open it"); a loose compare that spuriously matched would open someone
// else's document while claiming we created it. Same direction for the retry
// gate: it lives in per-creator memory, so a page reload between the ambiguous
// attempt and the retry loses it and a genuine retry-race reports name-taken
// against the user's own document — one click, never a silent misdirection.
//
// Failure classification is workspaces-store's, verbatim (envelope carried
// through for verbatim rendering, everything else collapsing to unreachable /
// malformed-response). createDoc never rejects.

import { docFormatForPath, isErrorEnvelope, type DocFormat } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath, parseDocReadBody } from "./doc-read-store";
import { docSavePath, parseSaveBody } from "./doc-save-store";
import { parseDocListPage } from "./docs-store";
import type { ListFailure } from "./list-failure";

/**
 * Formats the blank-doc dialog can create. Deliberately NARROWER than
 * DocFormat: binary formats (issue #139) are opened and downloaded here but
 * never authored from an empty editor buffer, and gref references (issue
 * #143) come from Drive rather than this dialog.
 */
export type CreatableDocFormat = Exclude<
  DocFormat,
  "gref" | "python" | "shell" | "docx" | "xlsx" | "pptx"
>;

/** The text types the app can create — every one of them listable, syncable and text-encoded. */
export const CREATABLE_EXTENSIONS: Readonly<Record<CreatableDocFormat, string>> = {
  markdown: ".md",
  html: ".html",
  json: ".json",
  css: ".css",
  javascript: ".js",
};

/**
 * Outcome of createDoc — never rejects.
 *
 * `name-taken` also covers a `base_required` whose read-back could not be
 * completed: the envelope is authoritative that *something* occupies the path,
 * we just could not confirm it was ours.
 */
export type CreateDocOutcome =
  | { kind: "created"; path: string; versionId: string }
  | { kind: "name-taken"; path: string }
  | { kind: "failed"; failure: ListFailure };

export interface DocCreator {
  /**
   * Create the document at `path` with `content` as its first version.
   * `path` is workspace-relative (no leading slash). Never rejects.
   *
   * `opts.knownExisting`: the caller already knew a document occupied `path`
   * before this attempt (the dialog's drained list). An occupied path means no
   * PUT of ours can have created it, so the retry heal is suppressed for it —
   * a `base_required` here is always a collision, and a cut-off PUT is never
   * treated as possibly-landed.
   */
  createDoc(
    ws: string,
    path: string,
    content: string,
    opts?: { knownExisting?: boolean }
  ): Promise<CreateDocOutcome>;
  /**
   * Whether the workspace already holds any document (issue #707 F21): the
   * first page of its listing is non-empty. `null` when the listing could not
   * be read — the caller cannot tell, and must treat that as "maybe". Optional:
   * a creator without it never claims an answer.
   */
  hasAnyDocument?(ws: string): Promise<boolean | null>;
}

export interface DocCreatorDeps {
  request: DaemonRequest;
  /** Abort each call after this many ms (default 15000 — the PUT carries a body). */
  timeoutMs?: number;
}

/**
 * Seed content for a new document, by format. Never empty: a blank page makes
 * the user guess, and a zero-byte `.json` is invalid JSON — DraftMesh refuses
 * to save it, so a new JSON document could not be saved from Code mode.
 *
 * `name` is the display name the user typed (extension included or not); it is
 * used verbatim so the heading matches what they asked for.
 */
export function seedContentFor(format: DocFormat, name: string): string {
  if (format === "css" || format === "javascript") return "/* New source file */\n";
  if (format === "json") return "{}\n";
  if (format === "html") {
    return [
      "<!doctype html>",
      '<html lang="en">',
      "  <head>",
      '    <meta charset="utf-8" />',
      `    <title>${escapeHtmlText(name)}</title>`,
      "  </head>",
      "  <body>",
      `    <h1>${escapeHtmlText(name)}</h1>`,
      "  </body>",
      "</html>",
      "",
    ].join("\n");
  }
  return `# ${name}\n`;
}

/** Minimal text escaping so a typed name can never open a tag in the seed. */
function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Compose the workspace-relative path for a new document from the destination
 * folder, the typed name, and the chosen type.
 *
 * The chosen type supplies the extension, EXCEPT when the name already ends in
 * one of the creatable extensions — that is respected as-is rather than
 * double-suffixed (`notes.md` never becomes `notes.md.md`).
 *
 * Returns the resulting `format` alongside the path, derived from the path
 * itself rather than from the dropdown: typing `data.json` under type Markdown
 * produces a `.json` file, and its seed must be `{}\n`, not a heading. Callers
 * pass this `format` to `seedContentFor` so the two can never disagree.
 *
 * Path *safety* is not checked here — the dialog validates inline and the
 * server envelope is surfaced verbatim for anything else.
 */
export function composeNewDocPath(
  folder: string,
  name: string,
  type: CreatableDocFormat
): { path: string; format: DocFormat } {
  const trimmedName = name.trim();
  const lower = trimmedName.toLowerCase();
  const alreadySuffixed = Object.values(CREATABLE_EXTENSIONS).some((ext) => lower.endsWith(ext));
  const fileName = alreadySuffixed ? trimmedName : `${trimmedName}${CREATABLE_EXTENSIONS[type]}`;

  const trimmedFolder = folder.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const path = trimmedFolder === "" ? fileName : `${trimmedFolder}/${fileName}`;

  return { path, format: docFormatForPath(path) };
}

type SendInit = NonNullable<Parameters<DaemonRequest>[1]>;

export function createDocCreator(deps: DocCreatorDeps): DocCreator {
  const timeoutMs = deps.timeoutMs ?? 15000;

  // Targets of a PUT whose outcome this creator never learned — the write may
  // have landed without us seeing the versionId. This is the precondition for
  // the base_required read-back heal below: only an AMBIGUOUS earlier attempt
  // makes "the bytes match what I sent" evidence of "my create landed" (#99).
  // Keyed `${ws}\0${path}` (NUL appears in neither). Bounded: one entry per
  // distinct ambiguous create target, removed on any resolved outcome.
  const unseenPuts = new Set<string>();

  /**
   * Issue one request and hand back the response plus its parsed body, or a
   * classified failure. A `null` body (unparseable) is a legitimate success
   * value here — each caller decides whether it can use it.
   */
  async function send(
    path: string,
    init: SendInit
  ): Promise<{ ok: true; body: unknown } | { ok: false; failure: ListFailure }> {
    const controller = new AbortController();
    // The timer stays armed until the body is fully consumed, so an abort
    // mid-body still routes to the unreachable path.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(path, { ...init, signal: controller.signal });
    } catch {
      clearTimeout(timer);
      return { ok: false, failure: { kind: "unreachable" } };
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      if (isErrorEnvelope(body)) {
        return { ok: false, failure: { kind: "envelope", envelope: body } };
      }
      return { ok: false, failure: { kind: "unreachable" } };
    }
    return { ok: true, body };
  }

  /**
   * Read the document back after a `base_required`. Distinguishes "our bytes
   * are there" (our own create landed on a retry) from "someone else's bytes
   * are there" (ambiguity resolved: our write provably never landed) from "the
   * read itself failed" (still ambiguous — only this leaves the gate armed).
   */
  async function readBack(
    ws: string,
    path: string,
    content: string
  ): Promise<{ kind: "match"; versionId: string } | { kind: "mismatch" } | { kind: "unknown" }> {
    const sent = await send(docReadPath(ws, path), { method: "GET", cache: "no-store" });
    if (!sent.ok) return { kind: "unknown" };
    const parsed = parseDocReadBody(sent.body);
    if (parsed === null) return { kind: "unknown" };
    if (parsed.content !== content) return { kind: "mismatch" };
    return { kind: "match", versionId: parsed.versionId };
  }

  async function doCreate(
    ws: string,
    path: string,
    content: string,
    knownExisting: boolean
  ): Promise<CreateDocOutcome> {
    const key = `${ws}\u0000${path}`;
    // A path the caller knew was occupied before this attempt cannot hold a
    // create of ours — an empty-base PUT against an occupied path can only be
    // refused. Disarm any stale mark and never re-arm below: a cut-off PUT
    // here has provably not landed, and healing would re-open #99's silent
    // open through a transport blip.
    if (knownExisting) unseenPuts.delete(key);
    const sent = await send(docSavePath(ws, path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, baseVersionId: "" }),
    });

    if (!sent.ok) {
      if (sent.failure.kind === "envelope" && sent.failure.envelope.code === "base_required") {
        // The client maps this itself — it knows it issued a create — rather
        // than surfacing the envelope's stale-save recovery guidance, which
        // would be nonsense here. The read-back heal runs ONLY when an earlier
        // attempt at this exact target went unresolved: a first-attempt
        // base_required is a collision even when the bytes match, because an
        // untouched existing document holds exactly its own seed (#99).
        if (unseenPuts.has(key)) {
          const read = await readBack(ws, path, content);
          if (read.kind === "match") {
            unseenPuts.delete(key);
            return { kind: "created", path, versionId: read.versionId };
          }
          // Someone else's bytes resolve the ambiguity too — our write is
          // provably not there, so the mark must not outlive this answer: were
          // the path later freed and re-taken by a seed-identical stranger, a
          // stale mark would heal that document into a silent open. Only a
          // read-back that itself failed leaves the gate armed.
          if (read.kind === "mismatch") unseenPuts.delete(key);
        }
        return { kind: "name-taken", path };
      }
      // `unreachable` means the PUT was cut off mid-flight — it MAY have
      // landed, which is exactly the ambiguity the heal exists for. A definite
      // envelope refusal means it did not land; never arm the gate for those.
      if (sent.failure.kind === "unreachable" && !knownExisting) unseenPuts.add(key);
      return { kind: "failed", failure: sent.failure };
    }

    const parsed = parseSaveBody(sent.body);
    if (parsed === null) {
      // A 200 whose body we could not use: the create DID land, we just never
      // saw the versionId — the other ambiguous outcome the heal covers.
      unseenPuts.add(key);
      return { kind: "failed", failure: { kind: "malformed-response" } };
    }
    unseenPuts.delete(key);
    return { kind: "created", path, versionId: parsed.versionId };
  }

  async function hasAnyDocument(ws: string): Promise<boolean | null> {
    const sent = await send(`/v1/workspaces/${encodeURIComponent(ws)}/docs?pageSize=1`, {
      method: "GET",
      cache: "no-store",
    });
    if (!sent.ok) return null;
    const page = parseDocListPage(sent.body);
    if (page === null) return null;
    return page.docs.length > 0 || page.nextCursor !== null;
  }

  return {
    hasAnyDocument: (ws) => hasAnyDocument(ws).catch((): null => null),
    createDoc: (ws, path, content, opts) =>
      // doCreate is written to never throw; last-resort net for the
      // never-rejects contract.
      doCreate(ws, path, content, opts?.knownExisting === true).catch(
        (): CreateDocOutcome => ({ kind: "failed", failure: { kind: "unreachable" } })
      ),
  };
}
