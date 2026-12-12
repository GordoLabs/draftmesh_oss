/**
 * Questions route (issue #250, spec D4):
 * GET /v1/workspaces/{ws}/docs/{docPath}/questions
 *
 * Runs against the hosted test host over a real socket (`hosted-helpers`,
 * #1407 Wave D), not the fake-request harness: this route composes a store read, a marker scan and the engine
 * detector, and the whole point of a route test is that the three are wired
 * to each other un-mangled.
 *
 * The DETECTOR's own rules are pinned by
 * `packages/engine/test/docs/question-detect.test.ts` — this file asserts the
 * route contract: the response shape, that counts come from the markers and
 * candidates from the prose, that a tracked question disappears from
 * candidates, that markerless formats answer zeros rather than an error, and
 * the method/404 edges.
 */

import { describe, it, expect, afterEach } from "vitest";
import type { DocQuestions } from "@draftmesh/engine/docs/question-detect";
import {
  startHostedTestHost,
  type HostedClient,
  type HostedTestHost,
} from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const host = daemons.pop();
    await host?.close().catch(() => {});
  }
});

/**
 * Acceptance #5's fixture, verbatim in shape: an *Open questions* section, an
 * interrogative bullet elsewhere, a `Q:` prefix, one rhetorical question
 * mid-paragraph, an FAQ section, a code fence containing `?`, a table and a
 * blockquote. Everything after the section bullets is an EXCLUSION — a
 * rule that stops firing shows up here as an extra candidate row, which is
 * why the assertion below is a whole-list `toEqual` rather than a `toContain`.
 */
const FIXTURE = [
  "# Retention policy",
  "",
  "The service keeps every version of a document for the life of the workspace.",
  "Is that what we want? It is what we ship today, and nobody has complained.",
  "",
  "## Open questions",
  "",
  "- How long should a deleted workspace's versions survive?",
  "- Who pays for cold storage after the first year?",
  // MULTIBYTE ON PURPOSE — em-dashes and curly quotes push every later
  // candidate's JS-string index below its UTF-8 byte offset, so the offset
  // assertion below can actually fail if anything on this route re-encodes.
  "- Does the “cold storage” tier — rebranded in ’26 — need its own answer?",
  "",
  "A decision on the second bullet blocks the pricing page.",
  "",
  "## Rollout",
  "",
  "- Should the migration run before or after the pricing change?",
  "- Ship the applier first.",
  "",
  "Q: Does the ledger need a backfill?",
  "",
  "```sh",
  "# Is this a question?",
  "dm migrate --dry-run",
  "```",
  "",
  "| Column | Meaning? |",
  "| --- | --- |",
  "| a | b |",
  "",
  "> Do we really need this? — asked in the 2026-08 review",
  "",
  "## FAQ",
  "",
  "- Does retention cost money?",
  "- Can I export everything?",
  "",
].join("\n");

function marker(json: Record<string, unknown>): string {
  return `<!-- @draftmesh${JSON.stringify(json)} -->`;
}

interface Fixture {
  call: HostedClient;
  wsId: string;
}

async function freshWorkspace(files: Record<string, string>): Promise<Fixture> {
  const host = await startHostedTestHost();
  daemons.push(host);
  const wsId = await host.createWorkspace();
  for (const [rel, content] of Object.entries(files)) {
    await host.seedDoc(wsId, rel, content);
  }
  return { call: host.client, wsId };
}

function questionsPath(wsId: string, docPath: string): string {
  return `/v1/workspaces/${wsId}/docs/${docPath}/questions`;
}

