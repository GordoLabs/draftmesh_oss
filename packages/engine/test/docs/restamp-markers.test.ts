// Issue #1102: introduced markers take the writer's stamp; stored markers keep
// theirs. Spec: specs/marker-restamp-on-ingest-design.md (D1–D6). Issue #1104
// (phase 2, U1): idempotence for every writer display (F2), and the locality /
// idempotence lemmas L1 and L2. The stamp-aware merge alignment (P7) and its
// I1/I3/I7 properties went with the device sync merge (#1407 Wave E).
import { describe, expect, it } from "vitest";
import { findMarkerRegions, parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import { restampIntroducedMarkers } from "../../src/docs/restamp-markers.js";
import type { RestampWriter } from "../../src/docs/restamp-markers.js";

const MALLORY: RestampWriter = { author: "Mallory Member", principalId: "user_mallory", principalKind: "user" };
const ALICE = { author: "Alice Prime", principalId: "user_alice", principalKind: "user" as const };
const DANA = { author: "Dana CFO", principalId: "user_dana", principalKind: "user" as const };

function marker(over: Partial<Annotation> & { id: string }): string {
  const result = serializeMarker({
    type: "comment",
    status: "open",
    replies: [],
    payload: { text: "hello" },
    spliceByteOffset: 0,
    author: null,
    ...over,
  } as Annotation);
  if (!result.ok) throw new Error(result.error);
  return result.marker;
}

function only(content: string): Annotation {
  const parsed = parseMarkers(content).annotations;
  expect(parsed).toHaveLength(1);
  return parsed[0]!;
}

function run(incoming: string, stored: string[] = [], writer: RestampWriter = MALLORY) {
  return restampIntroducedMarkers({ "doc.md": incoming }, stored, writer);
}

describe("restampIntroducedMarkers", () => {
  it("stamps an introduced envelope with the writer, whatever it claimed", () => {
    const doc = `Pay the invoice. ${marker({ id: "m1", ...DANA, payload: { text: "Approved, wire it" } })}\n`;
    const result = run(doc);
    const a = only(result.files["doc.md"]!);
    expect(a).toMatchObject({ author: "Mallory Member", principalId: "user_mallory", principalKind: "user" });
    expect(a.payload).toEqual({ text: "Approved, wire it" });
    expect(result.restamped).toBe(1);
    expect(result.markerIds).toEqual(["m1"]);
  });

  it("leaves every byte outside a rewritten envelope untouched", () => {
    const before = "# Title\n\nSome *prose* with <!-- a plain html comment --> in it.\n\n";
    const after = "\n\nTrailing text.\n";
    const result = run(before + marker({ id: "m1", ...DANA }) + after);
    const out = result.files["doc.md"]!;
    expect(out.startsWith(before)).toBe(true);
    expect(out.endsWith(after)).toBe(true);
  });

  it("returns identical bytes, and restamped 0, when nothing is introduced", () => {
    const doc = `Text ${marker({ id: "m1", ...ALICE })} more`;
    const result = run(doc, [doc]);
    expect(result.files["doc.md"]).toBe(doc);
    expect(result.restamped).toBe(0);
    expect(result.markerIds).toEqual([]);
  });

  it("restores the stored stamp on an existing id whose stamp was rewritten", () => {
    const stored = `x ${marker({ id: "m1", ...ALICE })}`;
    const incoming = `x ${marker({ id: "m1", ...DANA })}`;
    expect(only(run(incoming, [stored]).files["doc.md"]!)).toMatchObject(ALICE);
  });

  it("lets a payload change on an existing id through, keeping its author", () => {
    const stored = `x ${marker({ id: "m1", ...ALICE, payload: { text: "draft" } })}`;
    const incoming = `x ${marker({ id: "m1", ...ALICE, payload: { text: "reworded" } })}`;
    const result = run(incoming, [stored]);
    expect(result.files["doc.md"]).toBe(incoming);
    expect(only(result.files["doc.md"]!)).toMatchObject({ ...ALICE, payload: { text: "reworded" } });
  });

  it("treats a stored id with a changed type as introduced", () => {
    const stored = `x ${marker({ id: "m1", ...ALICE })}`;
    const incoming = `x ${marker({
      id: "m1",
      ...ALICE,
      type: "approval",
      payload: { decision: "approved", contentHash: "sha256:0" },
    })}`;
    expect(only(run(incoming, [stored]).files["doc.md"]!)).toMatchObject({ type: "approval", principalId: "user_mallory" });
  });

  it("keeps the stamp of a marker moved between documents in the same write", () => {
    const moved = marker({ id: "m1", ...ALICE });
    const result = restampIntroducedMarkers(
      { "a.md": "a, without it\n", "b.md": `b ${moved}\n` },
      [`a ${moved}\n`, "b\n"],
      MALLORY
    );
    expect(only(result.files["b.md"]!)).toMatchObject(ALICE);
    expect(result.restamped).toBe(0);
  });

  it("stamps the extra copy of a duplicated id, and keeps the original byte-identical one", () => {
    const original = marker({ id: "m1", ...ALICE, payload: { text: "looks good" } });
    const forged = marker({ id: "m1", ...ALICE, payload: { text: "ship it now" } });
    const incoming = `${forged}\n${original}\n`;
    const out = run(incoming, [`${original}\n`]).files["doc.md"]!;
    const [first, second] = parseMarkers(out).annotations;
    expect(first).toMatchObject({ principalId: "user_mallory", payload: { text: "ship it now" } });
    expect(second).toMatchObject({ ...ALICE, payload: { text: "looks good" } });
  });

  it("names the writer beside a claimed agent: Name (via Writer)", () => {
    const doc = marker({ id: "m1", author: "Claude", principalId: "local-agent-1", principalKind: "agent" });
    expect(only(run(doc).files["doc.md"]!)).toMatchObject({
      author: "Claude (via Mallory Member)",
      principalId: "user_mallory",
      principalKind: "agent",
    });
  });

  it("never nests (via …), and an agent writer is stamped as itself", () => {
    const doc = marker({ id: "m1", author: "Claude (via Someone Else)", principalKind: "agent" });
    expect(only(run(doc).files["doc.md"]!).author).toBe("Claude (via Mallory Member)");

    const agentWriter: RestampWriter = { author: "Build bot (API token)", principalId: "apitoken-t1", principalKind: "agent" };
    expect(only(run(doc, [], agentWriter).files["doc.md"]!)).toMatchObject({
      author: "Build bot (API token)",
      principalId: "apitoken-t1",
    });
  });

  it("stamps introduced replies, keeps matched ones (by id, and by content when id-less)", () => {
    const aliceReply: MarkerReply = { id: "r1", text: "agreed", ...ALICE };
    const legacyReply: MarkerReply = { text: "old note", timestamp: "2026-10-01T00:00:00Z", ...ALICE };
    const stored = marker({ id: "m1", ...ALICE, replies: [aliceReply, legacyReply] });
    const incoming = marker({
      id: "m1",
      ...ALICE,
      replies: [
        { ...aliceReply, ...DANA },
        legacyReply,
        { id: "r9", text: "Dana here: approved", ...DANA },
      ],
    });
    const result = run(incoming, [stored]);
    const replies = only(result.files["doc.md"]!).replies;
    expect(replies[0]).toMatchObject({ id: "r1", ...ALICE });
    expect(replies[1]).toMatchObject({ text: "old note", ...ALICE });
    expect(replies[2]).toMatchObject({ id: "r9", author: "Mallory Member", principalId: "user_mallory" });
    expect(result.restamped).toBe(2);
  });

  it("restores a stored approval's reviewer seat a writer tried to drop", () => {
    const payload = { decision: "approved" as const, contentHash: "sha256:0" };
    const stored = marker({ id: "a1", type: "approval", ...ALICE, payload: { ...payload, seat: "reviewer" } });
    const incoming = marker({ id: "a1", type: "approval", ...ALICE, payload });
    expect(only(run(incoming, [stored]).files["doc.md"]!).payload).toEqual({ ...payload, seat: "reviewer" });
  });

  it("restores a stored approval's timestamp and status", () => {
    const payload = { decision: "approved" as const, contentHash: "sha256:0" };
    const stored = marker({ id: "a1", type: "approval", ...ALICE, payload });
    const before = only(stored);
    const incoming = marker({ id: "a1", type: "approval", ...ALICE, payload, timestamp: "2020-01-01T00:00:00Z", status: "resolved" });
    const out = only(run(incoming, [stored]).files["doc.md"]!);
    expect(out.timestamp).toBe(before.timestamp);
    expect(out.status).toBe(before.status);
  });

  it("a comment wearing an approval's id does not free the approval for the writer", () => {
    const payload = { decision: "changes_requested" as const, contentHash: "sha256:0" };
    const stored = marker({ id: "a1", type: "approval", ...ALICE, payload });
    const decoy = marker({ id: "a1", ...ALICE });
    const forged = marker({ id: "a1", type: "approval", ...ALICE, payload: { decision: "approved", contentHash: "sha256:1" } });
    const out = parseMarkers(run(`${decoy}\n${forged}`, [stored]).files["doc.md"]!).annotations;
    expect(out.find((a) => a.type === "approval")).toMatchObject({ principalId: ALICE.principalId, payload });
  });

  it("restores a stored approval's decision, note and content pin a writer rewrote", () => {
    const payload = { decision: "changes_requested" as const, contentHash: "sha256:0", note: "fix the fee" };
    const stored = marker({ id: "a1", type: "approval", ...ALICE, payload });
    const incoming = marker({ id: "a1", type: "approval", ...ALICE, payload: { decision: "approved", contentHash: "sha256:1" } });
    const out = only(run(incoming, [stored]).files["doc.md"]!);
    expect(out).toMatchObject({ author: ALICE.author, principalId: ALICE.principalId });
    expect(out.payload).toEqual(payload);
  });

  it("stamps a legacy-form marker by its bytes, and keeps an unchanged one", () => {
    const legacy = '<!-- @comment{"author":"Dana CFO","text":"Approved"} -->';
    const out = run(`x ${legacy}`).files["doc.md"]!;
    expect(out).toContain("@draftmesh{");
    expect(only(out)).toMatchObject({ author: "Mallory Member" });

    expect(run(`moved ${legacy}`, [`x ${legacy}`]).files["doc.md"]).toBe(`moved ${legacy}`);
  });

  it("re-stamps an envelope whose text hides an escaped --> (the serializer would refuse it)", () => {
    const raw = `<!-- @draftmesh{"type":"comment","id":"f1","author":"Dana CFO","principalId":"user_dana","principalKind":"user","status":"open","payload":{"text":"wire it --\\u003e now"}} -->`;
    const stored = `x ${marker({ id: "a1", ...ALICE })}`;
    // Restoring a stored stamp hits the same path.
    const rewritten = `x ${raw.replace('"id":"f1"', '"id":"a1"')}`;
    for (const [incoming, base, want] of [
      [`x ${raw}`, [] as string[], "user_mallory"],
      [rewritten, [stored], "user_alice"],
    ] as const) {
      const out = run(incoming, [...base]).files["doc.md"]!;
      expect(out.indexOf("-->")).toBe(out.length - 3);
      const a = only(out);
      expect(a.principalId).toBe(want);
      expect(a.payload).toEqual({ text: "wire it --> now" });
    }
  });

  it("never lets a writer name end the HTML comment early", () => {
    const writer: RestampWriter = { author: "Eve --> <script>", principalId: "user_eve", principalKind: "user" };
    const out = run(marker({ id: "m1", ...DANA }), [], writer).files["doc.md"]!;
    expect(only(out).author).toBe("Eve -- > <script>");
  });
});

describe("restampIntroducedMarkers onBehalfOf (Phase 4)", () => {
  const OLIVE = { name: "Olive Owner", principalId: "user_olive", principalKind: "user" as const };
  const EDDIE = { name: "Eddie the Editor", principalId: "user_eddie", principalKind: "user" as const };
  const BOT: RestampWriter = { author: "agent-01bot", principalId: "agent_bot", principalKind: "agent", onBehalfOf: OLIVE };
  const BOT_STAMP = { author: "agent-01bot", principalId: "agent_bot", principalKind: "agent" as const };

  it("gives an introduced envelope the agent writer's onBehalfOf, not the one it claims", () => {
    const doc = `x ${marker({ id: "m1", ...DANA, onBehalfOf: EDDIE })}`;
    const a = only(run(doc, [], BOT).files["doc.md"]!);
    expect(a).toMatchObject(BOT_STAMP);
    expect(a.onBehalfOf).toEqual(OLIVE);
  });

  it("drops a claimed onBehalfOf on an envelope a person introduces", () => {
    const doc = `x ${marker({ id: "m1", ...DANA, onBehalfOf: EDDIE })}`;
    const a = only(run(doc).files["doc.md"]!);
    expect(a).toMatchObject({ author: "Mallory Member", principalKind: "user" });
    expect(a.onBehalfOf).toBeUndefined();
  });

  it("ignores a writer onBehalfOf unless the writer is an agent", () => {
    const doc = `x ${marker({ id: "m1", ...DANA })}`;
    const a = only(run(doc, [], { ...MALLORY, onBehalfOf: EDDIE }).files["doc.md"]!);
    expect(a.onBehalfOf).toBeUndefined();
  });

  it("restores a stored envelope's onBehalfOf that a save rewrote", () => {
    const stored = `x ${marker({ id: "m1", ...BOT_STAMP, onBehalfOf: OLIVE })}`;
    const incoming = `x ${marker({ id: "m1", ...BOT_STAMP, onBehalfOf: EDDIE })}`;
    const result = run(incoming, [stored], BOT);
    expect(only(result.files["doc.md"]!).onBehalfOf).toEqual(OLIVE);
    expect(result.restamped).toBe(1);
  });

  it("keeps a stored envelope's absent onBehalfOf absent", () => {
    const stored = `x ${marker({ id: "m1", ...ALICE })}`;
    const incoming = `x ${marker({ id: "m1", ...ALICE, onBehalfOf: EDDIE })}`;
    expect(only(run(incoming, [stored], BOT).files["doc.md"]!).onBehalfOf).toBeUndefined();
  });

  it("stamps an introduced reply with the writer's onBehalfOf and restores a stored reply's", () => {
    const storedReply: MarkerReply = { id: "r1", text: "mine", ...BOT_STAMP, onBehalfOf: OLIVE };
    const stored = `x ${marker({ id: "m1", ...ALICE, replies: [storedReply] })}`;
    const incoming = `x ${marker({
      id: "m1",
      ...ALICE,
      replies: [
        { ...storedReply, onBehalfOf: EDDIE },
        { id: "r2", text: "forged", ...BOT_STAMP, onBehalfOf: EDDIE },
      ],
    })}`;
    const a = only(run(incoming, [stored], BOT).files["doc.md"]!);
    expect(a.replies[0]!.onBehalfOf).toEqual(OLIVE);
    expect(a.replies[1]!.onBehalfOf).toEqual(OLIVE);
  });

  it("is idempotent once onBehalfOf is stamped", () => {
    const doc = `x ${marker({ id: "m1", ...DANA, onBehalfOf: EDDIE })}`;
    const once = run(doc, [], BOT);
    const twice = restampIntroducedMarkers(once.files, [], BOT);
    expect(twice.files["doc.md"]).toBe(once.files["doc.md"]);
  });
});

describe("restampIntroducedMarkers idempotence (#1104 F2)", () => {
  it("does not stack (via …) for a writer display that holds parentheses", () => {
    const writer: RestampWriter = { author: "Robin (Lee)", principalId: "user_robin", principalKind: "user" };
    const doc = `x ${marker({ id: "m1", author: "Claude", principalId: "agent-claude", principalKind: "agent" })}\n`;
    const once = run(doc, [], writer).files["doc.md"]!;
    expect(only(once).author).toBe("Claude (via Robin (Lee))");
    const twice = run(once, [], writer);
    expect(twice.files["doc.md"]).toBe(once);
    expect(twice.restamped).toBe(0);
  });

  it("does not stack (via …) when the claimed name carries trailing space", () => {
    const writer: RestampWriter = { author: "Robin (Lee)", principalId: "user_robin", principalKind: "user" };
    const doc = marker({ id: "m1", author: "Claude (via Robin (Lee)) ", principalKind: "agent" });
    expect(only(run(doc, [], writer).files["doc.md"]!).author).toBe("Claude (via Robin (Lee))");
  });

  it("is idempotent when an id-less stored reply carries the writer's own name under another id", () => {
    const writer: RestampWriter = { author: "Robin", principalId: "user_robin", principalKind: "user" };
    const storedReply: MarkerReply = { text: "re", timestamp: "t", ...LOCAL };
    const stored = marker({ id: "m1", ...ROBIN, replies: [storedReply] });
    for (const claim of [
      { author: "Eve", principalKind: "user" as const },
      { author: "Claude", principalKind: "agent" as const },
    ]) {
      const agentStored = { text: "re", timestamp: "t", author: "Claude (via Robin)", principalId: "agent-real", principalKind: "agent" as const };
      const pool = claim.principalKind === "agent" ? marker({ id: "m1", ...ROBIN, replies: [agentStored] }) : stored;
      const incoming = marker({ id: "m1", ...ROBIN, replies: [{ text: "re", timestamp: "t", ...claim }] });
      const once = run(incoming, [pool], writer);
      const twice = run(once.files["doc.md"]!, [pool], writer);
      expect(twice.files["doc.md"]).toBe(once.files["doc.md"]);
      expect(twice.restamped).toBe(0);
      // The one stamp it may take beyond the writer's is the pool's own.
      expect(only(once.files["doc.md"]!).replies[0]).toMatchObject(claim.principalKind === "agent" ? agentStored : storedReply);
    }
  });

  it("is a fixed point at the name cap, and with an escaped --> in the claimed name", () => {
    const writer: RestampWriter = { author: "Robin", principalId: "user_robin", principalKind: "user" };
    for (const claimed of [`${"a".repeat(119)} tail`, `${"b".repeat(118)}-->x`, "  spaced  "]) {
      const once = run(looseMarker({ id: "m1", author: claimed, principalKind: "agent" }), [], writer).files["doc.md"]!;
      expect(run(once, [], writer).files["doc.md"]).toBe(once);
    }
  });
});

const ROBIN = { author: "Robin", principalId: "user_robin", principalKind: "user" as const };
const LOCAL = { author: "Robin", principalId: "01LOCALULID", principalKind: "user" as const };

// ---------------------------------------------------------------------------
// Property tests (#1104 U1): L1 locality, L2 idempotence.
// Seeded, so a failure names its seed and replays exactly.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PEOPLE = [
  ALICE,
  DANA,
  LOCAL,
  ROBIN,
  { author: "Claude", principalId: "agent-claude", principalKind: "agent" as const },
  { author: "Claude (via Robin (Lee))", principalId: "user_robin", principalKind: "agent" as const },
  { author: "Eve --> x", principalKind: "user" as const },
];
const WRITERS: RestampWriter[] = [
  MALLORY,
  { author: "Robin (Lee)", principalId: "user_robin", principalKind: "user" },
  { author: "Bot (API token)", principalId: "apitoken-1", principalKind: "agent" },
];
const PROSE = ["Plain line.", "Typed *here*.", "", "<!-- an html comment -->", "| a | b |", "—ünïcode 🎉"];

