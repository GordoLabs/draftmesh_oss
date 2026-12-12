// ---------------------------------------------------------------------------
// PowerPoint (.pptx) deck reader (issue #146) — the ONE parse both halves of
// PowerPoint support run: the browser slide-card preview
// (apps/web/.../pptx-renderer.tsx) and the daemon text extractor
// (apps/daemon/src/extractors/pptx-extractor.ts). Sharing it is the point, as
// it is for .docx and .xlsx: a deck whose preview and whose search snippet
// disagree about what a slide says would be worse than either being absent.
//
// WHAT IT READS:
//
//   ppt/presentation.xml            slide ORDER (p:sldIdLst → p:sldId/@r:id)
//   ppt/_rels/presentation.xml.rels those r:ids → ppt/slides/slideN.xml
//   ppt/slides/slideN.xml           title + body paragraphs, image rIds
//   ppt/slides/_rels/…​.xml.rels     that slide's notesSlide and its media
//   ppt/notesSlides/notesSlideN.xml speaker notes
//   ppt/media/*                     embedded images (renderer only, opt-in)
//
// SLIDE ORDER COMES FROM sldIdLst, THROUGH THE RELS FILE — never from the part
// NAME and never from `p:sldId/@id`. `slide7.xml` is routinely the third slide
// of a deck that has had slides deleted and reordered, and `@id` is a numeric
// slide id, not a relationship. The same rule governs notes: a slide's notes
// part is whichever rel of Type `…/notesSlide` its OWN rels file names, not
// `notesSlideN.xml` for the same N.
//
// WHAT IT DOES NOT DO: no layout, no geometry, no theme, no fonts, no colours,
// no animation, no charts, no SmartArt shapes-as-pictures. Placeholder PROMPT
// text ("Click to add title") is deliberately not read: it lives in the
// slideLayout, and pulling it in would render a designer's boilerplate as if
// the author had typed it. Boilerplate placeholder shapes on the slide itself
// — slide number, date, footer, and the notes page's slide thumbnail — are
// skipped for the same reason: a stray "7" on every card is noise, not
// content. The fidelity target is READABLE, not print-faithful; the Download
// button is the faithful one, and the surfaces above say so.
//
// TABLE TEXT IS CONTENT. Paragraphs are collected at the `a:p` level whatever
// encloses them, so a `p:graphicFrame` → `a:tbl` → `a:tc` → `a:txBody` cell is
// read like any other body text. A reader that flushed only on `p:sp` close
// would silently drop every table on the deck.
//
// EVERY BOUND IS EXPLICIT and composes with zip.ts's: parts are size-checked
// before inflation, slides are capped per deck, a whole-deck CHARACTER budget
// stops the walk wherever it runs out, and images (which the extractor never
// asks for) carry their own much smaller ceilings. Exceeding a bound is always
// a REPORTED shortfall — never a throw, never a silent short read.
// ---------------------------------------------------------------------------

import { coreTitleFrom, CORE_PROPS_PATH } from "./core-props.js";
import { scanXml } from "./xml.js";
import type { XmlAttrs } from "./xml.js";
import {
  MAX_MEDIA_PART_BYTES,
  MAX_TOTAL_MEDIA_BYTES,
  MAX_TOTAL_PART_BYTES,
  readOoxmlBinaryParts,
  readOoxmlTextParts,
  resolveRelTarget,
} from "./zip.js";

const PRESENTATION_PATH = "ppt/presentation.xml";
const PRESENTATION_RELS_PATH = "ppt/_rels/presentation.xml.rels";
/** Relationship targets in presentation.xml.rels resolve against `ppt/`. */
const PRESENTATION_DIR = "ppt";

/**
 * Placeholder types whose text is furniture, not content: the slide number,
 * the date, the footer, and (on a notes page) the thumbnail of the slide.
 */
