/**
 * JSON docs are data stores: every marker/approval transform refuses them at
 * the shared engine layer, so no host (daemon fs store, cloud BackendDocStore)
 * can be talked into annotating one.
 */
import { describe, it, expect } from "vitest";
import {
  computeAddMarker,
  computePatchMarker,
  computeApproval,
} from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type {
  AddMarkerBody,
  ApprovalBody,
  PatchMarkerBody,
} from "../../src/docs/doc-store.js";

const STAMP: AuthorStamp = {
  marker: { author: "Tester", principalId: "01TEST", principalKind: "user" },
  commitAuthor: { name: "Tester", email: "t@e.local" },
  usedFallback: false,
};

function addBody(quote: string, spliceByteOffset: number, text: string): AddMarkerBody {
  return {
    type: "comment",
    baseVersionId: "",
    anchor: { quote, spliceByteOffset },
    payload: { text },
  } as AddMarkerBody;
}

const APPROVAL_BODY: ApprovalBody = { decision: "approved", baseVersionId: "" };

describe("marker ops on json docs", () => {
  const DATA = '{"a": 1}';

  it("computeAddMarker refuses a .json path", () => {
    const result = computeAddMarker(
      DATA,
      addBody("1", DATA.indexOf("1") + 1, "a note on the data"),
      STAMP,
      "data.json"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_format");
  });

  it("computePatchMarker refuses a .json path", () => {
    const result = computePatchMarker(
      DATA,
      "m1",
      { addReply: { text: "a reply" } } as PatchMarkerBody,
      STAMP,
      "data.json"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_format");
  });

  it("computeApproval refuses a .json path", () => {
    const result = computeApproval(DATA, "data.json", APPROVAL_BODY, STAMP);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_format");
  });

  it("still accepts markdown and html paths (no over-gating)", () => {
    const PAGE = `<!DOCTYPE html>
<html>
<body>
<p>The quick brown fox jumps over the lazy dog.</p>
<div class="x > y">more</div>
</body>
</html>
`;
    const htmlQuote = "quick brown fox";
    const html = computeAddMarker(
      PAGE,
      addBody(htmlQuote, PAGE.indexOf(htmlQuote) + htmlQuote.length, "near markup"),
      STAMP,
      "page.html"
    );
    expect(html.ok).toBe(true);

    const DOC = `# Title

| col a | col b |
| ----- | ----- |
| one   | two   |
| three | four  |

Trailing paragraph with the quick brown fox in it.
`;
    const md = computeAddMarker(
      DOC,
      addBody("one", DOC.indexOf("| one") + "| one".length, "table comment"),
      STAMP,
      "notes.md"
    );
    expect(md.ok).toBe(true);

    // Approval on a markdown doc is untouched by the gate too.
    const approval = computeApproval(DOC, "notes.md", APPROVAL_BODY, STAMP);
    expect(approval.ok).toBe(true);
  });
});