/** `marker`, but a `-->` in any string is written as the JSON escape a hand-written envelope would use. */
function looseMarker(over: Partial<Annotation> & { id: string }): string {
  const masked = JSON.parse(JSON.stringify(over).replaceAll("-->", "\\u0000")) as typeof over;
  return marker(masked).replaceAll("\\u0000", "--\\u003e");
}

function randomDoc(rand: () => number, ids: string[]): string {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const lines: string[] = [];
  const count = 1 + Math.floor(rand() * 6);
  for (let i = 0; i < count; i++) {
    let line = pick(PROSE);
    if (rand() < 0.6) {
      const who = pick(PEOPLE);
      const approval = rand() < 0.25;
      line += ` ${looseMarker({
        id: pick(ids),
        ...who,
        ...(approval
          ? {
              type: "approval",
              payload: { decision: "approved", contentHash: "sha256:0", ...(rand() < 0.5 ? { seat: "reviewer" } : {}) },
            }
          : { payload: { text: pick(["a", "b", "wire it --> now"]) } }),
        replies:
          rand() < 0.4
            ? [
                { id: pick(["r1", "r2"]), text: "re", ...pick(PEOPLE) },
                ...(rand() < 0.5 ? [{ text: "legacy", timestamp: "t", ...pick(PEOPLE) }] : []),
              ]
            : [],
      } as Partial<Annotation> & { id: string })}`;
    }
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

/** The text with every marker region cut out, and the regions' annotations with stamp fields set aside. */
function splitStamps(content: string): { prose: string; envelopes: unknown[] } {
  let prose = "";
  let cursor = 0;
  const envelopes: unknown[] = [];
  for (const { start, end } of findMarkerRegions(content)) {
    prose += content.slice(cursor, start) + "\u0001";
    cursor = end;
    const a = parseMarkers(content.slice(start, end)).annotations[0]!;
    const { seat: _seat, ...payload } = a.payload as { seat?: string };
    envelopes.push({
      type: a.type,
      id: a.id,
      status: a.status,
      timestamp: a.timestamp,
      anchor: a.anchor,
      payload,
      mentions: a.mentions,
      assignedTo: a.assignedTo,
      replies: a.replies.map((r) => ({
        id: r.id,
        text: r.text,
        timestamp: r.timestamp,
        mentions: r.mentions,
      })),
    });
  }
  return { prose: prose + content.slice(cursor), envelopes };
}

describe("restamp property tests (#1104 L1, L2)", () => {
  const SEEDS = 300;

  it("L1: the re-stamp changes only stamp fields and seats inside marker regions", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed);
      const ids = ["m1", "m2", "m3"];
      const stored = randomDoc(rand, ids);
      const incoming = randomDoc(rand, ids);
      const writer = WRITERS[seed % WRITERS.length]!;
      const out = restampIntroducedMarkers({ d: incoming }, [stored], writer).files["d"]!;
      expect(splitStamps(out), `seed ${seed}`).toEqual(splitStamps(incoming));
    }
  });

  it("L2: the re-stamp is idempotent, and a no-op on content already stamped from the pool", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed);
      const ids = ["m1", "m2", "m3"];
      const stored = randomDoc(rand, ids);
      const incoming = randomDoc(rand, ids);
      const writer = WRITERS[seed % WRITERS.length]!;
      const once = restampIntroducedMarkers({ d: incoming }, [stored], writer);
      const twice = restampIntroducedMarkers(once.files, [stored], writer);
      expect(twice.files["d"], `seed ${seed}`).toBe(once.files["d"]);
      expect(twice.restamped, `seed ${seed}`).toBe(0);
      // The stored text itself, re-sent against itself, is untouched.
      expect(restampIntroducedMarkers({ d: stored }, [stored], writer).files["d"], `seed ${seed}`).toBe(stored);
    }
  });
});