const FURNITURE_PLACEHOLDERS = new Set(["sldNum", "dt", "ftr", "sldImg"]);
const TITLE_PLACEHOLDERS = new Set(["title", "ctrTitle"]);

/** Browser-renderable raster formats. EMF/WMF/TIFF are stated, not shown. */
const IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  svg: "image/svg+xml",
};

export interface PptxImage {
  /** The media part's path inside the container — a stable React key. */
  path: string;
  /** A browser-renderable MIME type; unrenderable media never gets here. */
  contentType: string;
  bytes: Uint8Array;
}

export interface PptxSlide {
  /** 1-based position in the deck's own order — what a reader counts. */
  number: number;
  /** The title placeholder's text, when the slide has one. */
  title?: string;
  /** Every other paragraph on the slide, in document order. */
  body: string[];
  /** Speaker-notes paragraphs, in document order. */
  notes: string[];
  /** Embedded images, only when `includeImages` asked for them. */
  images: PptxImage[];
  /**
   * Pictures on the slide that are NOT shown here: linked (not embedded)
   * images, formats no browser renders (EMF/WMF/TIFF — common in real decks),
   * and media refused by the size ceilings. Stated by the surface above.
   */
  imagesOmitted: number;
  /**
   * The slide's part could not be read — absent, refused for size, or past the
   * point where the character budget stopped the walk. The card still appears:
   * a numbered-but-unread slide is honest, a missing one is a lie about the
   * deck's length.
   */
  unread: boolean;
}

export interface PptxDeck {
  slides: PptxSlide[];
  /** Slides past `maxSlides`, listed nowhere — stated by the surface. */
  slidesOmitted: number;
  /** The character budget ran out, or a needed part was too large to read. */
  truncated: boolean;
  /** The author-set `dc:title`, when the deck carries one. */
  title?: string;
}

export interface ReadPptxOptions {
  /** Slides read per deck. */
  maxSlides?: number;
  /** Whole-deck ceiling on retained text; stops the walk when hit. */
  maxChars?: number;
  /** Inflate embedded images too. OFF by default: they are renderer-only. */
  includeImages?: boolean;
  /** Per-part uncompressed-size ceiling for XML parts (see zip.ts). */
  maxPartBytes?: number;
  /** Whole-read uncompressed-size ceiling across XML parts (see zip.ts). */
  maxTotalBytes?: number;
  /** Per-image and whole-deck image ceilings (see zip.ts). */
  maxImageBytes?: number;
  maxTotalImageBytes?: number;
}

/** Defaults are the PREVIEW's caps — the extractor passes its own. */
export const DEFAULT_MAX_SLIDES = 200;
export const DEFAULT_MAX_CHARS = 1_000_000;

/** The MIME type for a media part, or undefined when no browser shows it. */
export function imageContentType(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return undefined;
  return IMAGE_CONTENT_TYPES[path.slice(dot + 1).toLowerCase()];
}

/** r:id → part path, resolved against `baseDir`. */
function readRelTargets(xml: string, baseDir: string): Map<string, { path: string; type: string }> {
  const targets = new Map<string, { path: string; type: string }>();
  scanXml(xml, {
    open(name, attrs) {
      if (name !== "Relationship") return;
      const id = attrs["Id"];
      const target = attrs["Target"];
      if (id === undefined || target === undefined) return;
      // An External target is a URL, not a part: a linked image or hyperlink.
      if (attrs["TargetMode"] === "External") return;
      targets.set(id, { path: resolveRelTarget(baseDir, target), type: attrs["Type"] ?? "" });
    },
  });
  return targets;
}

/** Slide r:ids in deck order, straight from `p:sldIdLst`. */
function readSlideRelIds(xml: string): string[] {
  const ids: string[] = [];
  let inList = false;
  scanXml(xml, {
    open(name, attrs) {
      if (name === "p:sldIdLst") inList = true;
      else if (inList && name === "p:sldId") {
        // `id` is a numeric slide id, NOT a relationship — only r:id routes.
        const rel = attrs["r:id"] ?? attrs["relationships:id"];
        if (rel !== undefined) ids.push(rel);
      }
    },
    close(name) {
      if (name === "p:sldIdLst") inList = false;
    },
  });
  return ids;
}

