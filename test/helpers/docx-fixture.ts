// ---------------------------------------------------------------------------
// A real, minimal .docx builder for tests (issue #144).
//
// Both halves of Word support — the browser preview renderer (mammoth →
// sanitized hast → React) and the daemon text extractor (mammoth.extractRawText)
// — must be proved against ACTUAL OOXML, not a stand-in: the whole risk of the
// feature lives in the zip/XML shape. So the fixture is assembled here with
// JSZip rather than committed as an opaque binary, which keeps the document's
// content readable in the test that asserts on it.
//
// The parts are the minimum mammoth actually reads: `[Content_Types].xml` (for
// the image's content type), `_rels/.rels` (→ the main document, → core
// properties), `word/document.xml`, `word/_rels/document.xml.rels` (→ the
// image), `word/numbering.xml` (bullet list; mammoth falls back to this exact
// path with no relationship) and `docProps/core.xml` (`dc:title`).
//
// The image is carried as a VML `<v:imagedata>` rather than a DrawingML
// `<w:drawing>` — mammoth reads both, and VML is a tenth of the XML.
// ---------------------------------------------------------------------------

import JSZip from "jszip";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const V = "urn:schemas-microsoft-com:vml";

/** A 1×1 transparent PNG — the smallest thing that is a real image. */
export const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const ONE_PIXEL_PNG = Uint8Array.from(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));

function para(text: string, style?: string): string {
  const pPr = style === undefined ? "" : `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`;
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

function bullet(text: string): string {
  return (
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>` +
    `<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  );
}

function cell(text: string): string {
  return `<w:tc>${para(text)}</w:tc>`;
}

export interface DocxFixtureOptions {
  /** `dc:title` in docProps/core.xml. Omit for a document with no title set. */
  title?: string;
  /** Rendered as a Heading1 paragraph. */
  heading?: string;
  /** Body paragraphs, in order. */
  paragraphs?: string[];
  /** Bullet-list items. */
  bullets?: string[];
  /** Table rows (each an array of cell texts); the first row is the header. */
  table?: string[][];
  /**
   * A paragraph carrying a style id that `styles.xml` does not define — the
   * canonical shape of "mammoth could not map this", and the fixture for the
   * preview's stated-omission note.
   */
  unmappedStyleParagraph?: string;
  /** Include the 1×1 PNG as an inline image. */
  image?: boolean;
}

/**
 * Build the bytes of a real .docx.
 *
 * Text is inserted into XML verbatim — pass plain ASCII prose, not markup.
 */
export async function buildDocx(options: DocxFixtureOptions = {}): Promise<Uint8Array> {
  const body: string[] = [];
  if (options.heading !== undefined) body.push(para(options.heading, "Heading1"));
  for (const p of options.paragraphs ?? []) body.push(para(p));
  for (const b of options.bullets ?? []) body.push(bullet(b));
  if (options.table !== undefined) {
    const rows = options.table
      .map((row) => `<w:tr>${row.map(cell).join("")}</w:tr>`)
      .join("");
    body.push(`<w:tbl>${rows}</w:tbl>`);
  }
  if (options.unmappedStyleParagraph !== undefined) {
    body.push(para(options.unmappedStyleParagraph, "NotDefinedAnywhere"));
  }
  if (options.image === true) {
    body.push(
      `<w:p><w:r><w:pict><v:shape><v:imagedata r:id="rId9" o:title="pixel"/></v:shape></w:pict></w:r></w:p>`
    );
  }

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:v="${V}" xmlns:o="urn:schemas-microsoft-com:office:office">` +
    `<w:body>${body.join("")}</w:body></w:document>`;

  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Default Extension="png" ContentType="image/png"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
      `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
      `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
      `</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `</Relationships>`
  );
  zip.file("word/document.xml", documentXml);
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId9" Type="${R}/image" Target="media/image1.png"/>` +
      `</Relationships>`
  );
  zip.file(
    "word/numbering.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:numbering xmlns:w="${W}">` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
      `</w:numbering>`
  );
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:styles xmlns:w="${W}">` +
      `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>` +
      `</w:styles>`
  );
  zip.file(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      (options.title === undefined ? "" : `<dc:title>${options.title}</dc:title>`) +
      `</cp:coreProperties>`
  );
  zip.file("word/media/image1.png", ONE_PIXEL_PNG);

  const out = await zip.generateAsync({ type: "uint8array" });
  return out;
}

/** Bytes with the zip magic but no readable OOXML inside — the corrupt fixture. */
export function corruptDocxBytes(): Uint8Array {
  return new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x89, 0xff, 0xfe, 0x00, 0x01, 0x02]);
}
