// ---------------------------------------------------------------------------
// The OOXML container door (issue #145): selective, size-bounded reads of the
// parts inside a .docx/.xlsx/.pptx zip.
//
// Shared BY DESIGN — the browser preview renderers and the daemon text
// extractors read the same parts, and a format whose preview and whose search
// snippet disagree about what a file says is worse than either being absent.
// It lives in the engine (surface-agnostic: no Node built-ins, no DOM) so both
// hosts import the one implementation.
//
// WHY SELECTIVE READS ARE THE API, not a convenience wrapper over "unzip it":
// `EXTRACT_MAX_CHARS` in ../extract.ts exists because "an xlsx can decompress
// far beyond its zip size", and that bound runs on the TEXT, i.e. after a part
// is already in memory. Inflating first and bounding second is a 20 KB file
// that OOMs the daemon — an out-of-memory kill is not a throw `runExtraction`
// can cache as a failure, and its timeout can only discard work, never cancel
// it. So the caller names the parts it wants, every entry is checked against
// its declared size BEFORE inflation (fflate's filter callback sees the
// central directory, which carries both sizes — see the gate), and an oversized
// part comes back as SKIPPED rather than as bytes. The reader above it
// degrades to a stated omission; nothing throws.
//
// Callers that must discover part names before knowing what to ask for (a
// workbook's worksheet targets live in workbook.xml, which is itself a part)
// read REPEATEDLY — once for the manifest parts, then once per resolved target
// they actually get to. The central directory is re-walked each time, which is
// trivial; a 200-sheet workbook does not pay 200 inflations to show three, and
// a target the caller's own budget stops it short of is never inflated at all.
// One read per part is also what keeps the WORKING SET one part rather than
// however many the caller happened to want, which a single call cannot do:
// `unzipSync` returns every accepted entry at once.
//
// fflate, not JSZip: it is isomorphic (one implementation for both hosts),
// synchronous (a scanner that must stop early cannot await), small in the web
// bundle, and its filter door is what makes the pre-inflation size check
// possible at all. JSZip stays only inside mammoth, and since #1050 mammoth is
// fed a stored container re-packed from parts this module already admitted.
// ---------------------------------------------------------------------------

import { unzipSync, zipSync } from "fflate";

/**
 * Per-part ceiling on DECLARED uncompressed size. Nothing a reader actually
 * parses in an Office file is this big: a 32 MiB sheet XML is on the order of
 * a million populated rows, far past what any preview or search snippet keeps.
 * A part over the line is skipped, named to the caller, and reported to the
 * reader — the alternative is inflating an attacker's choice of gigabytes.
 */
export const MAX_PART_BYTES = 33_554_432;

/**
 * Ceiling on the TOTAL declared uncompressed size a single read inflates.
 *
 * A per-part ceiling alone is not a bound: `MAX_PART_BYTES` × the sheet cap is
 * gigabytes, and a workbook naming fifty 32 MiB sheets is a ~1 MB zip. Measured
 * before this existed, a 1 MB file of twenty 20 MiB sheets grew the process by
 * 803 MiB (400 MiB of inflated buffers plus their UTF-16 strings) — the same
 * shape as the adm-zip "crafted ZIP triggers 4 GB allocation" advisory, and
 * exactly the OOM this module's header says it exists to prevent. The daemon
 * runs this on tenant-supplied bytes in the cloud host too, so the ceiling has
 * to be on the sum, not on each term.
 *
 * 64 MiB is far past any real workbook's manifest-plus-one-sheet working set
 * (a fifty-sheet business file is sheets well under a megabyte and a few MiB of
 * shared strings) and far short of mattering to either host. A read that would
 * cross it refuses the part, exactly as an oversized one is refused — which the
 * reader above already turns into a stated omission.
 */
export const MAX_TOTAL_PART_BYTES = 67_108_864;

export interface OoxmlPartsRead {
  /** Decoded parts, keyed by their zip path. Missing ⇒ absent or skipped. */
  parts: Map<string, string>;
  /** Every entry name in the container, in central-directory order. */
  names: string[];
  /** Wanted parts refused for declaring more than `maxPartBytes` uncompressed. */
  oversize: string[];
  /**
   * Bytes this read actually inflated or copied, as the gate charged them
   * (declared uncompressed size; for a stored entry, the larger of its two
   * sizes). Callers that read
   * a container in more than one pass subtract it from their own budget, so
   * the ceiling holds across the whole read rather than per call.
   */
  bytesRead: number;
}

/**
 * THE declared-size gate — the one pre-inflation check every OOXML format
 * shares (.xlsx/.pptx through the readers below, .docx through
 * `readOoxmlBinaryParts` + `repackOoxmlParts`, issue #1050). It is fed each
 * central-directory entry the caller wants, in order, and admits it only if
 * neither its own declared size nor the running total would cross a ceiling.
 *
 * Each entry is charged what fflate will actually allocate for it, which
 * depends on the method. A DEFLATE entry gets an output buffer of exactly
 * `originalSize` that `inflateSync` never grows, so a zip understating it
 * cannot deliver more, and one overstating it only refuses itself. A STORED
 * entry is different: fflate copies `size` (compressed) bytes from the local
 * data and ignores `originalSize` entirely, so a stored entry declaring
 * `originalSize` 0 over megabytes of data — or a thousand directory entries
 * aliasing one such local entry — would pass a gate that read only the
 * uncompressed claim. Stored entries are therefore charged the larger of the
 * two, which covers every byte the copy can produce and lets the running total
 * bound aliasing too. Both ceilings are decided BEFORE a single byte is
 * inflated or copied, which is the whole point.
 */