interface ShapeText {
  /** Paragraphs under a title placeholder. */
  title: string[];
  /** Every other paragraph, in document order. */
  body: string[];
  /** Characters retained — charged against the deck's budget. */
  chars: number;
  /** The budget ran out mid-slide. */
  budgetHit: boolean;
}

/**
 * Collect a slide's (or notes page's) text.
 *
 * Paragraphs are gathered at `a:p` unconditionally and CLASSIFIED by whichever
 * placeholder shape encloses them, because the two live in different subtrees:
 * `p:ph type="title"` is inside `p:nvSpPr`, the text arrives later inside
 * `p:txBody`, and table cells are enclosed by no `p:sp` at all. `p:grpSp`
 * nests shapes, so the enclosing shape is a STACK, not a variable.
 */
function scanSlideText(xml: string, charBudget: number): ShapeText {
  const title: string[] = [];
  const body: string[] = [];
  let chars = 0;
  let budgetHit = false;

  // One frame per open p:sp. `ph` is undefined for a plain (non-placeholder)
  // shape, which is body text like any other.
  const shapes: { ph: string | undefined }[] = [];
  let paragraph: string | null = null;
  let textDepth = 0;

  const current = (): string | undefined => shapes[shapes.length - 1]?.ph;

  scanXml(xml, {
    open(name: string, attrs: XmlAttrs) {
      switch (name) {
        case "p:sp":
          shapes.push({ ph: undefined });
          return;
        case "p:ph": {
          const frame = shapes[shapes.length - 1];
          if (frame !== undefined) frame.ph = attrs["type"] ?? "body";
          return;
        }
        case "a:p":
          paragraph = "";
          return;
        case "a:br":
          // A SOFT LINE BREAK inside a paragraph carries no text of its own,
          // so the runs on either side of it are adjacent in the XML and glue
          // together without this: "Revenue" + <a:br/> + "up 40%" reads as
          // "Revenueup 40%", in the search index as much as on the card. A
          // space is the right stand-in — a card lists a paragraph as one
          // line, and the collapse below normalises whatever it lands beside.
          // (This is the same class of bug the .docx extractor's header cites
          // as its reason not to hand-roll a `<w:t>` scrape.)
          if (paragraph !== null) paragraph += " ";
          return;
        case "a:t":
          textDepth += 1;
          return;
        default:
          return;
      }
    },
    text(value) {
      if (paragraph !== null && textDepth > 0) paragraph += value;
    },
    close(name) {
      switch (name) {
        case "p:sp":
          shapes.pop();
          return;
        case "a:t":
          if (textDepth > 0) textDepth -= 1;
          return;
        case "a:p": {
          const text = (paragraph ?? "").replace(/\s+/gu, " ").trim();
          paragraph = null;
          if (text.length === 0) return;
          const ph = current();
          if (ph !== undefined && FURNITURE_PLACEHOLDERS.has(ph)) return;
          if (chars + text.length > charBudget) {
            budgetHit = true;
            return false;
          }
          chars += text.length;
          if (ph !== undefined && TITLE_PLACEHOLDERS.has(ph)) title.push(text);
          else body.push(text);
          return;
        }
        default:
          return;
      }
    },
  });

  return { title, body, chars, budgetHit };
}

/**
 * The `r:embed` ids of a slide's pictures, in document order and deduped.
 *
 * `r:link` is deliberately not collected: a linked picture's bytes are not in
 * the container at all, so it can only ever be a stated omission — which is
 * what the count it feeds says.
 */
