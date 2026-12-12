// One-model editor (#1455 verify, spec specs/one-model-editor-design.md D2 and
// invariant 5): what two block-local mdast trees MEAN, for the projection's
// acceptance arm 3 (md-to-pm.ts `acceptConverted`). Arm 3 accepts a block
// whose source bytes are not the whole-block serializer's because the bytes
// that serializer writes re-project to the same ProseMirror node. PM equality
// cannot see every difference that matters to another renderer: one link or
// strong run across a marker chip, hard break or image is written back as TWO
// spans, and the PM marks on the pieces are identical either way. So arm 3
// also requires the two mdast trees to agree here.
//
// An allowlist, not a denylist: a node's type, its children (recursively),
// and only the meaning-bearing fields below. `position`, `spread`, `data` and
// anything else a parser adds are never compared. Pure; no imports from
// md-to-pm.ts (which imports this).
import type { Nodes, Root } from "mdast";

/** Per mdast type, the fields that carry meaning (beyond `type` and `children`). */
const MEANING_FIELDS: Readonly<Record<string, readonly string[]>> = {
  text: ["value"],
  inlineCode: ["value"],
  html: ["value"],
  code: ["value", "lang", "meta"],
  link: ["url", "title"],
  image: ["url", "title", "alt"],
  linkReference: ["identifier", "referenceType"],
  imageReference: ["identifier", "referenceType", "alt"],
  definition: ["identifier", "url", "title"],
  heading: ["depth"],
  list: ["ordered", "start"],
  listItem: ["checked"],
  table: ["align"],
};

function fingerprintNode(node: Nodes): unknown[] {
  const record = node as unknown as Record<string, unknown>;
  const fields = (MEANING_FIELDS[node.type] ?? []).map((key) => record[key] ?? null);
  const children = "children" in node ? (node.children as Nodes[]).map(fingerprintNode) : [];
  return [node.type, fields, children];
}

/**
 * The meaning of a block-local mdast tree: node types, child structure and
 * the meaning-bearing fields, never positions or spread. Two trees with equal
 * fingerprints are read the same by any CommonMark + GFM renderer.
 */
export function mdastFingerprint(root: Root): string {
  return JSON.stringify(fingerprintNode(root));
}

/**
 * True when the decoded VALUE of some `text` node of `root` holds a `[` or
 * `]`, however the source wrote it (bare, `\[`, `&#91;`). The serializer
 * decides bracket escaping per block, never per document, so such a bracket
 * can change meaning in document context in either direction: an escaped or
 * entity-encoded one written back bare can open a reference whose definition
 * lives in another block, and a bare one (parsed alone as text, in the
 * document a reference) gets escaped and the reference breaks. Brackets in
 * inline code, URLs, titles, image alt/raw text and link syntax are not text
 * values and do not count. Recurses through every child (link text included).
 */
export function hasTextBracket(root: Root): boolean {
  const visit = (node: Nodes): boolean => {
    if (node.type === "text") return /[[\]]/.test(node.value);
    return "children" in node && (node.children as Nodes[]).some(visit);
  };
  return visit(root);
}

/**
 * #1455 round 4: where every list item and its content start, by column, in
 * document order. A list item owns every following line indented to its
 * content column, so a write that moves that column (`-   a` or ` - a` written
 * `- a`) can make the item absorb, or release, a NEIGHBOURING block when the
 * document is read again: a change no parse of the block alone can see. Arm 3
 * requires the serializer's bytes to keep this geometry.
 */
export function listGeometry(root: Root): string {
  const out: string[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === "listItem") {
      out.push(`${node.position?.start.column ?? "?"}:${node.children[0]?.position?.start.column ?? "-"}`);
    }
    if ("children" in node) for (const child of node.children) visit(child as Nodes);
  };
  visit(root);
  return out.join(",");
}
