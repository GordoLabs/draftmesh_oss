// Issue #1167 D1: the record a Home/bell/phone row is ABOUT.
//
// Home used to name the thread's root author for every reason except
// `replied`, so Marisol's reply that @-mentioned Noor reached Noor as "Gauge
// AI mentioned you". The partition now records `subjectReplyIndex`, and
// `itemActor`, `itemSnippet` and `isGuestItem` all read it through one
// `subjectRecord()` — so the name, its text and its guest flag can never come
// from different records.

import { describe, expect, it } from "vitest";
import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import { partitionInbox, type InboxItem } from "../src/inbox/inbox-partition";
import { itemActor, itemSnippet, subjectRecord } from "../src/inbox/inbox-item-view";
import { isGuestItem, waitingMetaLine } from "../src/ui/waiting-section";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";

const NOOR: CurrentPrincipal = {
  principalId: "p-noor",
  displayName: "Noor Haddad",
  email: null,
  principalKind: "user",
};
const noorRef = { name: "Noor Haddad", principalId: "p-noor" };
const DOC = "contracts/msa.md";

function marker(over: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Gauge AI",
    principalId: "agent-gauge",
    principalKind: "agent",
    status: "open",
    replies: [],
    payload: { text: "Root comment from Gauge" },
    spliceByteOffset: 0,
    timestamp: "2026-10-19T10:00:00.000Z",
    ...over,
  } as Annotation;
}

function reply(over: Partial<MarkerReply>): MarkerReply {
  return {
    author: "Marisol Vega",
    principalId: "p-marisol",
    text: "reply",
    timestamp: "2026-10-19T11:00:00.000Z",
    ...over,
  } as MarkerReply;
}

function only(m: Annotation): InboxItem {
  const items = partitionInbox([{ docPath: DOC, marker: m }], NOOR);
  expect(items).toHaveLength(1);
  return items[0] as InboxItem;
}

describe("subjectRecord — who and what a row is about (#1167 D1)", () => {
  it("Gauge's root comment + Marisol's reply with @Noor names Marisol, with her words", () => {
    const item = only(
      marker({
        replies: [reply({ text: "@Noor can you check the indemnity cap?", mentions: [noorRef] })],
      })
    );
    expect(item.reason).toBe("mentioned");
    expect(itemActor(item).label).toBe("Marisol Vega");
    expect(itemActor(item).isAgent).toBe(false);
    expect(itemSnippet(item)).toBe("@Noor can you check the indemnity cap?");
    expect(isGuestItem(item)).toBe(false);
  });

  it("the envelope mentions me and no reply does → the marker's author", () => {
    const item = only(
      marker({ mentions: [noorRef], replies: [reply({ text: "Seconded" })] })
    );
    expect(item.reason).toBe("mentioned");
    expect(item.subjectReplyIndex).toBeUndefined();
    expect(itemActor(item).label).toBe("Gauge AI");
    expect(itemActor(item).isAgent).toBe(true);
    expect(itemSnippet(item)).toBe("Root comment from Gauge");
  });

  it("a guest (gl_) reply mentioning me on a member's thread is a guest row", () => {
    const item = only(
      marker({
        author: "Dana Whitfield",
        principalId: "p-dana",
        principalKind: "user",
        replies: [
          reply({
            author: "Elena Park",
            principalId: "gl_01JGUESTLINK0000000000000_abc",
            text: "@Noor is clause 4 final?",
            mentions: [noorRef],
          }),
        ],
      })
    );
    expect(itemActor(item).label).toBe("Elena Park");
    expect(isGuestItem(item)).toBe(true);
    expect(waitingMetaLine(item)).toContain("external guest");
  });

  it("a legacy replied item with no subjectReplyIndex still names the last reply's author", () => {
    const m = marker({
      author: "Noor Haddad",
      principalId: "p-noor",
      principalKind: "user",
      replies: [reply({ author: "Raj", principalId: "p-raj", text: "first" }), reply({ text: "last" })],
    });
    const legacy: InboxItem = {
      id: `${DOC}::c-1`,
      lane: "comment",
      docPath: DOC,
      marker: m,
      reason: "replied",
      at: 0,
    };
    expect(itemActor(legacy).label).toBe("Marisol Vega");
    expect(itemSnippet(legacy)).toBe("last");
    expect(subjectRecord(legacy).principalId).toBe("p-marisol");
  });

  it("a subjectReplyIndex pointing at a malformed entry falls back to the marker", () => {
    const m = marker({ replies: [null as unknown as MarkerReply] });
    expect(subjectRecord({ marker: m, subjectReplyIndex: 0 })).toBe(m);
    expect(subjectRecord({ marker: m, subjectReplyIndex: 5 })).toBe(m);
  });
});