function readBlipRefs(xml: string): { embeds: string[]; linked: number } {
  const embeds: string[] = [];
  const seen = new Set<string>();
  let linked = 0;
  scanXml(xml, {
    open(name, attrs) {
      if (name !== "a:blip") return;
      const embed = attrs["r:embed"];
      if (embed === undefined) {
        if (attrs["r:link"] !== undefined) linked += 1;
        return;
      }
      if (seen.has(embed)) return;
      seen.add(embed);
      embeds.push(embed);
    },
  });
  return { embeds, linked };
}

/** The rels part for a part path: `a/b/c.xml` → `a/b/_rels/c.xml.rels`. */
function relsPathFor(partPath: string): string {
  const cut = partPath.lastIndexOf("/");
  const dir = cut === -1 ? "" : partPath.slice(0, cut);
  const file = cut === -1 ? partPath : partPath.slice(cut + 1);
  return `${dir === "" ? "" : `${dir}/`}_rels/${file}.rels`;
}

function dirOf(partPath: string): string {
  const cut = partPath.lastIndexOf("/");
  return cut === -1 ? "" : partPath.slice(0, cut);
}

/** Pictures one slide names: what can be shown, and what only counted. */
interface SlidePictures {
  /** `r:link` pictures — their bytes are not in the container at all. */
  linked: number;
  /** `r:embed` pictures in a format no browser draws, or with no rel. */
  unusable: number;
  /** Media parts worth inflating, once the batch's read has them. */
  wanted: { path: string; contentType: string }[];
}

/**
 * Slides read per container walk (see the batching note in `readPptx`). Small
 * enough that a batch's parts are an ordinary working set, large enough that
 * the walk cost per slide is a fortieth of what one-part-at-a-time pays.
 */
const SLIDE_BATCH = 25;

/**
 * Read a deck. Throws ONLY when the container itself cannot be opened — every
 * other shortfall (a missing part, an unreadable slide, a blown budget, an
 * image too large or in a format no browser draws) is reported on the result
 * so the surface above can state it.
 */