export function createDeclaredSizeGate(
  maxPartBytes: number,
  maxTotalBytes: number
): {
  admit(file: { name: string; size: number; originalSize: number; compression: number }): boolean;
  /** Entries refused so far, in the order they were offered. */
  oversize: string[];
  /** Bytes charged for the entries admitted so far. */
  bytesRead(): number;
} {
  const oversize: string[] = [];
  let total = 0;
  return {
    admit(file) {
      const charge =
        file.compression === 0 ? Math.max(file.size, file.originalSize) : file.originalSize;
      if (charge > maxPartBytes || total + charge > maxTotalBytes) {
        oversize.push(file.name);
        return false;
      }
      total += charge;
      return true;
    },
    oversize,
    bytesRead: () => total,
  };
}

/** UTF-8 with the BOM removed — OOXML parts are UTF-8, sometimes with one. */
function decode(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8").decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Read exactly the parts `want` accepts, as text.
 *
 * Throws only when the CONTAINER is unreadable (not a zip, truncated central
 * directory) — the one condition a caller genuinely cannot render or index
 * around, and both callers already answer it: the renderer with its "damaged"
 * panel, the extractor by letting `runExtraction` cache the failure. A missing
 * or oversized PART is never a throw.
 */
export function readOoxmlTextParts(
  bytes: Uint8Array,
  want: (name: string) => boolean,
  opts: { maxPartBytes?: number; maxTotalBytes?: number } = {}
): OoxmlPartsRead {
  const names: string[] = [];
  const gate = createDeclaredSizeGate(
    opts.maxPartBytes ?? MAX_PART_BYTES,
    opts.maxTotalBytes ?? MAX_TOTAL_PART_BYTES
  );

  const files = unzipSync(bytes, {
    filter(file) {
      names.push(file.name);
      return want(file.name) && gate.admit(file);
    },
  });

  const parts = new Map<string, string>();
  for (const [name, content] of Object.entries(files)) parts.set(name, decode(content));
  return { parts, names, oversize: gate.oversize, bytesRead: gate.bytesRead() };
}

/**
 * Resolve an OPC relationship `Target` against the directory holding the part
 * whose rels file named it. Handles the three shapes real files use: relative
 * ("worksheets/sheet1.xml"), parent-relative ("../media/x.png") and
 * root-absolute ("/xl/worksheets/sheet1.xml").
 */
export function resolveRelTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const segments = baseDir.length === 0 ? [] : baseDir.split("/").filter((s) => s.length > 0);
  for (const segment of target.split("/")) {
    if (segment === "." || segment.length === 0) continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/");
}

/**
 * Ceiling on ONE binary part (an embedded image), and on the total a single
 * read inflates.
 *
 * Deliberately far below `MAX_PART_BYTES`: the text ceilings bound a part a
 * parser walks and discards, while these bound bytes that are held, turned
 * into a data: URL (which costs another ~4/3 of the same bytes as a string)
 * and handed to the DOM. A 40-slide deck of 20 MiB photographs is inside every
 * text ceiling and is the same 800 MiB shape this module's header exists to
 * refuse — now in a browser tab. 4 MiB is past any image worth previewing at
 * card size; 24 MiB is past any deck's worth of them.
 */
export const MAX_MEDIA_PART_BYTES = 4_194_304;
export const MAX_TOTAL_MEDIA_BYTES = 25_165_824;

export interface OoxmlBinaryPartsRead {
  /** Inflated parts, keyed by zip path. Missing ⇒ absent or refused. */
  parts: Map<string, Uint8Array>;
  /** Wanted parts refused for size — the surface states them as omissions. */
  oversize: string[];
  /** Bytes this read inflated or copied, as the gate charged them. */
  bytesRead: number;
}

/**
 * Read named parts as BYTES, under the media ceilings.
 *
 * Same pre-inflation declared-size gate as `readOoxmlTextParts` — the point
 * of both is that a refusal costs nothing — but it keeps the bytes rather than
 * decoding them, because its callers are showing images, not parsing text.
 */
export function readOoxmlBinaryParts(
  bytes: Uint8Array,
  want: (name: string) => boolean,
  opts: { maxPartBytes?: number; maxTotalBytes?: number } = {}
): OoxmlBinaryPartsRead {
  const gate = createDeclaredSizeGate(
    opts.maxPartBytes ?? MAX_MEDIA_PART_BYTES,
    opts.maxTotalBytes ?? MAX_TOTAL_MEDIA_BYTES
  );

  const files = unzipSync(bytes, {
    filter(file) {
      return want(file.name) && gate.admit(file);
    },
  });

  const parts = new Map<string, Uint8Array>();
  for (const [name, content] of Object.entries(files)) parts.set(name, content);
  return { parts, oversize: gate.oversize, bytesRead: gate.bytesRead() };
}

/**
 * Re-pack already-admitted parts as a STORED (uncompressed) zip.
 *
 * For a consumer that only takes a whole container — mammoth, behind the
 * .docx extractor (#1050) — this is what makes the declared-size gate binding
 * rather than advisory. Handing such a consumer the ORIGINAL bytes would let
 * it inflate with its own unzip, which trusts nothing but the deflate stream:
 * a part whose central directory understates its size passes the gate and
 * then inflates without bound. Here every byte it can see was produced by the
 * gated read above (which charges each entry what fflate allocates for it),
 * and a stored entry has nothing left to inflate.
 */
export function repackOoxmlParts(parts: Map<string, Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of parts) entries[name] = content;
  return zipSync(entries, { level: 0 });
}
