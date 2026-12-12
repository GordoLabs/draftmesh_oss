// The OPC core properties every Office format carries at the same path
// (issue #145). Only `dc:title` is read: it is the one field MCP `read_doc`
// surfaces, and the only one a reader can honestly call authored metadata.

import { firstElementText } from "./xml.js";

/** The OPC-standard location. There is no alias. */
export const CORE_PROPS_PATH = "docProps/core.xml";

/**
 * Ceiling on a returned title — the ONE bound on it anywhere.
 *
 * `dc:title` is attacker-supplied and deflates ferociously (a 5 KB Office file
 * can carry a 5,000,000-character title), and nothing downstream bounds it:
 * `runExtraction` truncates `text` and passes `title` through untouched, the
 * extraction cache charges only `text.length` against its budget, and MCP
 * `read_doc` puts the whole thing on an envelope its own comment calls
 * "bounded metadata, never bytes" — JSON.stringify'd into an agent's context.
 *
 * 300 characters is far past any authored title and far short of mattering to
 * any of those. A longer one is CLIPPED rather than dropped: a clipped title
 * still identifies the document, an absent one does not.
 */
export const MAX_TITLE_CHARS = 300;

/**
 * The author-set `dc:title` from an already-read `docProps/core.xml`, or
 * undefined. A missing part, an absent element and a whitespace-only value all
 * mean "no title" — never a failure: a document with no title is the common
 * case, and it must not cost the body text.
 */
export function coreTitleFrom(coreXml: string | undefined): string | undefined {
  if (coreXml === undefined) return undefined;
  const raw = firstElementText(coreXml, "dc:title");
  if (raw === undefined) return undefined;
  const title = raw.trim();
  if (title.length === 0) return undefined;
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1)}…` : title;
}