export function readPptx(bytes: Uint8Array, options: ReadPptxOptions = {}): PptxDeck {
  const maxSlides = options.maxSlides ?? DEFAULT_MAX_SLIDES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const includeImages = options.includeImages ?? false;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_PART_BYTES;
  const partOpts = options.maxPartBytes === undefined ? {} : { maxPartBytes: options.maxPartBytes };
  const maxImageBytes = options.maxImageBytes ?? MAX_MEDIA_PART_BYTES;
  let imageBytesLeft = options.maxTotalImageBytes ?? MAX_TOTAL_MEDIA_BYTES;

  // Pass one: the manifest parts. Their names are fixed, so one filter does.
  const manifestPaths = new Set([PRESENTATION_PATH, PRESENTATION_RELS_PATH, CORE_PROPS_PATH]);
  const manifest = readOoxmlTextParts(bytes, (name) => manifestPaths.has(name), {
    ...partOpts,
    maxTotalBytes,
  });
  let bytesLeft = maxTotalBytes - manifest.bytesRead;
  // A refused manifest part has no card of its own to report itself on.
  let truncated = manifest.oversize.length > 0;

  const presentationXml = manifest.parts.get(PRESENTATION_PATH);
  const relsXml = manifest.parts.get(PRESENTATION_RELS_PATH);
  const relTargets =
    relsXml === undefined ? new Map<string, { path: string; type: string }>() : readRelTargets(relsXml, PRESENTATION_DIR);

  // A presentation part that is absent or oversized still leaves the slides
  // themselves readable — fall back to the parts that are unambiguously
  // slides, in the order PowerPoint numbers them, so the file is not a dead
  // end. Deck order may then be wrong; a readable deck beats none.
  const slidePaths: (string | undefined)[] =
    presentationXml === undefined
      ? manifest.names
          .filter((name) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
          .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
      : readSlideRelIds(presentationXml).map((relId) => relTargets.get(relId)?.path);

  const visible = slidePaths.slice(0, maxSlides);
  const slidesOmitted = slidePaths.length - visible.length;

  // Pass two: A BATCH OF SLIDES AT A TIME, and only until a budget runs out.
  //
  // Not all of them, and not one each: both extremes are wrong here.
  // `unzipSync` hands back every wanted entry in one call, so asking for the
  // whole deck at once puts every slide of an attacker's deck in memory
  // together — the shape zip.ts's ceilings exist to refuse. But asking one
  // part at a time makes the CONTAINER WALK the cost: every call re-reads the
  // central directory and decodes every entry name in it, so a read costs
  // O(entries in the file) whether it wants one part or fifty. Slides are the
  // one OOXML part list with no small cap on it — a deck may name a thousand —
  // and the product of the two is quadratic. Measured: a 3 MiB deck of 1,000
  // slides padded with 20,000 junk entries took 30 SECONDS of synchronous work
  // (`EXTRACT_TIMEOUT_MS` is 10s and can only discard the result, never cancel
  // it — and in the cloud host that is one tenant stalling every other). The
  // same bytes as ONE fat entry instead of 20,000 small ones took 61ms: the
  // cost is entry count × walks, and only the walk count is ours to fix.
  //
  // So the batch is capped by SLIDE COUNT and by nothing else: `bytesLeft` is
  // still the same cumulative ceiling passed to the same reader, so no part
  // that reads today is newly refused. What it costs is resident memory —
  // worst case a batch, rather than a part, is in memory at once, bounded by
  // the same whole-read ceiling the module already permits itself to inflate.
  let charsLeft = maxChars;
  const slides: PptxSlide[] = [];
  const noRels = (): Map<string, { path: string; type: string }> => new Map();

  for (let start = 0; start < visible.length; start += SLIDE_BATCH) {
    const batch = visible.slice(start, start + SLIDE_BATCH);
    const unreadAt = (at: number): PptxSlide => ({
      number: start + at + 1,
      body: [],
      notes: [],
      images: [],
      imagesOmitted: 0,
      unread: true,
    });

    // The budget is checked BEFORE the batch is inflated as well as per slide,
    // so a deck that has run out costs no further container walks at all.
    if (charsLeft <= 0) {
      truncated = true;
      for (let at = 0; at < batch.length; at += 1) slides.push(unreadAt(at));
      continue;
    }

    // 2a — the batch's slide parts AND their rels, in one walk.
    const wantSlides = new Set<string>();
    for (const slidePath of batch) {
      if (slidePath === undefined) continue;
      wantSlides.add(slidePath);
      wantSlides.add(relsPathFor(slidePath));
    }
    const read =
      wantSlides.size === 0
        ? undefined
        : readOoxmlTextParts(bytes, (name) => wantSlides.has(name), {
            ...partOpts,
            maxTotalBytes: bytesLeft,
          });
    bytesLeft -= read?.bytesRead ?? 0;

    // Notes come from EACH slide's own rels by relationship Type. Pairing by
    // file number is wrong on any deck that has ever had a slide deleted.
    const relsOf = batch.map((slidePath) => {
      if (slidePath === undefined || read === undefined) return noRels();
      const relsXmlForSlide = read.parts.get(relsPathFor(slidePath));
      return relsXmlForSlide === undefined ? noRels() : readRelTargets(relsXmlForSlide, dirOf(slidePath));
    });
    const notesPaths = relsOf.map(
      (rels) => [...rels.values()].find((rel) => rel.type.endsWith("/notesSlide"))?.path
    );

    // 2b — the batch's notes pages, in one more walk.
    const wantNotes = new Set(notesPaths.filter((path): path is string => path !== undefined));
    const notesRead =
      wantNotes.size === 0
        ? undefined
        : readOoxmlTextParts(bytes, (name) => wantNotes.has(name), {
            ...partOpts,
            maxTotalBytes: bytesLeft,
          });
    bytesLeft -= notesRead?.bytesRead ?? 0;

    // 2c — the batch's embedded media, in one more walk. Only ever asked for
    // by the renderer; the extractor's sweep touches XML and nothing else.
    const blipsOf = batch.map((slidePath, at): SlidePictures => {
      const slideXml = slidePath === undefined ? undefined : read?.parts.get(slidePath);
      if (slideXml === undefined) return { linked: 0, unusable: 0, wanted: [] };
      const found = readBlipRefs(slideXml);
      const wanted: { path: string; contentType: string }[] = [];
      let unusable = 0;
      if (includeImages) {
        for (const embed of found.embeds) {
          const target = relsOf[at]?.get(embed)?.path;
          // EMF/WMF/TIFF and anything else no browser draws, and any rel the
          // slide names but the container does not carry: stated, not shown,
          // and never inflated for nothing.
          const contentType = target === undefined ? undefined : imageContentType(target);
          if (target === undefined || contentType === undefined) {
            unusable += 1;
            continue;
          }
          wanted.push({ path: target, contentType });
        }
      }
      return { linked: found.linked, unusable, wanted };
    });
    const wantMedia = new Set(blipsOf.flatMap((entry) => entry.wanted.map((w) => w.path)));
    const media =
      wantMedia.size === 0
        ? undefined
        : readOoxmlBinaryParts(bytes, (name) => wantMedia.has(name), {
            maxPartBytes: maxImageBytes,
            maxTotalBytes: imageBytesLeft,
          });
    imageBytesLeft -= media?.bytesRead ?? 0;

    for (let at = 0; at < batch.length; at += 1) {
      const slidePath = batch[at];
      if (charsLeft <= 0) {
        truncated = true;
        slides.push(unreadAt(at));
        continue;
      }
      const slideXml = slidePath === undefined ? undefined : read?.parts.get(slidePath);
      if (slideXml === undefined) {
        slides.push(unreadAt(at));
        continue;
      }

      const text = scanSlideText(slideXml, charsLeft);
      charsLeft -= text.chars;
      if (text.budgetHit) truncated = true;

      let notes: string[] = [];
      const notesPath = notesPaths[at];
      const notesXml = notesPath === undefined ? undefined : notesRead?.parts.get(notesPath);
      if (notesXml !== undefined && charsLeft > 0) {
        const scanned = scanSlideText(notesXml, charsLeft);
        charsLeft -= scanned.chars;
        if (scanned.budgetHit) truncated = true;
        // A notes page has no title placeholder worth separating: whatever it
        // classified as one is still the author's note.
        notes = [...scanned.title, ...scanned.body];
      }

      // When images were not asked for (the extractor's path) embedded
      // pictures are not an omission worth counting — nobody was going to see
      // them. Only the LINKED ones are, which `readBlipRefs` counted.
      const blips = blipsOf[at];
      let imagesOmitted = (blips?.linked ?? 0) + (blips?.unusable ?? 0);
      const images: PptxImage[] = [];
      for (const entry of blips?.wanted ?? []) {
        const data = media?.parts.get(entry.path);
        if (data === undefined) {
          imagesOmitted += 1;
          continue;
        }
        images.push({ path: entry.path, contentType: entry.contentType, bytes: data });
      }

      const titleText = text.title.join(" ");
      slides.push({
        number: start + at + 1,
        ...(titleText.length === 0 ? {} : { title: titleText }),
        body: text.body,
        notes,
        images,
        imagesOmitted,
        // A slide the budget stopped before it yielded anything is not an
        // empty slide, and must not read as one.
        unread: text.budgetHit && text.title.length === 0 && text.body.length === 0,
      });
    }
  }

  const title = coreTitleFrom(manifest.parts.get(CORE_PROPS_PATH));
  return {
    slides,
    slidesOmitted,
    truncated,
    ...(title === undefined ? {} : { title }),
  };
}
