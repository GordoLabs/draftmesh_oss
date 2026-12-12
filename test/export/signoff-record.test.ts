// The exported sign-off record (issue #1186, signer-version-vocabulary D11):
// pure facts and mdast over a document string, no IO. Layout is the
// renderers' business (export-document.test.ts); this file pins the VALUES.

import { describe, expect, it } from "vitest";
import { contentHash, textContentHash } from "@draftmesh/engine/docs/content-hash";
import {
  CURRENT_TEXT,
  OUTDATED_TEXT,
  RECORD_CAUTION,
  RECORD_LOCAL_CAUTION,
  VERSION_UNAVAILABLE,
  buildSignoffRecord,
  formatZonedMoment,
  recordDocTitle,
  resolveRecordZone,
  signoffRecordFacts,
  versionLabel,
  whoCell,
} from "@draftmesh/engine/export/signoff-record";
import type { SignoffRecordInput } from "@draftmesh/engine/export/signoff-record";

const PROSE = "# Test plan\n\nBoss wall at port is 2.60 mm.\n";
const PROSE_HASH = contentHash(PROSE);
const NOW = Date.parse("2026-10-22T13:03:00.000Z");

function approval(opts: {
  id: string;
  author: string;
  principalId?: string;
  principalKind?: string;
  decision?: "approved" | "changes_requested";
  contentHash?: string | null;
  versionId?: string;
  note?: string;
  timestamp?: string;
  seat?: "reviewer";
}): string {
  const payload: Record<string, unknown> = { decision: opts.decision ?? "approved" };
  if (opts.contentHash !== null) payload.contentHash = opts.contentHash ?? PROSE_HASH;
  if (opts.versionId !== undefined) payload.versionId = opts.versionId;
  if (opts.note !== undefined) payload.note = opts.note;
  if (opts.seat !== undefined) payload.seat = opts.seat;
  const env: Record<string, unknown> = {
    type: "approval",
    id: opts.id,
    author: opts.author,
    ...(opts.principalId !== undefined ? { principalId: opts.principalId } : {}),
    ...(opts.principalKind !== undefined ? { principalKind: opts.principalKind } : {}),
    timestamp: opts.timestamp ?? "2026-10-22T12:00:00.000Z",
    anchor: "",
    status: "open",
    payload,
  };
  return `<!-- @draftmesh${JSON.stringify(env)} -->`;
}

const base = (over: Partial<SignoffRecordInput> = {}): SignoffRecordInput => ({
  docPath: "w7/test-plan.md",
  content: PROSE,
  versions: { ids: ["v3", "v2", "v1"], complete: true, text: [false, true, true] },
  tipVersionId: "v3",
  now: NOW,
  timeZone: "America/Chicago",
  host: "cloud",
  ...over,
});

/** Every text node of the built record, joined — what a reader sees. */
function plain(input: SignoffRecordInput): string {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    const n = node as { type?: string; value?: string; children?: unknown[] };
    if (n.type === "text" && typeof n.value === "string") out.push(n.value);
    for (const child of n.children ?? []) walk(child);
    if (n.type === "tableCell" || n.type === "listItem" || n.type === "paragraph") out.push(" | ");
  };
  for (const node of buildSignoffRecord(input)) walk(node);
  return out.join("").replace(/\s+/g, " ");
}

describe("resolveRecordZone / formatZonedMoment", () => {
  it("renders a known zone with its short name and offset", () => {
    expect(resolveRecordZone("America/Chicago")).toEqual({ id: "America/Chicago", fallback: false });
    expect(formatZonedMoment(NOW, "America/Chicago")).toBe("22 Oct 2026, 08:03 CDT (UTC-05:00)");
  });

  it("prints only the offset where the platform has no real abbreviation, and UTC as UTC", () => {
    expect(formatZonedMoment(NOW, "Europe/London")).toBe("22 Oct 2026, 14:03 (UTC+01:00)");
    expect(formatZonedMoment(NOW, "UTC")).toBe("22 Oct 2026, 13:03 UTC (UTC+00:00)");
  });

  it("an unknown or absent tz falls back to UTC and says so", () => {
    expect(resolveRecordZone("Mars/Olympus")).toEqual({ id: "UTC", fallback: true });
    expect(resolveRecordZone(undefined)).toEqual({ id: "UTC", fallback: true });
    expect(resolveRecordZone("  ")).toEqual({ id: "UTC", fallback: true });
    const facts = signoffRecordFacts(base({ timeZone: "Mars/Olympus" }));
    expect(facts.zone).toEqual({ id: "UTC", fallback: true });
    expect(facts.exportedAt).toBe("22 Oct 2026, 13:03 UTC (UTC+00:00)");
    expect(plain(base({ timeZone: "Mars/Olympus" }))).toContain("times are in UTC");
  });
});

