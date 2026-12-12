// ---------------------------------------------------------------------------
// A real, minimal .pptx builder for tests (issue #146).
//
// Both halves of PowerPoint support — the browser slide cards and the daemon
// text extractor — run the SAME reader (packages/engine/src/docs/ooxml/pptx.ts),
// so the reader has to be proved against ACTUAL PresentationML: the whole risk
// of the feature is in the zip/XML/rels shape, not in the code above it. The
// deck is therefore assembled here part-by-part rather than committed as an
// opaque binary, which also keeps every asserted value readable in the test.
//
// What the builder can express is exactly the set of live branches in the
// reader: a title placeholder, body placeholders, a plain (non-placeholder)
// shape, a grouped shape, a table inside a `p:graphicFrame`, footer/slide-
// number furniture, speaker notes (with their own furniture), embedded and
// LINKED images, an unrenderable media format — and, with `crossedRels`, a
// deck whose slide part NAMES and relationship ids both run counter to slide
// order, which is the everyday shape a reader ignoring `p:sldIdLst` gets
// wrong.
// ---------------------------------------------------------------------------

import { zipSync, strToU8 } from "fflate";

export interface PptxImageSpec {
  /** File name inside ppt/media (its extension decides renderability). */
  name: string;
  /** Bytes; a tiny stand-in is fine — nothing decodes them. */
  bytes?: Uint8Array;
  /** Reference it as `r:link` (external) rather than `r:embed`. */
  linked?: boolean;
}

export interface PptxSlideSpec {
  /** Text of the `p:ph type="title"` shape, if the slide has one. */
  title?: string;
  /** Paragraphs in a body placeholder. */
  body?: string[];
  /** Paragraphs in a shape with no `p:ph` at all — body text all the same. */
  plain?: string[];
  /** Paragraphs inside a `p:grpSp` → `p:sp`, to prove the shape stack. */
  grouped?: string[];
  /** Cells of a `p:graphicFrame` → `a:tbl`; each is its own paragraph. */
  table?: string[];
  /** ONE body paragraph whose runs are separated by `<a:br/>` line breaks. */
  lineBreaks?: string[];
  /** Footer / slide-number furniture the reader must NOT surface. */
  footer?: string;
  slideNumber?: string;
  /** Speaker-notes paragraphs. */
  notes?: string[];
  /** A `p:ph type="sldImg"` thumbnail on the notes page — furniture. */
  notesThumbnail?: boolean;
  images?: PptxImageSpec[];
}

export interface PptxFixtureOptions {
  slides: PptxSlideSpec[];
  /** `dc:title` in docProps/core.xml. Omit for a deck with none. */
  title?: string;
  /**
   * Give slide part names AND relationship ids the reverse of deck order, so
   * slide order can only be right if `p:sldIdLst` is honoured through rels.
   */
  crossedRels?: boolean;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

/** A `p:sp` with an optional placeholder type, holding one paragraph each. */
function shape(paragraphs: string[], ph: string | undefined): string {
  if (paragraphs.length === 0) return "";
  const placeholder = ph === undefined ? "" : `<p:ph type="${ph}"/>`;
  const body = paragraphs
    .map((line) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${escapeXml(line)}</a:t></a:r></a:p>`)
    .join("");
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr>` +
    `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`
  );
}

/**
 * One paragraph whose runs are separated by `<a:br/>` — the shape every deck
 * that wraps a line by hand has, and the one where a reader that ignores the
 * break glues the words on either side of it into one.
 */
function brokenLineShape(lines: string[]): string {
  if (lines.length === 0) return "";
  const runs = lines
    .map((line) => `<a:r><a:rPr lang="en-US"/><a:t>${escapeXml(line)}</a:t></a:r>`)
    .join("<a:br/>");
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="wrap"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p>${runs}</a:p></p:txBody></p:sp>`
  );
}

/** A table in a graphicFrame — text enclosed by no `p:sp` whatsoever. */
function tableFrame(cells: string[]): string {
  if (cells.length === 0) return "";
  const tcs = cells
    .map(
      (cell) =>
        `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${escapeXml(cell)}</a:t></a:r></a:p></a:txBody></a:tc>`
    )
    .join("");
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="t"/></p:nvGraphicFramePr>` +
    `<p:xfrm/><a:graphic><a:graphicData><a:tbl><a:tr h="370">${tcs}</a:tr></a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`
  );
}

