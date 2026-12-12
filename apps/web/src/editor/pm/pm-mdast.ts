// The one mdast parse (GFM on) shared by the projection (md-to-pm.ts) and the
// serializer's reparse guard (pm-block-serialize.ts, issue #760). It lives in
// its own module because pm-block-serialize.ts must not import md-to-pm.ts
// (md-to-pm.ts imports the serializer for its round-trip probe).
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Root } from "mdast";

/** Parse one block slice the way every projection step does: CommonMark plus GFM. */
export function parseBlockMdast(slice: string): Root {
  return fromMarkdown(slice, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}
