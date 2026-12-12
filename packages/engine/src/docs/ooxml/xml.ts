// ---------------------------------------------------------------------------
// A pull-style XML scanner for OOXML parts (issue #145).
//
// WHY HAND-ROLLED, and not fast-xml-parser / DOMParser:
//
//  - It must STOP. The whole bound on a runaway spreadsheet is "stop parsing
//    once you have enough characters" — a tree builder gives you the answer
//    only after it has materialised the whole document, which is the cost we
//    are trying not to pay. A visitor that can say "stop" is the requirement,
//    not a style preference.
//  - It must be the SAME code in both hosts. DOMParser does not exist in the
//    daemon; a Node XML library has no business in the web bundle. This module
//    is plain string work and runs unmodified in both.
//  - The subset is genuinely small. OOXML parts are machine-written: no
//    entity declarations, no namespaces to resolve (prefixes are stable and
//    are matched as written), no mixed-content subtleties. What is left is
//    tags, attributes, text, comments, CDATA and the five predefined entities.
//
// It is a SCANNER, not a validator: malformed input yields fewer events, never
// an exception. Callers above it decide what missing events mean, which is
// what keeps "unsupported construct degrades, never errors" true by
// construction.
// ---------------------------------------------------------------------------

/** An element's attributes, keyed exactly as written (prefix included). */
export type XmlAttrs = Readonly<Record<string, string>>;

/**
 * Visitor callbacks. Returning `false` from any of them stops the scan
 * immediately — that is the early-out the char budgets are built on.
 *
 * A self-closing element (`<c r="B2"/>`) reports `open` then `close`, so a
 * consumer never has to handle it as a third case. This matters more than it
 * looks: empty and formatted-but-empty cells are written self-closing by every
 * producer, and a scanner that skipped their `close` would leak the previous
 * cell's state into them.
 */
export interface XmlVisitor {
  open?(name: string, attrs: XmlAttrs): void | boolean;
  close?(name: string): void | boolean;
  /** Character data, entity-decoded. Whitespace is preserved as written. */
  text?(text: string): void | boolean;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

/** Decode the five predefined entities plus numeric character references. */
export function decodeXmlText(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/gu, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

const NAME_END = /[\s/>]/u;

/** Parse the attribute run of a start tag (everything after the element name). */
function parseAttrs(source: string): XmlAttrs {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1];
    if (name === undefined) continue;
    attrs[name] = decodeXmlText(match[3] ?? match[4] ?? "");
  }
  return attrs;
}

/**
 * Walk `xml`, reporting elements and character data to `visitor`.
 *
 * Text is reported RAW-as-written apart from entity decoding: `xml:space` and
 * shared-string whitespace are the caller's business, and a scanner that
 * trimmed would quietly glue words together in the one place OOXML cares
 * about it.
 */
export function scanXml(xml: string, visitor: XmlVisitor): void {
  let at = 0;
  const length = xml.length;

  while (at < length) {
    const lt = xml.indexOf("<", at);
    if (lt === -1) {
      if (visitor.text !== undefined && at < length) {
        if (visitor.text(decodeXmlText(xml.slice(at))) === false) return;
      }
      return;
    }
    if (lt > at && visitor.text !== undefined) {
      if (visitor.text(decodeXmlText(xml.slice(at, lt))) === false) return;
    }

    // <? processing instruction / declaration ?>
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) return;
      at = end + 2;
      continue;
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) return;
      at = end + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const body = xml.slice(lt + 9, end === -1 ? length : end);
      // CDATA is literal by definition — no entity decoding.
      if (visitor.text !== undefined && visitor.text(body) === false) return;
      if (end === -1) return;
      at = end + 3;
      continue;
    }

    // <!DOCTYPE …> and any other declaration.
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end === -1) return;
      at = end + 1;
      continue;
    }

    if (xml.startsWith("</", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end === -1) return;
      const name = xml.slice(lt + 2, end).trim();
      at = end + 1;
      if (visitor.close !== undefined && visitor.close(name) === false) return;
      continue;
    }

    // A start tag. Find its terminating ">" — attribute values may contain
    // ">" (legal, and Excel writes it in formulas), so quoting is honoured.
    let cursor = lt + 1;
    let quote: string | null = null;
    let end = -1;
    while (cursor < length) {
      const ch = xml[cursor] as string;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        end = cursor;
        break;
      }
      cursor += 1;
    }
    if (end === -1) return;

    const inner = xml.slice(lt + 1, end);
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameEnd = body.search(NAME_END);
    const name = (nameEnd === -1 ? body : body.slice(0, nameEnd)).trim();
    at = end + 1;
    if (name.length === 0) continue;

    const attrs = nameEnd === -1 ? {} : parseAttrs(body.slice(nameEnd));
    if (visitor.open !== undefined && visitor.open(name, attrs) === false) return;
    if (selfClosing && visitor.close !== undefined && visitor.close(name) === false) return;
  }
}

/**
 * The concatenated text of the first `<name>` element, or undefined. For the
 * single-value metadata reads (`dc:title`) where a visitor would be ceremony.
 */
export function firstElementText(xml: string, name: string): string | undefined {
  let depth = 0;
  let found: string | undefined;
  let buffer = "";
  scanXml(xml, {
    open(element) {
      if (element === name) depth += 1;
    },
    text(text) {
      if (depth > 0) buffer += text;
    },
    close(element) {
      if (element !== name || depth === 0) return;
      depth -= 1;
      if (depth === 0) {
        found = buffer;
        return false;
      }
      return;
    },
  });
  return found;
}