function pictures(images: PptxImageSpec[], relIdFor: (index: number) => string): string {
  return images
    .map((image, at) => {
      const ref =
        image.linked === true ? `r:link="${relIdFor(at)}"` : `r:embed="${relIdFor(at)}"`;
      return (
        `<p:pic><p:nvPicPr><p:cNvPr id="${10 + at}" name="p${at}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
        `<p:blipFill><a:blip ${ref}/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr/></p:pic>`
      );
    })
    .join("");
}

function slideXml(spec: PptxSlideSpec, relIdFor: (index: number) => string): string {
  const shapes =
    (spec.title === undefined ? "" : shape([spec.title], "title")) +
    shape(spec.body ?? [], "body") +
    shape(spec.plain ?? [], undefined) +
    (spec.grouped === undefined || spec.grouped.length === 0
      ? ""
      : `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="g"/></p:nvGrpSpPr><p:grpSpPr/>` +
        shape(spec.grouped, undefined) +
        `</p:grpSp>`) +
    brokenLineShape(spec.lineBreaks ?? []) +
    tableFrame(spec.table ?? []) +
    (spec.footer === undefined ? "" : shape([spec.footer], "ftr")) +
    (spec.slideNumber === undefined ? "" : shape([spec.slideNumber], "sldNum")) +
    pictures(spec.images ?? [], relIdFor);

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/></p:nvGrpSpPr><p:grpSpPr/>` +
    shapes +
    `</p:spTree></p:cSld></p:sld>`
  );
}

function notesXml(spec: PptxSlideSpec): string {
  const thumbnail = spec.notesThumbnail === true ? shape(["7"], "sldImg") : "";
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree>` +
    thumbnail +
    shape(spec.notes ?? [], "body") +
    shape(["7"], "sldNum") +
    `</p:spTree></p:cSld></p:notes>`
  );
}

const RELS_NS = `xmlns="http://schemas.openxmlformats.org/package/2006/relationships"`;
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A real .pptx: OPC container, presentation, rels, slides, notes, media. */
export function buildPptx(options: PptxFixtureOptions): Uint8Array {
  const { slides, crossedRels = false } = options;
  const count = slides.length;
  const parts: Record<string, Uint8Array> = {};

  const entries = slides.map((spec, at) => {
    const ordinal = crossedRels ? count - at : at + 1;
    // Notes parts are numbered INDEPENDENTLY of the slides they belong to,
    // and in the opposite order: slide1.xml's notes are never notesSlide1.xml,
    // and never the first notes part either. Real decks reach this the moment
    // a slide is deleted or duplicated — and with the numbering aligned, a
    // reader pairing notesSlideN with slideN passes every notes assertion in
    // the suite, which leaves the rule the reader's header states untested.
    const notesOrdinal = count * 2 - at;
    return {
      spec,
      relId: `rId${100 + ordinal}`,
      file: `slide${ordinal}.xml`,
      path: `ppt/slides/slide${ordinal}.xml`,
      notesFile: `notesSlide${notesOrdinal}.xml`,
      notesPath: `ppt/notesSlides/notesSlide${notesOrdinal}.xml`,
    };
  });

  for (const entry of entries) {
    const images = entry.spec.images ?? [];
    const imageRelId = (index: number): string => `rIdImg${index + 1}`;
    parts[entry.path] = strToU8(slideXml(entry.spec, imageRelId));

    const rels: string[] = [];
    if (entry.spec.notes !== undefined || entry.spec.notesThumbnail === true) {
      parts[entry.notesPath] = strToU8(notesXml(entry.spec));
      rels.push(
        `<Relationship Id="rIdNotes" Type="${REL_TYPE}/notesSlide" Target="../notesSlides/${entry.notesFile}"/>`
      );
    }
    images.forEach((image, at) => {
      if (image.linked === true) {
        rels.push(
          `<Relationship Id="${imageRelId(at)}" Type="${REL_TYPE}/image" Target="https://example.invalid/${image.name}" TargetMode="External"/>`
        );
        return;
      }
      parts[`ppt/media/${image.name}`] = image.bytes ?? strToU8(`fake-bytes-${image.name}`);
      rels.push(
        `<Relationship Id="${imageRelId(at)}" Type="${REL_TYPE}/image" Target="../media/${image.name}"/>`
      );
    });
    // Layout rel: present on every real slide, and never a slide of its own.
    rels.push(
      `<Relationship Id="rIdLayout" Type="${REL_TYPE}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`
    );
    parts[`ppt/slides/_rels/${entry.file}.rels`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships ${RELS_NS}>${rels.join("")}</Relationships>`
    );
  }

  parts["[Content_Types].xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Default Extension="png" ContentType="image/png"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `</Types>`
  );

  parts["_rels/.rels"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships ${RELS_NS}>` +
      `<Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="ppt/presentation.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `</Relationships>`
  );

  parts["ppt/presentation.xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      // A master list first: its rels are in the same file, and a reader that
      // took every Relationship as a slide would render the master as one.
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>` +
      entries
        // `id` is a numeric slide id, deliberately unrelated to the rel.
        .map((entry, at) => `<p:sldId id="${256 + at}" r:id="${entry.relId}"/>`)
        .join("") +
      `</p:sldIdLst></p:presentation>`
  );

  parts["ppt/_rels/presentation.xml.rels"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships ${RELS_NS}>` +
      entries
        .map(
          (entry) =>
            `<Relationship Id="${entry.relId}" Type="${REL_TYPE}/slide" Target="slides/${entry.file}"/>`
        )
        .join("") +
      `<Relationship Id="rIdMaster" Type="${REL_TYPE}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
      `<Relationship Id="rIdTheme" Type="${REL_TYPE}/theme" Target="theme/theme1.xml"/>` +
      `</Relationships>`
  );

  parts["ppt/slideMasters/slideMaster1.xml"] = strToU8(
    `<?xml version="1.0"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`
  );
  parts["ppt/slideLayouts/slideLayout1.xml"] = strToU8(
    `<?xml version="1.0"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>` +
      // Prompt text a reader must never surface as the author's content.
      shape(["Click to add title"], "title") +
      `</p:spTree></p:cSld></p:sldLayout>`
  );

  parts["docProps/core.xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      (options.title === undefined ? "" : `<dc:title>${escapeXml(options.title)}</dc:title>`) +
      `</cp:coreProperties>`
  );

  return zipSync(parts);
}

/** A 1×1 PNG — real bytes, so an `<img src="data:…">` is not a lie. */
export function tinyPngBytes(): Uint8Array {
  const base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

/** Bytes that are not a zip at all — the "damaged deck" case. */
export function corruptPptxBytes(): Uint8Array {
  return strToU8("PK this is not really a deck");
}

/** `slideCount` slides of `perSlide` short paragraphs, for the cap tests. */
export function buildLargePptx(slideCount: number, perSlide = 4): Uint8Array {
  const slides: PptxSlideSpec[] = [];
  for (let n = 1; n <= slideCount; n += 1) {
    const body: string[] = [];
    for (let p = 1; p <= perSlide; p += 1) body.push(`s${n}p${p} ${"filler ".repeat(20)}`);
    slides.push({ title: `Slide ${n}`, body });
  }
  return buildPptx({ slides });
}
