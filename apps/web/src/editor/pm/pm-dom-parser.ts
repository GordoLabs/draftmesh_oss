// Issue #436: keep a source soft wrap a soft wrap when the browser's DOM is
// read back into the PM doc.
//
// md-to-pm.ts projects a paragraph's source soft wrap (`hard\nwrapped`) as a
// literal "\n" inside a PM text node — the serializer (pm-block-serialize.ts)
// writes that "\n" straight back out, so an UNTOUCHED block round-trips.
//
// The loss happens on the first keystroke into that paragraph. ProseMirror
// lets the browser mutate the DOM, then re-reads the changed range through
// the view's DOMParser (prosemirror-view `parseBetween`) with
// `preserveWhitespace: true` — not `"full"`, because our paragraph is not a
// `whitespace: "pre"` node. In that mode prosemirror-model's `addTextNode`
// hands every "\n" to the schema's `linebreakReplacement` node, and Tiptap's
// HardBreak declares `linebreakReplacement: true`. So the soft wrap came back
// as a `hardBreak` node with its default `mdRaw` of `\\\n`, and the save wrote
// a backslash hard break (a real `<br>`) the user never typed.
//
// The DOM being re-read here is the editor's OWN rendering of its model: PM
// wrote each text node's bytes itself, so the "\n" in it IS the model's text,
// not incidental HTML formatting whitespace. Re-reading it with
// `preserveWhitespace: "full"` (keep newlines verbatim) is therefore the
// faithful read. The override is deliberately narrow:
//
// - only `parse()` with a `topNode` that is a textblock — exactly the
//   in-paragraph re-read `parseBetween` performs. A multi-block re-read keeps
//   the stock behavior (a whitespace-only text node between blocks must not
//   be materialized as content).
// - `parseSlice()` (the clipboard path, which also falls back to this
//   `domParser` prop) is untouched: pasted HTML's newlines ARE formatting
//   whitespace and keep the stock collapsing.
// - a genuine hard break is a `<br>` owned by a hardBreak NodeViewDesc; its
//   parse rule carries the node's own attrs, so `x  \ny` / `x\\\ny` keep
//   their `mdRaw` and round-trip as themselves.
import { Extension } from "@tiptap/core";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import type { Node as PMNode, ParseOptions, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

/** A DOMParser whose in-textblock DOM re-read keeps "\n" as text instead of a hardBreak. */
export class SourceFaithfulDOMParser extends PMDOMParser {
  override parse(dom: globalThis.Node, options: ParseOptions = {}): PMNode {
    if (options.topNode?.isTextblock === true && options.preserveWhitespace === true) {
      return super.parse(dom, { ...options, preserveWhitespace: "full" });
    }
    return super.parse(dom, options);
  }
}

/** Build the source-faithful parser from the schema's own DOM parse rules. */
export function sourceFaithfulDomParser(schema: Schema): SourceFaithfulDOMParser {
  return new SourceFaithfulDOMParser(schema, PMDOMParser.fromSchema(schema).rules);
}

export const sourceFaithfulDomParserKey = new PluginKey("sourceFaithfulDomParser");

/** Installs `SourceFaithfulDOMParser` as the view's `domParser` prop. */
export const SourceFaithfulDomParser = Extension.create({
  name: "sourceFaithfulDomParser",
  addProseMirrorPlugins() {
    const domParser = sourceFaithfulDomParser(this.editor.schema);
    return [new Plugin({ key: sourceFaithfulDomParserKey, props: { domParser } })];
  },
});