describe("recordDocTitle", () => {
  it("is the single leading H1's display text, else the file stem", () => {
    expect(recordDocTitle("# Plan <!-- @draftmesh{\"type\":\"comment\",\"id\":\"c-1\",\"author\":\"A\",\"payload\":{\"text\":\"hi\"}} -->\n\nx\n", "a/b.md")).toBe("Plan");
    expect(recordDocTitle("## Chapter\n\n# Late title\n", "specs/q3-prd.md")).toBe("q3-prd");
    expect(recordDocTitle("# One\n\n# Two\n", "two-h1s.md")).toBe("two-h1s");
  });
});

describe("signoffRecordFacts", () => {
  it("a document without approvals still gets version, fingerprint and time", () => {
    const facts = signoffRecordFacts(base());
    expect(facts.title).toBe("Test plan");
    expect(facts.docPath).toBe("w7/test-plan.md");
    // v3 is an annotation on the second text: the document is on v2 (#740 D1).
    expect(facts.versionOrdinal).toBe(2);
    expect(facts.fingerprint).toBe(PROSE_HASH);
    expect(facts.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(facts.rows).toEqual([]);
    const text = plain(base());
    expect(text).toContain("Sign-off record");
    expect(text).toContain("Document: Test plan (w7/test-plan.md)");
    expect(text).toContain("Version: v2");
    expect(text).toContain(`Text fingerprint: ${PROSE_HASH.slice("sha256:".length, "sha256:".length + 12)}`);
    expect(text).toContain(`SHA-256 of the text without comments: ${PROSE_HASH}`);
    expect(text).toContain("Exported: 22 Oct 2026, 08:03 CDT (UTC-05:00) — America/Chicago");
    expect(text).toContain("No sign-off decision is recorded on this document.");
    expect(text).toContain(RECORD_CAUTION);
    expect(text).not.toContain(RECORD_LOCAL_CAUTION);
  });

  it("lists each standing decision with kind, version, zoned time, note and current or out of date", () => {
    // The pin is the hash of the text WITHOUT the markers, which is the same
    // whatever the markers say — so build once with a placeholder, hash, and
    // build again with the real pin.
    const build = (pin: string): string =>
      PROSE +
      "\n" +
      approval({
        id: "c-01GRACE000000000000000001",
        author: "Grace Lee",
        principalId: "01GRACE",
        contentHash: pin,
        versionId: "v2",
        note: "Meets the compliance hold.",
        timestamp: "2026-10-22T12:00:00.000Z",
      }) +
      "\n" +
      approval({
        id: "c-01KENJI000000000000000001",
        author: "Kenji Sato",
        principalId: "01KENJI",
        decision: "changes_requested",
        contentHash: "sha256:" + "0".repeat(64),
        versionId: "v1",
        note: "Tolerance is ±0.08.",
        timestamp: "2026-10-21T22:30:00.000Z",
      }) +
      "\n" +
      approval({
        id: "c-01GUEST000000000000000001",
        author: "Wen",
        principalId: "gl_01HZXK7M2QW9RT5Y8N3P6B4VCD_abc",
        contentHash: pin,
        versionId: "v3",
        timestamp: "2026-10-22T12:30:00.000Z",
      }) +
      "\n" +
      approval({
        id: "c-01AGENT000000000000000001",
        author: "Reviewer bot",
        principalId: "01AGENT",
        principalKind: "agent",
        contentHash: "sha256:" + "1".repeat(64),
        versionId: "v3",
        seat: "reviewer",
      }) +
      "\n";
    const pin = contentHash(build("sha256:placeholder"));
    const content = build(pin);
    const facts = signoffRecordFacts(base({ content }));
    expect(facts.fingerprint).toBe(pin);
    expect(facts.rows.map((r) => [r.name, r.kind, r.external, r.reviewerSeat, r.decision, r.versionOrdinal, r.current])).toEqual([
      ["Grace Lee", "Person", false, false, "Approved", 2, true],
      ["Kenji Sato", "Person", false, false, "Changes requested", 1, false],
      // Pinned to v3, an annotation on the second text: the same number as Grace's.
      ["Wen", "Guest · unverified", true, false, "Approved", 2, true],
      ["Reviewer bot", "AI agent", false, true, "Approved", 2, false],
    ]);
    const text = plain(base({ content }));
    expect(text).toContain("Grace Lee · Person | Approved | v2 | 22 Oct 2026, 07:00 CDT (UTC-05:00) | " + CURRENT_TEXT + " |");
    expect(text).toContain("Kenji Sato · Person | Changes requested | v1 | 21 Oct 2026, 17:30 CDT (UTC-05:00) | " + OUTDATED_TEXT + " |");
    // Two signatures on one text share its number; no clause is needed.
    expect(text).toContain("Wen · Guest · unverified · (external) | Approved | v2 | ");
    expect(text).toContain("Reviewer bot · AI agent · Reviewer seat | Approved | v2 | 22 Oct 2026, 07:00 CDT (UTC-05:00) | " + OUTDATED_TEXT + " |");
    expect(text).not.toContain("same text as");
    // Notes follow the table as a list, named by row, so a long note cannot
    // make a table row taller than a page; rows without a note are absent.
    expect(text).toContain("Notes | Grace Lee (Approved, v2): Meets the compliance hold. | | Kenji Sato (Changes requested, v1): Tolerance is ±0.08. | |");
    expect(text).not.toContain("Wen (Approved");
    // Never the payload: no envelope, no hash of a pin, no principal id.
    expect(text).not.toContain("@draftmesh");
    expect(text).not.toContain("01GRACE");
    expect(text).not.toContain("0".repeat(64));
    expect(text).not.toContain("1".repeat(64));
  });

  it("a superseded decision by the same reviewer is not a row", () => {
    const content =
      PROSE +
      approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", decision: "changes_requested", versionId: "v1", timestamp: "2026-10-20T10:00:00.000Z" }) +
      "\n" +
      approval({ id: "c-01B", author: "Grace Lee", principalId: "01GRACE", versionId: "v3", timestamp: "2026-10-22T10:00:00.000Z" }) +
      "\n";
    const rows = signoffRecordFacts(base({ content })).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toBe("Approved");
  });

  it("prints version number unavailable on an incomplete or absent list, and still the fingerprint", () => {
    const content = PROSE + approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", versionId: "v2" }) + "\n";
    const incomplete: SignoffRecordInput["versions"][] = [
      null,
      { ids: ["v3", "v2"], complete: false, text: [false, true] },
      // Complete but never classified, or too long to classify: no number.
      { ids: ["v3", "v2", "v1"], complete: true },
      { ids: ["v3", "v2", "v1"], complete: true, text: null },
    ];
    for (const versions of incomplete) {
      const facts = signoffRecordFacts(base({ content, versions }));
      expect(facts.versionOrdinal).toBeNull();
      expect(facts.rows[0]!.versionOrdinal).toBeNull();
      expect(facts.fingerprint).toBe(PROSE_HASH);
      const text = plain(base({ content, versions }));
      expect(text).toContain(`Version: ${VERSION_UNAVAILABLE}`);
      expect(text).toContain(`| Approved | ${VERSION_UNAVAILABLE} |`);
    }
  });

  it("same text as vK names a return to an earlier wording: equal pins at different numbers", () => {
    const content =
      PROSE +
      approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", versionId: "v2", timestamp: "2026-10-22T11:00:00.000Z" }) +
      "\n" +
      approval({ id: "c-01B", author: "Kenji Sato", principalId: "01KENJI", versionId: "v3", timestamp: "2026-10-22T12:00:00.000Z" }) +
      "\n";
    // Three texts (A, B, A again): Grace signed the second, Kenji the third,
    // and both pins carry one hash.
    const returned = { ids: ["v3", "v2", "v1"], complete: true, text: [true, true, true] };
    const rows = signoffRecordFacts(base({ content, versions: returned })).rows;
    expect(rows.map((r) => [r.versionOrdinal, r.sameTextAs])).toEqual([
      [2, null],
      [3, 2],
    ]);
    // The same two pins a comment apart on ONE text share its number.
    const oneText = signoffRecordFacts(base({ content })).rows;
    expect(oneText.map((r) => [r.versionOrdinal, r.sameTextAs])).toEqual([
      [2, null],
      [2, null],
    ]);
    expect(versionLabel(3, 2)).toBe("v3 · same text as v2");
    expect(versionLabel(null, 2)).toBe(VERSION_UNAVAILABLE);
  });

  it("also edited this text needs a complete flagged editor list and the decider's own undelegated text change at or before the pin", () => {
    const content = PROSE + approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", versionId: "v2" }) + "\n";
    const editors = [
      { versionId: "v3", principalId: "01GRACE", textChange: true }, // after the pin: does not count
      { versionId: "v2", principalId: "01KENJI", textChange: true },
      { versionId: "v1", principalId: "01GRACE", textChange: true },
    ];
    expect(signoffRecordFacts(base({ content, editors })).rows[0]!.alsoEdited).toBe(true);
    expect(whoCell(signoffRecordFacts(base({ content, editors })).rows[0]!)).toBe("Grace Lee · Person · also edited this text");
    // Her only text change was delegated (an assistant on her account).
    expect(
      signoffRecordFacts(base({ content, editors: editors.map((e) => (e.versionId === "v1" ? { ...e, delegated: true } : e)) })).rows[0]!
        .alsoEdited
    ).toBe(false);
    // Only a marker-only write of hers at or before the pin.
    expect(
      signoffRecordFacts(base({ content, editors: editors.map((e) => (e.versionId === "v1" ? { ...e, textChange: false } : e)) })).rows[0]!
        .alsoEdited
    ).toBe(false);
    // An incomplete list, or one missing a flag, says nothing.
    expect(signoffRecordFacts(base({ content, editors: editors.slice(0, 2) })).rows[0]!.alsoEdited).toBe(false);
    expect(
      signoffRecordFacts(base({ content, editors: editors.map((e) => (e.versionId === "v2" ? { versionId: "v2", principalId: "01KENJI" } : e)) }))
        .rows[0]!.alsoEdited
    ).toBe(false);
    expect(signoffRecordFacts(base({ content, editors: null })).rows[0]!.alsoEdited).toBe(false);
    // Another person's row never gains it from Grace's edit.
    const other = PROSE + approval({ id: "c-01B", author: "Kenji Sato", principalId: "01KENJI", versionId: "v3" }) + "\n";
    expect(signoffRecordFacts(base({ content: other, editors })).rows[0]!.alsoEdited).toBe(true); // Kenji edited v2
    const nobody = PROSE + approval({ id: "c-01C", author: "Wen", principalId: "gl_01HZXK7M2QW9RT5Y8N3P6B4VCD_abc", versionId: "v3" }) + "\n";
    expect(signoffRecordFacts(base({ content: nobody, editors })).rows[0]!.alsoEdited).toBe(false);
  });

  it("a format without markers gets the file-bytes fingerprint and no decision rows, whatever its text says", () => {
    const content = '{"a":1}\n' + approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", versionId: "v2" }) + "\n";
    // Every version of a markerless format is a text change, so it numbers as it always did.
    const versions = { ids: ["v3", "v2", "v1"], complete: true, text: [true, true, true] };
    const facts = signoffRecordFacts(base({ content, docPath: "data/config.json", versions }));
    expect(facts.markerCapable).toBe(false);
    expect(facts.rows).toEqual([]);
    expect(facts.fingerprint).toBe(textContentHash("data/config.json", content));
    expect(facts.fingerprint).not.toBe(contentHash(content));
    expect(facts.versionOrdinal).toBe(3);
    const text = plain(base({ content, docPath: "data/config.json" }));
    expect(text).toContain("SHA-256 of the file's text:");
    expect(text).toContain("This file format carries no sign-off decisions.");
    expect(text).not.toContain("Grace Lee");
  });

  it("a very long note stays out of the table and appears whole in the notes list", () => {
    const note = "x".repeat(1000);
    const content = PROSE + approval({ id: "c-01A", author: "Grace Lee", principalId: "01GRACE", versionId: "v2", note }) + "\n";
    const nodes = buildSignoffRecord(base({ content }));
    const table = nodes.find((n) => n.type === "table");
    expect(table).toBeDefined();
    expect(JSON.stringify(table)).not.toContain(note);
    expect(plain(base({ content }))).toContain(`Grace Lee (Approved, v2): ${note}`);
  });

  it("the local tier line appears only on the local host", () => {
    expect(plain(base({ host: "local" }))).toContain(`${RECORD_CAUTION} ${RECORD_LOCAL_CAUTION}`);
    expect(plain(base({ host: "cloud" }))).not.toContain(RECORD_LOCAL_CAUTION);
  });

  it("a decision with no timestamp and no name degrades to words, not blanks", () => {
    const env = {
      type: "approval",
      id: "c-01HAND",
      author: null,
      status: "open",
      payload: { decision: "approved", contentHash: PROSE_HASH },
    };
    const content = PROSE + `<!-- @draftmesh${JSON.stringify(env)} -->\n`;
    const facts = signoffRecordFacts(base({ content }));
    expect(facts.rows).toHaveLength(1);
    expect(facts.rows[0]!.name).toBe("Unnamed");
    expect(facts.rows[0]!.at).toBeNull();
    expect(plain(base({ content }))).toContain("| time not recorded |");
  });
});
