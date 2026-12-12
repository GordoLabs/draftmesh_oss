// Safe marker-insertion offsets for HTML documents — the HTML counterpart of
// `markdownSafeOffset` in ./anchor.ts.
//
// Markers are HTML comments (`<!-- @draftmesh{…} -->`) spliced into the raw
// document bytes at a computed offset. In a Markdown doc the hazards are
// CommonMark structures; in an HTML doc they are the regions where a comment
// either would not parse as a comment at all (inside a tag, inside an
// attribute value, inside an existing comment) or would be rendered as
// literal text (inside `<script>`, `<style>`, `<pre>`, …). This module finds
// those regions with one conservative left-to-right scan — it is explicitly
// not an HTML parser: no entity handling, no nesting, no element tree.
//
// Known anchoring quality note: because `pre` is an unsafe region here, a
// client selection *inside* a `<pre>` block anchors AFTER the whole block
// rather than at the selected line — the marker is still correct and still
// quotes the right text, it just sits further down the document than the
// reader picked.

/** A half-open `[start, end)` span of the document that must not be split. */
interface UnsafeRegion {
  start: number;
  end: number;
}

/**
 * Elements whose content is raw text (or, for `pre`, whitespace-significant):
 * a marker spliced inside one of these would render as visible characters
 * rather than disappearing into the markup. `pre` is included because a
 * marker's padding newlines are visible inside a preformatted block.
 */
const RAW_TEXT_TAGS = ["script", "style", "title", "textarea", "pre"];

/** True when `ch` may begin a tag name (or the `/`, `!`, `?` that precede one). */
function startsTag(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return ch === "/" || ch === "!" || ch === "?" || /[A-Za-z]/.test(ch);
}

/**
 * True when the opening tag for `tag` starts at `i` — i.e. `content` has
 * `<tag` there followed by a name boundary (`>`, `/`, or whitespace). The
 * boundary check is what keeps `<pre` from matching `<preview>` and `<title`
 * from matching `<titlebar>`.
 */
function opensRawTextTag(lower: string, i: number, tag: string): boolean {
  if (!lower.startsWith(`<${tag}`, i)) return false;
  const after = lower[i + tag.length + 1];
  return after === undefined || after === ">" || after === "/" || /\s/.test(after);
}

/**
 * End offset (exclusive) of the span starting at the `<` of an ordinary tag
 * at `i`: the first `>` outside a quoted attribute value, or `content.length`
 * if the tag is never closed.
 */
function endOfTagSpan(content: string, i: number): number {
  let quote: string | null = null;
  for (let j = i + 1; j < content.length; j++) {
    const ch = content[j];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return j + 1;
  }
  return content.length;
}

/**
 * Scan `content` once, left to right, collecting every region a marker must
 * not be spliced into. Regions come out sorted and non-overlapping because
 * the scan always jumps the cursor past a region it just recorded.
 */
function findUnsafeRegions(content: string): UnsafeRegion[] {
  const lower = content.toLowerCase();
  const regions: UnsafeRegion[] = [];
  let i = 0;

  while (i < content.length) {
    if (content[i] !== "<") {
      i++;
      continue;
    }

    // --- Comments: `<!--` … `-->` inclusive (existing markers land here). ---
    if (lower.startsWith("<!--", i)) {
      const close = content.indexOf("-->", i + 4);
      const end = close === -1 ? content.length : close + 3;
      regions.push({ start: i, end });
      i = end;
      continue;
    }

    // --- CDATA: ends at `]]>`, NOT at the first `>` (which may be content). ---
    if (lower.startsWith("<![cdata[", i)) {
      const close = content.indexOf("]]>", i + 9);
      const end = close === -1 ? content.length : close + 3;
      regions.push({ start: i, end });
      i = end;
      continue;
    }

    // --- Raw-text elements: `<script …>` … `</script…>` inclusive. ---
    const rawTag = RAW_TEXT_TAGS.find((tag) => opensRawTextTag(lower, i, tag));
    if (rawTag !== undefined) {
      const close = lower.indexOf(`</${rawTag}`, i);
      let end: number;
      if (close === -1) {
        end = content.length;
      } else {
        // The region runs through the `>` that ends the closing tag; an
        // unterminated closing tag runs to the end of the document.
        const gt = content.indexOf(">", close);
        end = gt === -1 ? content.length : gt + 1;
      }
      regions.push({ start: i, end });
      i = end;
      continue;
    }

    // --- Any other tag span: `<div …>`, `</p>`, `<!DOCTYPE …>`, `<?pi?>`. ---
    if (startsTag(content[i + 1])) {
      const end = endOfTagSpan(content, i);
      regions.push({ start: i, end });
      i = end;
      continue;
    }

    // A `<` not followed by a name start is literal text, not markup.
    i++;
  }

  return regions;
}

/**
 * Return a safe insertion offset that avoids placing a marker inside HTML
 * markup — the HTML counterpart of `markdownSafeOffset`.
 *
 * An offset is unsafe when it falls in one of these regions:
 *
 * 1. **Comment** — `<!--` through `-->` inclusive, which includes any
 *    existing `<!-- @draftmesh … -->` marker.
 * 2. **Raw-text element** — the `<` of an opening `<script>`, `<style>`,
 *    `<title>`, `<textarea>` or `<pre>` tag through the `>` of its matching
 *    closing tag. (`pre` is included because a marker's padding newlines are
 *    visible inside a preformatted block.)
 * 3. **Tag span** — `<` through the matching `>` of any other tag, including
 *    `</p>`, `<!DOCTYPE html>` and `<![CDATA[…]]>` (which ends at `]]>`).
 *    Inside an ordinary tag, quoted attribute values may contain `>`, so the
 *    span ends at the first `>` outside quotes.
 *
 * A region's own start offset counts as *inside* it, so an offset sitting at
 * the `<` of a tag is relocated past that tag rather than splitting the
 * document immediately before it. Relocation moves to the end of the
 * containing region and then re-checks, because regions may abut (`--><div>`)
 * — the walk repeats until the offset is safe or reaches the end of the
 * document, which is always safe.
 *
 * Deliberate limitations, all conservative in the safe direction:
 *
 *  - The closing tag of a raw-text element is found by literal search, so a
 *    `"</script>"` appearing inside a JavaScript string ends the region
 *    early. The remainder of the real script body is then treated as ordinary
 *    markup.
 *  - No entity handling, no nesting, no element tree — this is a scanner, not
 *    an HTML parser.
 *
 * If `offset` is already safe it is returned unchanged. The return value is
 * always clamped to `[0, content.length]`. This function never modifies
 * `content` or calls `spliceMarker`.
 */
export function htmlSafeOffset(content: string, offset: number): number {
  let clamped = Math.max(0, Math.min(offset, content.length));

  const regions = findUnsafeRegions(content);

  // Regions are sorted and non-overlapping, but may abut — nudging out of one
  // can land at the start of the next, so keep walking until nothing contains
  // the offset. Each step moves strictly forward, so this always terminates.
  let moved = true;
  while (moved) {
    moved = false;
    for (const region of regions) {
      if (clamped >= region.start && clamped < region.end) {
        clamped = region.end;
        moved = true;
        break;
      }
    }
  }

  return Math.min(clamped, content.length);
}
