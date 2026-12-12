/**
 * #741 D13: a comment or question records the block its anchor sat in, and
 * the read path says "the paragraph changed after this comment" when that
 * block's prose moves while the quote survives. Stamp at add, re-stamp on a
 * reply, never move contentHash, never trust a client-sent stamp.
 */
import { describe, it, expect } from "vitest";
import type { CommentPayload, QuestionPayload } from "@draftmesh/contracts";
import { computeAddMarker, computePatchMarker } from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import { anchoredBlockHash, MAX_MEASURED_CHARS } from "../../src/docs/anchored-block.js";
import { buildReadResult } from "../../src/docs/read-result.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

const ELENA: AuthorStamp = {
  marker: { author: "Elena", principalId: "01ELENA", principalKind: "user" },
  commitAuthor: { name: "Elena", email: "elena@e.local" },
  usedFallback: true,
};
const DANA: AuthorStamp = {
  marker: { author: "Dana", principalId: "01DANA", principalKind: "user" },
  commitAuthor: { name: "Dana", email: "dana@e.local" },
  usedFallback: true,
};

const DOC = [
  "### 7.1 Liability cap",
  "",
  "Our paper: 12 months' fees. Their redline: 3 months. Counsel to advise whether a connector that",
  'causes data loss is "direct damages".',
  "",
  "### 9 Termination",
  "",
  "Either party on 90 days' notice.",
  "",
].join("\n");
const QUOTE = "Their redline: 3 months.";

function comment(extra: Partial<AddMarkerBody> = {}, payload: Record<string, unknown> = {}): AddMarkerBody {
  return {
    baseVersionId: "v-base",
    type: "comment",
    anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) },
    payload: { text: "Is 3 final?", ...payload } as CommentPayload,
    ...extra,
  };
}

function add(content: string, body: AddMarkerBody, opts?: { docVersionId?: string }) {
  const r = computeAddMarker(content, body, ELENA, "c.md", opts);
  if (!r.ok) throw new Error(`add failed: ${r.code}`);
  return r;
}