describe("GET /v1/workspaces/{ws}/docs/{path}/questions", () => {
  it("returns the D4 shape: counts from markers, candidates from the prose", async () => {
    const { call, wsId } = await freshWorkspace({ "retention.md": FIXTURE });

    const res = await call("GET", questionsPath(wsId, "retention.md"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocQuestions;

    expect(Object.keys(body).sort()).toEqual([
      "candidates",
      "contentHash",
      "open",
      "resolved",
      "truncated",
    ].concat("versionId").sort());
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId).not.toBe("");
    expect(body.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.open).toBe(0);
    expect(body.resolved).toBe(0);
    expect(body.truncated).toBe(false);

    // In document order, exactly the untracked, non-rhetorical, non-FAQ,
    // non-code, non-table, non-quote sentences.
    expect(body.candidates.map((c) => ({ quote: c.quote, source: c.source, line: c.line }))).toEqual([
      {
        quote: "How long should a deleted workspace's versions survive?",
        source: "section",
        line: 8,
      },
      { quote: "Who pays for cold storage after the first year?", source: "section", line: 9 },
      {
        quote: "Does the “cold storage” tier — rebranded in ’26 — need its own answer?",
        source: "section",
        line: 10,
      },
      {
        quote: "A decision on the second bullet blocks the pricing page.",
        source: "section",
        line: 12,
      },
      {
        quote: "Should the migration run before or after the pricing change?",
        source: "interrogative",
        line: 16,
      },
      { quote: "Q: Does the ledger need a backfill?", source: "prefix", line: 19 },
    ]);

    // Every offset addresses the END of its quote in the document the route
    // read — the anchor convention `POST …/markers` expects. Asserted against
    // the raw fixture, which is the same string the store returned.
    for (const c of body.candidates) {
      expect(FIXTURE.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    }
    // …and the fixture really does distinguish the two readings: for every
    // candidate AFTER the multibyte bullet, the UTF-8 byte length of the
    // prefix is strictly greater than the offset. A route that re-encoded
    // offsets (TextEncoder, Buffer.byteLength) would satisfy neither this nor
    // the slice check above — which is the whole reason for the curly quotes.
    const last = body.candidates[body.candidates.length - 1];
    expect(last).toBeDefined();
    if (last !== undefined) {
      expect(Buffer.byteLength(FIXTURE.slice(0, last.spliceByteOffset), "utf8")).toBeGreaterThan(
        last.spliceByteOffset
      );
    }
  });

  it("contentHash matches the plain read's, and versionId with it", async () => {
    const { call, wsId } = await freshWorkspace({ "retention.md": FIXTURE });

    const read = (await (await call("GET", `/v1/workspaces/${wsId}/docs/retention.md`)).json()) as {
      versionId: string;
      contentHash: string;
    };
    const body = (await (await call("GET", questionsPath(wsId, "retention.md"))).json()) as DocQuestions;

    expect(body.contentHash).toBe(read.contentHash);
    expect(body.versionId).toBe(read.versionId);
  });

  it("counts open and resolved question markers, and drops already-tracked candidates", async () => {
    // Two question markers on the SAME sentence-set: one open (anchored on the
    // first Open-questions bullet), one RESOLVED (anchored on the second).
    // Both must de-duplicate — spec D3 is "open or resolved", so a resolved
    // question's sentence must not pop back up as untracked prose.
    const tracked =
      FIXTURE +
      "\n" +
      marker({
        type: "question",
        id: "q-open",
        author: "Maya",
        status: "open",
        anchor: "How long should a deleted workspace's versions survive?",
        payload: { prompt: "How long should a deleted workspace's versions survive?" },
      }) +
      "\n" +
      marker({
        type: "question",
        id: "q-done",
        author: "Maya",
        status: "resolved",
        anchor: "Who pays for cold storage after the first year?",
        payload: { prompt: "Who pays for cold storage after the first year?" },
      }) +
      "\n" +
      // A comment marker must count toward NEITHER tally and must not
      // de-duplicate a candidate, even anchored on one.
      marker({
        type: "comment",
        id: "c-1",
        author: "Maya",
        status: "open",
        anchor: "Should the migration run before or after the pricing change?",
        payload: { text: "worth discussing" },
      }) +
      "\n";
    const { call, wsId } = await freshWorkspace({ "retention.md": tracked });

    const body = (await (await call("GET", questionsPath(wsId, "retention.md"))).json()) as DocQuestions;
    expect(body.open).toBe(1);
    expect(body.resolved).toBe(1);
    expect(body.candidates.map((c) => c.quote)).toEqual([
      "Does the “cold storage” tier — rebranded in ’26 — need its own answer?",
      "A decision on the second bullet blocks the pricing page.",
      "Should the migration run before or after the pricing change?",
      "Q: Does the ledger need a backfill?",
    ]);
  });

  it("tracking a candidate with its own quote/offset removes it and increments open", async () => {
    const { call, wsId } = await freshWorkspace({ "retention.md": FIXTURE });

    const before = (await (await call("GET", questionsPath(wsId, "retention.md"))).json()) as DocQuestions;
    const target = before.candidates[0];
    expect(target).toBeDefined();
    if (target === undefined) return;

    // The candidate's anchor fields go back over the wire UNCHANGED — no
    // arithmetic, no re-encoding. That round trip is the route's contract
    // with the Track-as-question button.
    const post = await call("POST", `/v1/workspaces/${wsId}/docs/retention.md/markers`, {
      baseVersionId: before.versionId,
      type: "question",
      anchor: { quote: target.quote, spliceByteOffset: target.spliceByteOffset },
      payload: { prompt: target.text, kind: "heuristic" },
    });
    expect(post.status).toBe(200);

    const after = (await (await call("GET", questionsPath(wsId, "retention.md"))).json()) as DocQuestions;
    expect(after.open).toBe(before.open + 1);
    expect(after.resolved).toBe(0);
    expect(after.candidates.map((c) => c.quote)).not.toContain(target.quote);
    expect(after.candidates).toHaveLength(before.candidates.length - 1);
  });

  it("answers zeros for a markerless text format (.json) without running the detector", async () => {
    // `.json` is encoding:"text" with supportsMarkers:false — the case a gate
    // written against `encoding` would get wrong. The prose here would produce
    // candidates if the detector ran on it.
    const { call, wsId } = await freshWorkspace({
      "data.json": JSON.stringify({ note: "Should we keep this?", q: "Who decides?" }, null, 2) + "\n",
    });

    const res = await call("GET", questionsPath(wsId, "data.json"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as DocQuestions;
    expect(body.open).toBe(0);
    expect(body.resolved).toBe(0);
    expect(body.candidates).toEqual([]);
    expect(body.truncated).toBe(false);
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId).not.toBe("");
    expect(body.contentHash).toMatch(/^sha256:/);
  });

  it("404s for a missing document, exactly as the plain read does", async () => {
    const { call, wsId } = await freshWorkspace({ "retention.md": FIXTURE });

    const missing = await call("GET", questionsPath(wsId, "nope.md"));
    const plainRead = await call("GET", `/v1/workspaces/${wsId}/docs/nope.md`);
    expect(missing.status).toBe(404);
    expect(missing.status).toBe(plainRead.status);
  });

  it("405s for a non-GET method", async () => {
    const { call, wsId } = await freshWorkspace({ "retention.md": FIXTURE });
    const res = await call("POST", questionsPath(wsId, "retention.md"), {});
    expect(res.status).toBe(405);
  });

  it("works on a nested document path", async () => {
    const { call, wsId } = await freshWorkspace({ "specs/retention.md": FIXTURE });

    const res = await call("GET", questionsPath(wsId, "specs/retention.md"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as DocQuestions).candidates).toHaveLength(6);
  });
});
