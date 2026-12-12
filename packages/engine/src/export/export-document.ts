import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { importOptional } from "@draftmesh/platform/optional-module";
import { stripMarkersForReparse } from "../docs/strip-markers.js";
import type { OptionalPdfFontProvider } from "./pdf-font-provider.js";
import { buildSignoffRecord } from "./signoff-record.js";
import type { SignoffRecordInput } from "./signoff-record.js";

export const EXPORT_FORMATS = ["docx", "pdf"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function isExportFormat(value: string): value is ExportFormat {
  return (EXPORT_FORMATS as readonly string[]).includes(value);
}

/**
 * The sign-off record an export may append (issue #1186, spec D11). The
 * `content` the record reads is the one `exportDocument` is given, so the
 * caller passes everything else: `docPath`, the host's version list, the
 * moment, the reader's zone and the host tier.
 */
export type ExportRecordOptions = Omit<SignoffRecordInput, "content">;

export interface ExportResult {
  bytes: Uint8Array;
  contentType: string;
  /** File extension without the dot. */
  extension: string;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};

/**
 * Convert a DraftMesh document's markdown to a downloadable Word or PDF file.
 *
 * Marker comments are stripped first (via THE strip rule in
 * `docs/strip-markers.ts`) — an export is for readers outside DraftMesh and
 * must carry the prose, not serialized comment payloads. The remaining
 * markdown is parsed as GFM (tables, strikethrough, task lists) and rendered.
 *
 * With `opts.record` set (issue #1186, spec D11) a **Sign-off record** section
 * is appended to the parsed tree: the standing decisions as the document
 * holds them, with the version, the text fingerprint and the export time. The
 * strip still runs first and no serialized payload is printed; the record is
 * built from the parsed approval markers of the SAME `markdown`. Without it
 * the bytes are what they always were.
 */
export async function exportDocument(
  markdown: string,
  format: ExportFormat,
  opts: { title: string; pdfFontProvider?: OptionalPdfFontProvider; record?: ExportRecordOptions },
): Promise<ExportResult> {
  const prose = stripMarkersForReparse(markdown);
  const tree = fromMarkdown(prose, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  if (opts.record !== undefined) {
    tree.children.push(...buildSignoffRecord({ ...opts.record, content: markdown }));
  }

  // The Word renderer loads on first use, not at import (#286): `docx`'s ESM
  // build bundles the BROWSER flavor of util-deprecate, which probes
  // `global.localStorage` while the module initializes, and on Node 22+ that
  // getter prints "--localstorage-file was provided without a valid path".
  // Statically imported, that warning rode on every `draftmesh whoami` and
  // every daemon boot for a library only a .docx export needs.
  //
  // The PDF renderer loads lazily for the same reason (#613): the published
  // daemon keeps pdfkit external (it loads its standard-font data relative to
  // its own file — `__dirname` to 0.19, its `#standard-fonts/*` imports from
  // 0.20, #1137), and loading it only on an export keeps it off the boot path
  // of every CLI command. pdfkit is an OPTIONAL package of the published
  // bundle (Phase 7): when it is absent the export rejects with an
  // OptionalModuleMissingError naming it, which the route answers as 501.
  const bytes =
    format === "docx"
      ? await (await import("./docx-renderer.js")).renderDocx(tree, opts.title)
      : await (
          await importOptional("pdfkit", "PDF export", () => import("./pdf-renderer.js"))
        ).renderPdf(tree, opts.title, opts.pdfFontProvider);
  return { bytes, contentType: CONTENT_TYPES[format], extension: format };
}