describe("comment context stamp (#741 D13)", () => {
  it("add stamps versionId and blockHash and ignores client values", () => {
    const forged = `sha256:${"0".repeat(64)}`;
    const r = add(DOC, comment({}, { versionId: "v-forged", blockHash: forged }), { docVersionId: "v-doc" });
    const payload = r.marker.payload as CommentPayload;
    expect(payload.text).toBe("Is 3 final?");
    expect(payload.versionId).toBe("v-doc");
    expect(payload.blockHash).toBe(anchoredBlockHash(DOC, { anchor: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) + QUOTE.length }));
    expect(payload.blockHash).not.toBe(forged);
    // Without a resolved document version, the base is the navigation pin.
    expect((add(DOC, comment()).marker.payload as CommentPayload).versionId).toBe("v-base");
  });

  it("a question is stamped too; an orphaned or quoteless comment is not", () => {
    const q = add(DOC, {
      baseVersionId: "v-base",
      type: "question",
      anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) },
      payload: { prompt: "Final?" } as QuestionPayload,
    });
    expect((q.marker.payload as QuestionPayload).blockHash).toMatch(/^sha256:/);

    const orphan = add(DOC, comment({ anchor: { quote: "not in this document", spliceByteOffset: 0 } }));
    expect(orphan.orphaned).toBe(true);
    expect(orphan.marker.payload).toEqual({ text: "Is 3 final?" });
  });

  it("contentHash is unchanged by the stamp", () => {
    const r = add(DOC, comment(), { docVersionId: "v-doc" });
    expect(contentHash(r.newContent)).toBe(contentHash(DOC));
  });

  it("a fresh comment reads without contextChanged; Dana's edit in the paragraph sets it; another block's edit does not", () => {
    const r = add(DOC, comment(), { docVersionId: "v-doc" });
    const fresh = buildReadResult("c.md", r.newContent, "v1").markers[0]!;
    expect(fresh.contextChanged).toBeUndefined();

    const otherBlock = r.newContent.replace("90 days'", "60 days'");
    expect(buildReadResult("c.md", otherBlock, "v2").markers[0]!.contextChanged).toBeUndefined();

    const edited = r.newContent.replace("12 months' fees", "9 months' fees");
    const read = buildReadResult("c.md", edited, "v3").markers[0]!;
    expect(read.orphaned).toBeUndefined();
    expect(read.contextChanged).toBe(true);
  });

  it("orphaned wins, and a resolved thread carries no state", () => {
    const r = add(DOC, comment(), { docVersionId: "v-doc" });
    const gone = r.newContent.replace("Their redline: 3 months.", "Their redline: none.");
    const orphaned = buildReadResult("c.md", gone, "v2").markers[0]!;
    expect(orphaned.orphaned).toBe(true);
    expect(orphaned.contextChanged).toBeUndefined();

    const id = r.marker.id;
    const resolved = computePatchMarker(r.newContent, id, { baseVersionId: "v1", status: "resolved" }, ELENA, "c.md");
    if (!resolved.ok || resolved.kind !== "write") throw new Error("resolve failed");
    const edited = resolved.newContent.replace("12 months' fees", "9 months' fees");
    expect(buildReadResult("c.md", edited, "v2").markers[0]!.contextChanged).toBeUndefined();
  });

  it("a reply re-stamps both, which clears the state; contentHash does not move", () => {
    const r = add(DOC, comment(), { docVersionId: "v-doc" });
    const edited = r.newContent.replace("12 months' fees", "9 months' fees");
    expect(buildReadResult("c.md", edited, "v2").markers[0]!.contextChanged).toBe(true);

    const replied = computePatchMarker(
      edited,
      r.marker.id,
      { baseVersionId: "v-after-edit", addReply: { text: "Seen — 9 is fine." } },
      DANA,
      "c.md"
    );
    if (!replied.ok || replied.kind !== "write") throw new Error("reply failed");
    expect(contentHash(replied.newContent)).toBe(contentHash(edited));
    const payload = replied.marker.payload as CommentPayload;
    expect(payload.versionId).toBe("v-after-edit");
    expect(payload.blockHash).not.toBe((r.marker.payload as CommentPayload).blockHash);
    expect(buildReadResult("c.md", replied.newContent, "v3").markers[0]!.contextChanged).toBeUndefined();
  });

  it("a payload patch keeps the stored stamp and discards a client one", () => {
    const r = add(DOC, comment(), { docVersionId: "v-doc" });
    const stored = r.marker.payload as CommentPayload;
    const patched = computePatchMarker(
      r.newContent,
      r.marker.id,
      {
        baseVersionId: "v1",
        payload: { text: "Is 3 months final?", versionId: "v-forged", blockHash: `sha256:${"f".repeat(64)}` } as CommentPayload,
      },
      ELENA,
      "c.md"
    );
    if (!patched.ok || patched.kind !== "write") throw new Error("patch failed");
    expect(patched.marker.payload).toEqual({ text: "Is 3 months final?", versionId: stored.versionId, blockHash: stored.blockHash });
  });

  it("a comment with no stamp (written before D13) shows no state", () => {
    const legacy = DOC.replace(
      '"direct damages".\n',
      `"direct damages".\n<!-- @draftmesh{"type":"comment","id":"c-old","author":"Elena","anchor":"${QUOTE}","status":"open","payload":{"text":"old"}} -->\n`
    );
    const edited = legacy.replace("12 months' fees", "9 months' fees");
    const m = buildReadResult("c.md", edited, "v1").markers[0]!;
    expect(m.id).toBe("c-old");
    expect(m.contextChanged).toBeUndefined();
  });

  it("an HTML document's comment and question add as before, unstamped (#1320 review)", () => {
    for (const html of [
      "<section>\n\nPlain text paragraph here.\n\n</section>\n",
      "<p>Intro</p>\n\nPlain text paragraph here.\n",
      "<html>\n  <body>\n\n        <h1>Terms</h1>\n        <p>Plain text paragraph here.</p>\n  </body>\n</html>\n",
    ]) {
      for (const type of ["comment", "question"] as const) {
        const r = computeAddMarker(
          html,
          {
            baseVersionId: "v1",
            type,
            anchor: { quote: "text paragraph", spliceByteOffset: html.indexOf("text paragraph") },
            payload: type === "comment" ? { text: "t" } : ({ prompt: "p?" } as QuestionPayload),
          },
          ELENA,
          "page.html"
        );
        expect(r.ok).toBe(true);
        if (!r.ok) continue;
        const payload = r.marker.payload as CommentPayload & QuestionPayload;
        expect(payload.blockHash).toBeUndefined();
        expect(payload.versionId).toBeUndefined();
        expect(buildReadResult("page.html", r.newContent.replace("Plain", "Fancy"), "v2").markers[0]?.contextChanged).toBeUndefined();
      }
    }
  });

  it("a document over the measured size is not stamped and shows no state", () => {
    const big = `${DOC}\n${"Filler line of prose for size.\n\n".repeat(Math.ceil(MAX_MEASURED_CHARS / 30))}`;
    const r = add(big, comment(), { docVersionId: "v-doc" });
    expect((r.marker.payload as CommentPayload).blockHash).toBeUndefined();
  });
});

